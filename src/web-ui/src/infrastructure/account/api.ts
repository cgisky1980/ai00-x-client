/**
 * Account API（web-ui 版）
 *
 * 提供：
 * - 类型：MemberProfileResponse、ProfileUpdateFields、ProfileUpdateResponse
 * - 函数：getMemberProfile()、updateMemberProfile(fields)
 *
 * 改造：使用 fetchWithAuth 封装,token 和 baseUrl 由内部处理
 * - 401 时自动 refresh + 重试一次
 * - 上层无需手动传 token/baseUrl
 */

import { fetchWithAuth } from '@/infrastructure/auth/fetchWithAuth';
import type {
  AvatarProfilePatch,
  AvatarProfilePatchResponse,
} from './avatarProfileTransaction';

// ai00-salvo /ai00-s/api/ai/me 返回结构
export interface MemberProfileResponse {
  member: {
    id: number;
    username: string;
    email: string;
    plan_tier: string;
    status: string;
    created_at: string;
    invite_code?: string;
    invite_by?: number | null;
    nickname?: string | null;
    bio?: string | null;
    phone?: string | null;
    location?: string | null;
    website?: string | null;
    birthdate?: string | null;
    gender?: string | null;
    preferred_language?: string | null;
    timezone?: string | null;
    theme?: string | null;
  };
  quota: {
    total_tokens: number;
    used_tokens: number;
    unlimited: boolean;
  };
  subscriptions: unknown[];
}

// /ai00-s/api/ai/profile_update 请求字段（任意子集）
export interface ProfileUpdateFields {
  nickname?: string;
  bio?: string;
  phone?: string;
  location?: string;
  website?: string;
  birthdate?: string;
  gender?: string;
  preferred_language?: string;
  timezone?: string;
  theme?: string;
}

// /ai00-s/api/ai/profile_update 返回的 profile 数据
export interface ProfileUpdateResponse {
  nickname: string | null;
  bio: string | null;
  phone: string | null;
  location: string | null;
  website: string | null;
  birthdate: string | null;
  gender: string | null;
  preferred_language: string | null;
  timezone: string | null;
  theme: string | null;
}

/**
 * 会话积分消耗（GET /api/v1/me/billing/session?session_id=xxx）
 *
 * 服务端按 `ai_billing_ledger.session_id` 聚合：累计积分 + 每条调用明细。
 * 客户端在每回合结束后刷新，用「本次累计 - 上次累计」得到本回合消耗。
 */
export interface SessionBilling {
  session_id: string;
  calls: number;
  total_credits: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  items: Array<{
    ledger_id: number;
    request_id: string | null;
    model: string;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    cost_credits: number;
    status: string;
    created_at: string;
  }>;
}

/** 查询某会话的积分消耗（未登录/无账单时返回 null，不抛错） */
export async function getSessionBilling(sessionId: string): Promise<SessionBilling | null> {
  if (!sessionId) return null;
  try {
    const data = await fetchWithAuth<{ code: number; message?: string; data: SessionBilling }>(
      `/api/v1/me/billing/session?session_id=${encodeURIComponent(sessionId)}`,
    );
    if (data.code !== 0) return null;
    return data.data ?? null;
  } catch {
    return null;
  }
}

/**
 * 获取会员档案：GET /ai00-s/api/ai/me
 *
 * 响应结构：
 *   me.ais 返回 {code:0, data: ai.me_result}
 *   ai.me_result 是 {code:200, data:{member:{...}}}
 *   需要解包两层
 *
 * token 和 baseUrl 由 fetchWithAuth 内部处理(401 自动 refresh + 重试)
 */
export async function getMemberProfile(): Promise<MemberProfileResponse> {
  const data = await fetchWithAuth<{ code: number; message?: string; data: unknown }>('/ai00-s/api/ai/me');
  if (data.code !== 0) {
    throw new Error(data.message || 'Failed to fetch profile');
  }
  // 第一层解包 me.ais 的 {code:0, data: result}
  const result = data.data;
  // 第二层解包 ai.me 的 {code:200, data:{member:...}}
  if (result && typeof result === 'object' && 'code' in result && 'data' in result) {
    const inner = (result as { data: unknown }).data;
    if (inner && typeof inner === 'object' && 'member' in inner) {
      return inner as MemberProfileResponse;
    }
  }
  return result as MemberProfileResponse;
}

/**
 * 更新会员资料：POST /ai00-s/api/ai/profile_update
 * 仅更新提供的字段（部分更新）
 *
 * token 和 baseUrl 由 fetchWithAuth 内部处理(401 自动 refresh + 重试)
 */
export async function updateMemberProfile(
  fields: ProfileUpdateFields
): Promise<ProfileUpdateResponse> {
  const data = await fetchWithAuth<{ code: number; message?: string; data: ProfileUpdateResponse }>(
    '/ai00-s/api/ai/profile_update',
    {
      method: 'POST',
      body: JSON.stringify(fields),
    }
  );
  if (data.code !== 0) {
    throw new Error(data.message || 'Failed to update profile');
  }
  return data.data;
}

/** Strict profile shape returned by GET /api/v1/me/profile. */
export interface MemberProfileV1Response {
  memberId: number;
  username: string;
  email: string;
  planTier: string;
  createdAt: string;
  nickname: string | null;
  bio: string | null;
  avatarData: string | null;
  avatarSnapshot: string | null;
  avatarRevision: number;
  avatarSetupRequired: boolean;
  profileTheme: string;
  location: string | null;
  website: string | null;
  coverPath: string;
}

export type ProfilePatchFields = Partial<{
  expectedAvatarRevision: number;
  nickname: string | null;
  bio: string | null;
  avatarData: AvatarProfilePatch['avatarData'] | null;
  avatarGraph: AvatarProfilePatch['avatarGraph'] | null;
  avatarSnapshot: string | null;
  profileTheme: string;
  location: string | null;
  website: string | null;
  coverPath: string;
}>;

export interface MemberProfilePatchResponse extends AvatarProfilePatchResponse {
  profileTheme: string;
  location: string | null;
  website: string | null;
  coverPath: string;
}

export class AvatarProfileConflictError extends Error {
  constructor() {
    super('Profile revision mismatch');
    this.name = 'AvatarProfileConflictError';
  }
}

function unwrapProfileResponse<T>(data: { code?: unknown; message?: unknown; data?: unknown }): T {
  if (data.code !== 0 || !('data' in data)) {
    throw new Error(typeof data.message === 'string' ? data.message : 'Failed to update profile');
  }
  return data.data as T;
}

export async function getMyProfile(signal?: AbortSignal): Promise<MemberProfileV1Response> {
  const data = await fetchWithAuth<{ code?: unknown; message?: unknown; data?: unknown }>(
    '/api/v1/me/profile',
    { signal },
  );
  return unwrapProfileResponse<MemberProfileV1Response>(data);
}

/** Exact partial PATCH. Omitted keys stay omitted; only explicit null clears. */
export async function patchMyProfile(
  fields: ProfilePatchFields,
  signal?: AbortSignal,
): Promise<MemberProfilePatchResponse> {
  if (!Number.isSafeInteger(fields.expectedAvatarRevision) || fields.expectedAvatarRevision! < 0) {
    throw new Error('expectedAvatarRevision is required');
  }
  const data = await fetchWithAuth<{ code?: unknown; message?: unknown; data?: unknown }>(
    '/api/v1/me/profile',
    {
      method: 'PATCH',
      body: JSON.stringify(fields),
      signal,
    },
  );
  if (data.code === 409) throw new AvatarProfileConflictError();
  return unwrapProfileResponse<MemberProfilePatchResponse>(data);
}

export const commitAvatarProfile: (
  patch: AvatarProfilePatch,
  signal?: AbortSignal,
) => Promise<AvatarProfilePatchResponse> = patchMyProfile;

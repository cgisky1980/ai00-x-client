// ========================================================================
// 花园社交系统 API 客户端
// ========================================================================

import type { Neighbor, VisitRequest } from './types';
import { getBaseUrl } from '../config';
import { tokenManager } from '../tokenManager';
import {
    getAi00sInternalToken,
    isApiError,
    unwrapApiResponse,
    type ApiResponse,
} from '@ai00-x/shared';

export interface UnderlayProfile {
    avatarData: string | null;
    avatarSetupRequired: boolean;
    nickname?: string | null;
}

/** Tauri 从 vault 恢复最新 token；Web 直接使用 tokenManager 的现有会话。 */
async function getValidToken(): Promise<string | null> {
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke<boolean>('restore_auth_from_vault');
    } catch {
        // 非 Tauri 或 vault 不可用时，tokenManager 仍可能持有有效 Web 会话。
    }
    return tokenManager.getValidAccessToken();
}

export class GardenApi {
    private baseUrl: string | null;
    private tokenGetter: () => Promise<string | null>;

    /**
     * @param baseUrl API 基础 URL（留空则从统一配置读取）
     * @param tokenGetter 获取认证 token 的异步函数
     */
    constructor(baseUrl?: string, tokenGetter?: () => Promise<string | null>) {
        this.baseUrl = baseUrl ?? null;
        this.tokenGetter = tokenGetter ?? getValidToken;
    }

    /** 获取 baseUrl（优先使用构造时传入的，否则从统一配置读取） */
    private async resolveBaseUrl(): Promise<string> {
        if (this.baseUrl) return this.baseUrl;
        return getBaseUrl();
    }

    /** 发起 API 请求 */
    private async request<T>(
        path: string,
        options: RequestInit = {},
    ): Promise<T> {
        const token = await this.tokenGetter();
        const base = await this.resolveBaseUrl();
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...(options.headers as Record<string, string>),
        };
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }
        // CSRF 豁免：POST 直达远程服务器，WebView origin 不在其白名单（与 web-ui fetchWithAuth 一致）
        headers['X-Ai00-Internal-Token'] = await getAi00sInternalToken();

        const resp = await fetch(`${base}${path}`, {
            ...options,
            headers,
        });

        if (!resp.ok) {
            throw new Error(`API ${path} failed: ${resp.status} ${resp.statusText}`);
        }

        const json: ApiResponse<T> = await resp.json();
        if (isApiError(json)) {
            throw new Error(`API ${path} error: ${json.message}`);
        }
        return unwrapApiResponse<T>(json);
    }

    /** 严格 profile：旧头像、空指针或需要设置都会在头像宿主层拒绝进入。 */
    async getMyProfile(signal?: AbortSignal): Promise<UnderlayProfile> {
        return this.request<UnderlayProfile>('/api/v1/me/profile', { signal });
    }

    /** 获取 NPC 邻居列表 */
    async getNeighbors(): Promise<Neighbor[]> {
        const data = await this.request<{ neighbors: Neighbor[] }>(
            '/ai00-s/api/ai/neighbors',
        );
        return data.neighbors;
    }

    /** 请求一个访客（服务器决定派谁来、带什么种子） */
    async requestVisit(): Promise<VisitRequest | null> {
        const data = await this.request<{ visitor: Neighbor | null; broughtSeed?: string }>(
            '/ai00-s/api/ai/visits/request',
            { method: 'POST' },
        );
        if (!data.visitor) return null;
        return {
            visitor: data.visitor,
            broughtSeed: data.broughtSeed ?? 'sunflower',
        };
    }
}

/** 单例实例 */
let _instance: GardenApi | null = null;

export function getGardenApi(): GardenApi {
    if (!_instance) {
        _instance = new GardenApi();
    }
    return _instance;
}

export function initGardenApi(baseUrl: string, tokenGetter?: () => Promise<string | null>): GardenApi {
    _instance = new GardenApi(baseUrl, tokenGetter);
    return _instance;
}

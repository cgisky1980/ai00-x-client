import { createProfileAvatarHost } from 'aa-avatar-host';
import type { Neighbor } from '../api/types';
import { buildNpcSelection } from './npcLooks';

export interface UnderlayAvatarProfile {
  avatarData: string | null;
  avatarSetupRequired: boolean;
  nickname?: string | null;
}

const openAvatar = createProfileAvatarHost({ baseUrl: import.meta.env.BASE_URL });

/** 主角必须使用服务端精确安装的 aa-avatar；未设置或旧格式均不渲染。 */
export function openUnderlayProfileAvatar(profile: UnderlayAvatarProfile, signal?: AbortSignal) {
  if (profile.avatarSetupRequired || typeof profile.avatarData !== 'string' || !profile.avatarData) {
    throw new Error('A configured aa-avatar is required before entering the desktop garden');
  }
  return openAvatar({ avatarData: profile.avatarData, avatarSetupRequired: false }, signal);
}

/** 访客使用服务端精确选择；本地/服务端预设则从已验证 bundled selection 派生。 */
export function openNeighborAvatar(neighbor: Neighbor, signal?: AbortSignal) {
  if (neighbor.avatarPreset) {
    const presetId = neighbor.avatarPreset;
    return openAvatar({ avatarData: null, avatarSetupRequired: true }, signal).then(host => ({
      ...host,
      selection: buildNpcSelection(host.catalog, host.selection, {
        memberId: neighbor.memberId,
        presetId,
      }),
    }));
  }
  if (typeof neighbor.avatarData !== 'string' || !neighbor.avatarData) {
    throw new Error('Neighbor does not provide a valid aa-avatar selection');
  }
  return openAvatar({ avatarData: neighbor.avatarData, avatarSetupRequired: false }, signal);
}

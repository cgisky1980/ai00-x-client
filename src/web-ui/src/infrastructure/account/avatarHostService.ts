import { createProfileAvatarHost, type ProfileAvatarHost } from 'aa-avatar-host';
import type { MemberProfileV1Response } from './api';

const openAvatar = createProfileAvatarHost({ baseUrl: import.meta.env.BASE_URL });

/** Opens only the profile's exact active installation; legacy data never becomes a fallback. */
export function openProfileAvatar(
  profile: MemberProfileV1Response,
  signal?: AbortSignal,
): Promise<ProfileAvatarHost> {
  return openAvatar(profile, signal);
}

export type { ProfileAvatarHost } from 'aa-avatar-host';

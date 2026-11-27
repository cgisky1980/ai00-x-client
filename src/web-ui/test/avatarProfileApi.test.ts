import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fetchWithAuth } from '@/infrastructure/auth/fetchWithAuth';
import {
  AvatarProfileConflictError,
  getMyProfile,
  patchMyProfile,
} from '../src/infrastructure/account/api';

vi.mock('@/infrastructure/auth/fetchWithAuth', () => ({ fetchWithAuth: vi.fn() }));

const mockedFetch = vi.mocked(fetchWithAuth);

describe('strict member profile API', () => {
  beforeEach(() => mockedFetch.mockReset());

  test('reads the revision and setup status from the v1 profile', async () => {
    const profile = {
      memberId: 1,
      username: 'member',
      email: 'member@example.test',
      planTier: 'free',
      createdAt: '2026-11-27T00:00:00Z',
      nickname: null,
      bio: null,
      avatarData: null,
      avatarSnapshot: null,
      avatarRevision: 0,
      avatarSetupRequired: true,
      profileTheme: '',
      location: null,
      website: null,
      coverPath: '',
    };
    mockedFetch.mockResolvedValue({ code: 0, data: profile });
    await expect(getMyProfile()).resolves.toEqual(profile);
    expect(mockedFetch).toHaveBeenCalledWith('/api/v1/me/profile', { signal: undefined });
  });

  test('serializes only supplied keys and preserves explicit null', async () => {
    mockedFetch.mockResolvedValue({ code: 0, data: { avatarRevision: 8 } });
    await patchMyProfile({ expectedAvatarRevision: 7, nickname: 'new', bio: null });
    const [, init] = mockedFetch.mock.calls[0];
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ expectedAvatarRevision: 7, nickname: 'new', bio: null });
  });

  test('turns revision conflicts into a typed error without retrying', async () => {
    mockedFetch.mockResolvedValue({ code: 409, message: 'profile revision mismatch' });
    await expect(patchMyProfile({ expectedAvatarRevision: 7, nickname: 'new' }))
      .rejects.toBeInstanceOf(AvatarProfileConflictError);
    expect(mockedFetch).toHaveBeenCalledOnce();
  });

  test('serializes community metadata without clearing omitted avatar pointers', async () => {
    const response = {
      avatarRevision: 9,
      avatarSetupRequired: false,
      avatarData: 'aa-avatar',
      avatarSnapshot: 'data:image/webp;base64,AAAA',
      profileTheme: 'songyan',
      location: 'Hangzhou',
      website: null,
      coverPath: '/api/v1/community/media/1/cover.webp',
    };
    mockedFetch.mockResolvedValue({ code: 0, data: response });
    await expect(patchMyProfile({
      expectedAvatarRevision: 8,
      profileTheme: 'songyan',
      location: 'Hangzhou',
      website: null,
      coverPath: '/api/v1/community/media/1/cover.webp',
    })).resolves.toEqual(response);
    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({
      expectedAvatarRevision: 8,
      profileTheme: 'songyan',
      location: 'Hangzhou',
      website: null,
      coverPath: '/api/v1/community/media/1/cover.webp',
    });
  });

  test('rejects a missing expected revision before network access', async () => {
    await expect(patchMyProfile({ nickname: 'new' })).rejects.toThrow('expectedAvatarRevision is required');
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

import { describe, expect, test, vi } from 'vitest';
import {
  AVATAR_ERROR_CODES,
  avatarGraphRevision,
  sha256Hex,
} from 'aa-avatar-contracts';
import type { AvatarGraph, AvatarSelection } from 'aa-avatar-contracts';
import type { InstalledAvatarSource } from 'aa-avatar-runtime';
import {
  saveInstalledAvatar,
} from '../src/infrastructure/account/avatarProfileTransaction';
import type {
  AvatarProfilePatch,
  AvatarProfilePatchResponse,
} from '../src/infrastructure/account/avatarProfileTransaction';

const revision = `sha256:${'1'.repeat(64)}`;
const root = { packageId: 'aa:test/default-look/root', version: '1.0.0', revision };
const action = { packageId: 'aa:test/action-family/idle', version: '1.0.0', revision };
const selection: AvatarSelection = {
  format: 'aa-avatar',
  version: 1,
  root,
  slots: {},
  colors: {},
  action,
  graphRevision: avatarGraphRevision([root, action]),
};
const graph: AvatarGraph = { graphRevision: selection.graphRevision, packs: [root, action] };
const source: InstalledAvatarSource = {
  loadGraph: async () => { throw new Error('snapshot injection must own rendering'); },
  readBlob: async () => undefined,
};
const response: AvatarProfilePatchResponse = {
  nickname: null,
  bio: null,
  avatarData: JSON.stringify(selection),
  avatarSnapshot: 'data:image/webp;base64,AAAA',
  avatarRevision: 8,
  avatarSetupRequired: false,
};

function staticVp8lFixture(): Blob {
  const bytes = new Uint8Array(20);
  bytes.set([0x52, 0x49, 0x46, 0x46, 12, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  bytes.set([0x56, 0x50, 0x38, 0x4c, 0, 0, 0, 0], 12);
  return new Blob([bytes], { type: 'image/webp' });
}

describe('installed avatar profile transaction', () => {
  test('commits selection, exact graph, lossless snapshot and revision together', async () => {
    const blob = staticVp8lFixture();
    const commit = vi.fn(async (_patch: AvatarProfilePatch) => response);
    const result = await saveInstalledAvatar(source, selection, {
      graph,
      expectedAvatarRevision: 7,
      produceSnapshot: async () => blob,
      commit,
    });

    expect(commit).toHaveBeenCalledOnce();
    const [patch, signal] = commit.mock.calls[0];
    expect(patch.expectedAvatarRevision).toBe(7);
    expect(patch.avatarData).toEqual(selection);
    expect(patch.avatarGraph).toEqual(graph);
    expect(patch.avatarSnapshot).toMatch(/^data:image\/webp;base64,/);
    expect(signal).toBeUndefined();
    expect(result.record.snapshot.digest).toBe(`sha256:${sha256Hex(new Uint8Array(await blob.arrayBuffer()))}`);
    expect(result.record.snapshot).toMatchObject({ mediaType: 'image/webp', bytes: 20, width: 128, height: 128 });
    expect(result.record.expectedProfileRevision).toBe(7);
    expect(result.profile).toBe(response);
  });

  test('rejects a mismatched graph before rendering or committing', async () => {
    const produce = vi.fn(async () => staticVp8lFixture());
    const commit = vi.fn(async () => response);
    await expect(saveInstalledAvatar(source, selection, {
      graph: { ...graph, graphRevision: `sha256:${'2'.repeat(64)}` },
      expectedAvatarRevision: 7,
      produceSnapshot: produce,
      commit,
    })).rejects.toMatchObject({ code: AVATAR_ERROR_CODES.GRAPH_MISMATCH });
    expect(produce).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  test('never commits a lossy or malformed snapshot', async () => {
    const commit = vi.fn(async () => response);
    await expect(saveInstalledAvatar(source, selection, {
      graph,
      expectedAvatarRevision: 7,
      produceSnapshot: async () => new Blob([new Uint8Array(20)], { type: 'image/webp' }),
      commit,
    })).rejects.toThrow('invalid container');
    expect(commit).not.toHaveBeenCalled();
  });

  test('an obsolete generation cannot commit after snapshot preparation', async () => {
    const controller = new AbortController();
    const commit = vi.fn(async () => response);
    await expect(saveInstalledAvatar(source, selection, {
      graph,
      expectedAvatarRevision: 7,
      signal: controller.signal,
      produceSnapshot: async () => {
        controller.abort();
        return staticVp8lFixture();
      },
      commit,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(commit).not.toHaveBeenCalled();
  });

  test('rejects a non-activating commit response instead of reporting success', async () => {
    const commit = vi.fn(async () => ({
      ...response,
      avatarRevision: 7,
      avatarSetupRequired: true,
    }));
    await expect(saveInstalledAvatar(source, selection, {
      graph,
      expectedAvatarRevision: 7,
      produceSnapshot: async () => staticVp8lFixture(),
      commit,
    })).rejects.toMatchObject({
      code: AVATAR_ERROR_CODES.INVALID_VALUE,
      message: 'Profile commit did not return an active avatar revision',
    });
    expect(commit).toHaveBeenCalledOnce();
  });

  test('surfaces server revision conflicts without retrying the transaction', async () => {
    const conflict = new Error('Profile revision mismatch');
    const commit = vi.fn(async () => { throw conflict; });
    await expect(saveInstalledAvatar(source, selection, {
      graph,
      expectedAvatarRevision: 7,
      produceSnapshot: async () => staticVp8lFixture(),
      commit,
    })).rejects.toBe(conflict);
    expect(commit).toHaveBeenCalledOnce();
  });
});

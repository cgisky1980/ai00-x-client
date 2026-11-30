import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  canonicalJson,
  sha256Hex,
  stablePackKey,
  validateAvatarGraph,
  validateAvatarSelection,
} from 'aa-avatar-contracts';
import type { AvatarGraph, AvatarSelection } from 'aa-avatar-contracts';
import { assertStaticLosslessWebp, openInstalledAvatar } from 'aa-avatar-runtime';
import type { InstalledAvatarSource } from 'aa-avatar-runtime';

export const AVATAR_PROFILE_SNAPSHOT_SIZE = 128;
export const AVATAR_PROFILE_SNAPSHOT_POSE = 'Idle/F/Loop/tick-0';

export interface AvatarSnapshotMetadata {
  mediaType: 'image/webp';
  digest: string;
  bytes: number;
  width: number;
  height: number;
}

/** Renderable selection plus the snapshot metadata returned by the host boundary. */
export interface AvatarProfileRecord extends AvatarSelection {
  snapshot: AvatarSnapshotMetadata;
  expectedProfileRevision: number;
}

export interface AvatarProfilePatch {
  expectedAvatarRevision: number;
  avatarData: AvatarSelection;
  /** Optional legacy field; new clients derive referenced packs server-side. */
  avatarGraph?: AvatarGraph;
  avatarSnapshot: string;
  /** Optional text fields may share the same revision-guarded transaction. */
  nickname?: string | null;
  bio?: string | null;
}

export interface AvatarProfilePatchResponse {
  nickname: string | null;
  bio: string | null;
  avatarData: string | null;
  avatarSnapshot: string | null;
  avatarRevision: number;
  avatarSetupRequired: boolean;
}

export type CommitAvatarProfile = (
  patch: AvatarProfilePatch,
  signal?: AbortSignal,
) => Promise<AvatarProfilePatchResponse>;

export type ProduceAvatarSnapshot = (
  selection: AvatarSelection,
  graph: AvatarGraph,
  signal?: AbortSignal,
) => Promise<Blob>;

export interface SaveInstalledAvatarOptions {
  graph: AvatarGraph;
  expectedAvatarRevision: number;
  commit: CommitAvatarProfile;
  signal?: AbortSignal;
  /** Test/alternate host boundary. Production uses the shared Pixi8 snapshot path. */
  produceSnapshot?: ProduceAvatarSnapshot;
}

export interface SavedInstalledAvatar {
  record: AvatarProfileRecord;
  profile: AvatarProfilePatchResponse;
}

function validateRevision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, 'Invalid expected avatar revision');
  }
}

function assertMatchingGraph(selection: AvatarSelection, graph: AvatarGraph): void {
  if (selection.graphRevision !== graph.graphRevision) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Selection and graph revisions differ');
  }
  if (!graph.packs.some(pack => stablePackKey(pack) === stablePackKey(selection.root))) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Selection root is absent from its graph');
  }
}

async function metadataWithDigest(blob: Blob): Promise<AvatarSnapshotMetadata> {
  if (blob.type.toLowerCase() !== 'image/webp') {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, 'Avatar profile snapshot must be WebP');
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assertStaticLosslessWebp(bytes);
  if (!Number.isSafeInteger(blob.size) || blob.size < 1 || blob.size > 64 * 1024 * 1024 ||
      bytes.byteLength !== blob.size) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, 'Invalid avatar profile snapshot size');
  }
  return {
    mediaType: 'image/webp',
    digest: `sha256:${sha256Hex(bytes)}`,
    bytes: bytes.byteLength,
    width: AVATAR_PROFILE_SNAPSHOT_SIZE,
    height: AVATAR_PROFILE_SNAPSHOT_SIZE,
  };
}

function toWebpDataUrl(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return `data:image/webp;base64,${btoa(binary)}`;
}

async function renderProfileSnapshot(
  source: InstalledAvatarSource,
  selection: AvatarSelection,
  graph: AvatarGraph,
  signal?: AbortSignal,
): Promise<Blob> {
  assertMatchingGraph(selection, graph);
  const session = await openInstalledAvatar(source, selection, {
    direction: 'F',
    width: AVATAR_PROFILE_SNAPSHOT_SIZE,
    height: AVATAR_PROFILE_SNAPSHOT_SIZE,
    signal,
  });
  try {
    signal?.throwIfAborted();
    const blob = await session.renderer.snapshot({
      width: AVATAR_PROFILE_SNAPSHOT_SIZE,
      height: AVATAR_PROFILE_SNAPSHOT_SIZE,
      scale: 1,
      type: 'image/webp',
      portrait: true,
    });
    signal?.throwIfAborted();
    return blob;
  } finally {
    session.destroy();
  }
}

function assertCommitResponse(profile: AvatarProfilePatchResponse, expectedRevision: number): void {
  if (!profile || !Number.isSafeInteger(profile.avatarRevision) || profile.avatarRevision <= expectedRevision ||
      profile.avatarSetupRequired !== false || typeof profile.avatarData !== 'string' ||
      typeof profile.avatarSnapshot !== 'string' || profile.avatarData.length === 0 ||
      profile.avatarSnapshot.length === 0) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, 'Profile commit did not return an active avatar revision');
  }
}

/**
 * One profile transaction: validate the exact graph, render a deterministic
 * lossless snapshot, then submit selection/graph/snapshot under one revision.
 * Abort before commit prevents stale prepared results from reaching the server.
 */
export async function saveInstalledAvatar(
  source: InstalledAvatarSource,
  selectionInput: AvatarSelection,
  options: SaveInstalledAvatarOptions,
): Promise<SavedInstalledAvatar> {
  options.signal?.throwIfAborted();
  validateRevision(options.expectedAvatarRevision);
  const selected = validateAvatarSelection(selectionInput);
  if (!selected.ok) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Invalid avatar selection', {
      errors: selected.errors,
    });
  }
  const selection = selected.value;
  const resolved = validateAvatarGraph(options.graph);
  if (!resolved.ok) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Invalid avatar graph', {
      errors: resolved.errors,
    });
  }
  const graph = resolved.value;
  assertMatchingGraph(selection, graph);

  const produce = options.produceSnapshot ?? ((selected, resolved, signal) =>
    renderProfileSnapshot(source, selected, resolved, signal));
  const blob = await produce(selection, graph, options.signal);
  options.signal?.throwIfAborted();
  const snapshot = await metadataWithDigest(blob);
  options.signal?.throwIfAborted();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const record: AvatarProfileRecord = JSON.parse(canonicalJson({
    ...selection,
    snapshot,
    expectedProfileRevision: options.expectedAvatarRevision,
  })) as AvatarProfileRecord;
  const patch: AvatarProfilePatch = {
    expectedAvatarRevision: options.expectedAvatarRevision,
    avatarData: selection,
    avatarSnapshot: toWebpDataUrl(bytes),
  };
  options.signal?.throwIfAborted();
  const profile = await options.commit(patch, options.signal);
  assertCommitResponse(profile, options.expectedAvatarRevision);
  return { record, profile };
}

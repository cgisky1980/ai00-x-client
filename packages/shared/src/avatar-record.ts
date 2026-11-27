import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  canonicalJson,
  sha256Hex,
  validateAvatarSelection,
} from 'aa-avatar-contracts';
import type {
  AvatarSelection as AaAvatarSelection,
  AvatarSetupStatus,
} from 'aa-avatar-contracts';

export type { AvatarSelection as AaAvatarSelection } from 'aa-avatar-contracts';

export interface AvatarSnapshotMetadata {
  mediaType: 'image/webp';
  digest: string;
  bytes: number;
  width: number;
  height: number;
}

/** A renderable selection together with the snapshot required by the profile transaction. */
export interface AvatarRecord extends AaAvatarSelection {
  snapshot: AvatarSnapshotMetadata;
  /** Optimistic-concurrency token. Omit it when no profile revision is available. */
  expectedProfileRevision?: number;
}

export type AvatarSetupRequiredReason = NonNullable<AvatarSetupStatus['reason']>;

export type AvatarRecordParseResult =
  | { status: 'ready'; record: AvatarRecord }
  | { status: 'setup-required'; reason: AvatarSetupRequiredReason; errors?: string[] };

const RECORD_KEYS = new Set([
  'format', 'version', 'root', 'slots', 'colors', 'secondaryColors', 'action', 'graphRevision',
  'snapshot', 'expectedProfileRevision',
]);
const SNAPSHOT_KEYS = new Set(['mediaType', 'digest', 'bytes', 'width', 'height']);
const LEGACY_KEYS = [
  'parts', 'spine', 'boneDoll', 'avatarUrl', 'avatar_url', 'avatarData', 'avatar_data',
  'avatarSnapshot', 'avatar_snapshot', 'imageUrl', 'image_url',
];
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_DIMENSION = 8192;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function setupRequired(
  reason: AvatarSetupRequiredReason,
  errors?: string[],
): AvatarRecordParseResult {
  return errors ? { status: 'setup-required', reason, errors } : { status: 'setup-required', reason };
}

function invalid(errors: string[]): AvatarRecordParseResult {
  return setupRequired('invalid', errors);
}

function isLegacy(input: Record<string, unknown>): boolean {
  if (LEGACY_KEYS.some((key) => Object.hasOwn(input, key))) return true;
  if (!Object.hasOwn(input, 'format') && Object.hasOwn(input, 'snapshot')) return true;
  return typeof input.format === 'string' &&
    ['spine', 'bone-doll', 'static-url', 'image', 'url'].includes(input.format);
}

/** Strip record-only metadata before delegating all avatar semantics to contracts. */
function extractSelection(input: Record<string, unknown>): Record<string, unknown> {
  const selection: Record<string, unknown> = {
    format: input.format,
    version: input.version,
    root: input.root,
    slots: input.slots,
    colors: input.colors,
    graphRevision: input.graphRevision,
  };
  if (Object.hasOwn(input, 'secondaryColors')) selection.secondaryColors = input.secondaryColors;
  if (Object.hasOwn(input, 'action')) selection.action = input.action;
  return selection;
}

function parseSnapshot(value: unknown): AvatarSnapshotMetadata | string[] {
  if (!isRecord(value)) return ['snapshot: must be an object'];
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (!SNAPSHOT_KEYS.has(key)) errors.push(`snapshot.${key}: unknown field`);
  }
  const { mediaType, digest, bytes, width, height } = value;
  if (mediaType !== 'image/webp') {
    errors.push('snapshot.mediaType: must be image/webp');
  }
  if (typeof digest !== 'string' || !DIGEST.test(digest)) {
    errors.push('snapshot.digest: must be a lowercase sha256 digest');
  }
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_SNAPSHOT_BYTES) {
    errors.push(`snapshot.bytes: must be an integer in 1..${MAX_SNAPSHOT_BYTES}`);
  }
  for (const [key, dimension] of [['width', width], ['height', height]] as const) {
    if (typeof dimension !== 'number' || !Number.isSafeInteger(dimension) ||
        dimension < 1 || dimension > MAX_SNAPSHOT_DIMENSION) {
      errors.push(`snapshot.${key}: must be an integer in 1..${MAX_SNAPSHOT_DIMENSION}`);
    }
  }
  if (errors.length > 0 || mediaType !== 'image/webp' ||
      typeof digest !== 'string' || typeof bytes !== 'number' ||
      typeof width !== 'number' || typeof height !== 'number') {
    return errors;
  }
  return { mediaType, digest, bytes, width, height };
}

/**
 * Parse an untrusted persisted or server value. Legacy and malformed values never
 * produce a selection, so callers cannot accidentally render or write a fallback.
 */
export function parseAvatarRecord(input: unknown): AvatarRecordParseResult {
  try {
    if (input === null || input === undefined) return setupRequired('missing');
    if (typeof input === 'string') return setupRequired('legacy');
    if (!isRecord(input)) return invalid(['avatar record: must be an object']);
    if (isLegacy(input)) return setupRequired('legacy');

    const unknownFields = Object.keys(input).filter((key) => !RECORD_KEYS.has(key));
    if (unknownFields.length > 0) {
      return invalid(unknownFields.map((key) => `${key}: unknown field`));
    }

    const selectionResult = validateAvatarSelection(extractSelection(input));
    if (!selectionResult.ok) return invalid(selectionResult.errors);
    if (!Object.hasOwn(input, 'snapshot')) return setupRequired('snapshot-missing');

    const snapshot = parseSnapshot(input.snapshot);
    if (Array.isArray(snapshot)) return invalid(snapshot);

    const record: AvatarRecord = { ...selectionResult.value, snapshot };
    if (Object.hasOwn(input, 'expectedProfileRevision')) {
      const revision = input.expectedProfileRevision;
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
        return invalid(['expectedProfileRevision: must be a non-negative safe integer']);
      }
      record.expectedProfileRevision = revision;
    }
    // Detach nested refs from the untrusted input and normalize property order.
    const canonicalRecord: AvatarRecord = JSON.parse(canonicalJson(record));
    return { status: 'ready', record: canonicalRecord };
  } catch {
    return invalid(['avatar record: input could not be inspected safely']);
  }
}

/** JSON text has its own failure mode; malformed JSON is setup-required, never a throw. */
export function parseAvatarRecordJson(text: string): AvatarRecordParseResult {
  try {
    return parseAvatarRecord(JSON.parse(text) as unknown);
  } catch {
    return invalid(['avatar record: malformed JSON']);
  }
}

function requireRecord(input: unknown): AvatarRecord {
  const parsed = parseAvatarRecord(input);
  if (parsed.status === 'ready') return parsed.record;
  const code = parsed.reason === 'legacy'
    ? AVATAR_ERROR_CODES.LEGACY_AVATAR
    : parsed.reason === 'snapshot-missing'
      ? AVATAR_ERROR_CODES.SNAPSHOT_REQUIRED
      : AVATAR_ERROR_CODES.INVALID_SCHEMA;
  throw new AvatarContractError(code, 'A valid aa-avatar record is required', {
    reason: parsed.reason,
    errors: parsed.errors ?? [],
  });
}

/** Deterministic RFC 8259 JSON for storage, hashing and transport. */
export function serializeAvatarRecord(input: unknown): string {
  return canonicalJson(requireRecord(input));
}

/** Extract the exact contracts selection for server profile persistence. */
export function avatarSelectionFromRecord(input: unknown): AaAvatarSelection {
  const record = requireRecord(input);
  const selection: AaAvatarSelection = {
    format: record.format,
    version: record.version,
    root: record.root,
    slots: record.slots,
    colors: record.colors,
    graphRevision: record.graphRevision,
  };
  if (Object.hasOwn(record, 'secondaryColors')) selection.secondaryColors = record.secondaryColors;
  if (Object.hasOwn(record, 'action')) selection.action = record.action;
  return selection;
}

export interface AvatarSnapshotCacheContext {
  /** Renderer identity/version, for example pixi-avatar-renderer@8.23.0. */
  renderer: string;
  /** Canonical pose identity, for example Idle/F/Loop/tick-0. */
  pose: string;
}

/** Cache identity covers selection, graph, renderer and pose, but not snapshot bytes. */
export function avatarSnapshotCacheKey(
  selection: AaAvatarSelection,
  context: AvatarSnapshotCacheContext,
): string {
  const selected = validateAvatarSelection(extractSelection({ ...selection }));
  if (!selected.ok) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Invalid avatar selection', {
      errors: selected.errors,
    });
  }
  if (typeof context.renderer !== 'string' || context.renderer.trim().length === 0 ||
      context.renderer.length > 512 || typeof context.pose !== 'string' ||
      context.pose.trim().length === 0 || context.pose.length > 512) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, 'Invalid snapshot cache context');
  }
  const identity = {
    selection: selected.value,
    graphRevision: selected.value.graphRevision,
    renderer: context.renderer,
    pose: context.pose,
  };
  return `sha256:${sha256Hex(canonicalJson(identity))}`;
}

import { avatarGraphRevision, stableAssetKey, stablePackKey } from './canonical';
import { AVATAR_ERROR_CODES, AvatarContractError } from './errors';
import type { AvatarContractErrorCode } from './errors';
import type {
  AssetRef,
  AvatarGraph,
  AvatarSelection,
  ClipIndexEntry,
  DownloadGrant,
  InstallPlan,
  InstallationRecord,
  PackManifest,
  PackRef,
  PackType,
} from './types';

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

interface Issue {
  code: AvatarContractErrorCode;
  message: string;
}

type Validator = (value: unknown, path: string, issues: Issue[]) => void;
type JsonRecord = Record<string, unknown>;

const PACK_TYPES: readonly PackType[] = [
  'core-rig', 'core-character', 'default-look', 'outfit', 'action-family', 'held-item',
];
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const PACKAGE_ID = /^aa:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\/(?:core-rig|core-character|default-look|outfit|action-family|held-item)\/[a-z0-9](?:[a-z0-9._-]{0,127})$/;
const PUBLISHER_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ASSET_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
// Rig-authored slots are case-sensitive identifiers (for example Top, ForeArm and HairBack).
const SLOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
const COMPATIBILITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COLOR = /^#[0-9A-F]{6}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ED25519_SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;
const ED25519_PUBLIC_KEY = /^[A-Za-z0-9+/]{43}=$/;

function isCanonicalEd25519Signature(value: string): boolean {
  return ED25519_SIGNATURE.test(value) && 'AQgw'.includes(value[85]);
}

function isCanonicalEd25519PublicKey(value: string): boolean {
  return ED25519_PUBLIC_KEY.test(value) && 'AEIMQUYcgkosw048'.includes(value[42]);
}
const BLOB_PATH = /^(?:textures\/[a-f0-9]{64}\.(?:webp|png)|shared-clips\/[a-f0-9]{64}\.clip\.json|metadata\/[a-f0-9]{64}\.json)$/;
const STABLE_KEY = /^aa:[^\s@#:]+\/[^\s@#:]+\/[^\s@#:]+@[^\s@#:]+#sha256:[a-f0-9]{64}(?::[^\s:]+:sha256:[a-f0-9]{64})?$/;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_JSON_NODES = 100_000;
const MAX_JSON_DEPTH = 64;

function issue(issues: Issue[], code: AvatarContractErrorCode, path: string, message: string): void {
  issues.push({ code, message: `${path}: ${message}` });
}

function isRecord(value: unknown): value is JsonRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Reject non-JSON objects, accessors, cycles, excessive nesting, and dangerous keys. */
function scanJson(value: unknown, path: string, depth: number, ancestors: Set<object>, issues: Issue[], state: { nodes: number }): void {
  state.nodes += 1;
  if (state.nodes > MAX_JSON_NODES) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, `JSON exceeds ${MAX_JSON_NODES} values`);
    return;
  }
  if (depth > MAX_JSON_DEPTH) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, `nesting exceeds ${MAX_JSON_DEPTH}`);
    return;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must be finite');
    return;
  }
  if (typeof value !== 'object') {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must be a JSON value');
    return;
  }
  if (ancestors.has(value)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must not be circular');
    return;
  }
  ancestors.add(value);
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'symbol keys are not allowed');
    }
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length || Object.getOwnPropertyNames(value).length !== value.length + 1) {
        issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'sparse arrays and extra array keys are not allowed');
      }
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
          issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, `${path}[${index}]`, 'must be an enumerable data property');
          continue;
        }
        scanJson(descriptor.value, `${path}[${index}]`, depth + 1, ancestors, issues, state);
      }
      return;
    }
    if (!isRecord(value)) {
      issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must be a plain JSON object');
      return;
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (DANGEROUS_KEYS.has(key)) {
        issue(issues, AVATAR_ERROR_CODES.UNKNOWN_FIELD, `${path}.${key}`, 'dangerous key is not allowed');
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
        issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, `${path}.${key}`, 'must be an enumerable data property');
        continue;
      }
      scanJson(descriptor.value, `${path}.${key}`, depth + 1, ancestors, issues, state);
    }
  } finally {
    ancestors.delete(value);
  }
}

function fields(
  value: unknown,
  path: string,
  issues: Issue[],
  required: readonly string[],
  optional: readonly string[] = [],
): JsonRecord | undefined {
  if (!isRecord(value)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_SCHEMA, path, 'must be an object');
    return undefined;
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(value, key)) issue(issues, AVATAR_ERROR_CODES.INVALID_SCHEMA, `${path}.${key}`, 'is required');
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) issue(issues, AVATAR_ERROR_CODES.UNKNOWN_FIELD, `${path}.${key}`, 'unknown field');
  }
  return value;
}

interface StringOptions {
  min?: number;
  max?: number;
  pattern?: RegExp;
  code?: AvatarContractErrorCode;
}

function string(value: unknown, path: string, issues: Issue[], options: StringOptions = {}): void {
  if (typeof value !== 'string') {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must be a string');
    return;
  }
  if (value.length < (options.min ?? 1) || value.length > (options.max ?? 1024)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, `length must be ${options.min ?? 1}..${options.max ?? 1024}`);
  }
  if (options.pattern && !options.pattern.test(value)) {
    issue(issues, options.code ?? AVATAR_ERROR_CODES.INVALID_VALUE, path, 'has an invalid format');
  }
}

function boolean(value: unknown, path: string, issues: Issue[]): void {
  if (typeof value !== 'boolean') issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must be a boolean');
}

function number(
  value: unknown,
  path: string,
  issues: Issue[],
  minimum: number,
  maximum: number,
  integer = false,
): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must be a finite number');
    return;
  }
  if (value < minimum || value > maximum || (integer && !Number.isInteger(value))) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, `must be ${integer ? 'an integer' : 'a number'} in ${minimum}..${maximum}`);
  }
}

function literal<T extends string | number>(expected: T): Validator {
  return (value, path, issues) => {
    if (value !== expected) {
      issue(issues, AVATAR_ERROR_CODES.INVALID_SCHEMA, path, `must equal ${String(expected)}`);
    }
  };
}

function enumString<T extends string>(values: readonly T[]): Validator {
  return (value, path, issues) => {
    if (typeof value !== 'string' || !values.some((candidate) => candidate === value)) {
      issue(issues, AVATAR_ERROR_CODES.UNSUPPORTED_FORMAT, path, `must be one of ${values.join(', ')}`);
    }
  };
}

function array(value: unknown, path: string, issues: Issue[], item: Validator, maximum = 10_000): void {
  if (!Array.isArray(value)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_SCHEMA, path, 'must be an array');
    return;
  }
  if (value.length > maximum) issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, `must contain at most ${maximum} items`);
  value.forEach((entry, index) => item(entry, `${path}[${index}]`, issues));
}

function optional(value: JsonRecord, key: string, path: string, issues: Issue[], validator: Validator): void {
  if (Object.hasOwn(value, key)) validator(value[key], `${path}.${key}`, issues);
}

const vDigest: Validator = (value, path, issues) =>
  string(value, path, issues, { pattern: DIGEST, code: AVATAR_ERROR_CODES.INVALID_DIGEST });

const vOpaqueId: Validator = (value, path, issues) =>
  string(value, path, issues, { max: 192, pattern: OPAQUE_ID, code: AVATAR_ERROR_CODES.INVALID_REFERENCE });

const vAssetId: Validator = (value, path, issues) =>
  string(value, path, issues, { max: 128, pattern: ASSET_ID, code: AVATAR_ERROR_CODES.INVALID_REFERENCE });

const vPackageId: Validator = (value, path, issues) =>
  string(value, path, issues, { max: 300, pattern: PACKAGE_ID, code: AVATAR_ERROR_CODES.INVALID_REFERENCE });

const vPublisherId: Validator = (value, path, issues) =>
  string(value, path, issues, { max: 64, pattern: PUBLISHER_ID, code: AVATAR_ERROR_CODES.INVALID_REFERENCE });

const vSignature: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['algorithm', 'keyId', 'value']);
  if (!record) return;
  literal('ed25519')(record.algorithm, `${path}.algorithm`, issues);
  vOpaqueId(record.keyId, `${path}.keyId`, issues);
  string(record.value, `${path}.value`, issues, {
    min: 88, max: 88, code: AVATAR_ERROR_CODES.INVALID_SIGNATURE,
  });
  if (typeof record.value === 'string' && !isCanonicalEd25519Signature(record.value)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_SIGNATURE, `${path}.value`, 'must be canonical base64 for 64 bytes');
  }
};

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const PARTIAL_VERSION = /^(0|[1-9]\d*|x|X|\*)(?:\.(0|[1-9]\d*|x|X|\*))?(?:\.(0|[1-9]\d*|x|X|\*))?$/;

export function isSemver(value: string): boolean {
  return SEMVER.test(value);
}

function isPartialVersion(value: string): boolean {
  const match = PARTIAL_VERSION.exec(value);
  if (!match) return false;
  const parts = match.slice(1).filter((part) => part !== undefined);
  let wildcardSeen = false;
  for (const part of parts) {
    if (part === 'x' || part === 'X' || part === '*') wildcardSeen = true;
    else if (wildcardSeen) return false;
  }
  return true;
}

/** Supports exact versions, comparators, caret/tilde, partials, hyphen ranges, and OR. */
export function isSemverRange(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  return value.split('||').every((branch) => {
    const clause = branch.trim();
    if (clause === '*' || isSemver(clause) || isPartialVersion(clause)) return true;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(clause);
    if (hyphen) return isSemver(hyphen[1]) && isSemver(hyphen[2]);
    const tokens = clause.split(/\s+/);
    return tokens.length > 0 && tokens.every((token) => {
      const modifier = /^([~^])(.+)$/.exec(token);
      if (modifier) return isSemver(modifier[2]) || isPartialVersion(modifier[2]);
      const comparator = /^(<=|>=|<|>|=)(.+)$/.exec(token);
      if (comparator) return isSemver(comparator[2]);
      return false;
    });
  });
}

function vPackRefMembers(record: JsonRecord, path: string, issues: Issue[]): void {
  vPackageId(record.packageId, `${path}.packageId`, issues);
  string(record.version, `${path}.version`, issues, {
    max: 256, pattern: SEMVER, code: AVATAR_ERROR_CODES.INVALID_VERSION,
  });
  vDigest(record.revision, `${path}.revision`, issues);
}

const vPackRef: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['packageId', 'version', 'revision']);
  if (record) vPackRefMembers(record, path, issues);
};

const vImageVariant: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['mediaType', 'digest', 'bytes']);
  if (!record) return;
  enumString(['image/webp', 'image/png'] as const)(record.mediaType, `${path}.mediaType`, issues);
  vDigest(record.digest, `${path}.digest`, issues);
  number(record.bytes, `${path}.bytes`, issues, 1, MAX_IMAGE_BYTES, true);
};

const vAssetRef: Validator = (value, path, issues) => {
  const record = fields(value, path, issues,
    ['packageId', 'version', 'revision', 'assetId', 'pixelDigest', 'variants']);
  if (!record) return;
  vPackRefMembers(record, path, issues);
  vAssetId(record.assetId, `${path}.assetId`, issues);
  vDigest(record.pixelDigest, `${path}.pixelDigest`, issues);
  array(record.variants, `${path}.variants`, issues, vImageVariant, 2);
  if (Array.isArray(record.variants)) {
    const mediaTypes = new Set<string>();
    const digests = new Set<string>();
    let hasPng = false;
    for (const variant of record.variants) {
      if (!isRecord(variant)) continue;
      if (typeof variant.mediaType === 'string') {
        if (mediaTypes.has(variant.mediaType)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.variants`, `duplicate media type ${variant.mediaType}`);
        mediaTypes.add(variant.mediaType);
        if (variant.mediaType === 'image/png') hasPng = true;
      }
      if (typeof variant.digest === 'string') {
        if (digests.has(variant.digest)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.variants`, `duplicate digest ${variant.digest}`);
        digests.add(variant.digest);
      }
    }
    if (!hasPng) issue(issues, AVATAR_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE, `${path}.variants`, 'a PNG fallback is required');
  }
};

const vDependencyRef: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['packageId', 'range'], ['optional']);
  if (!record) return;
  vPackageId(record.packageId, `${path}.packageId`, issues);
  string(record.range, `${path}.range`, issues, { max: 512, code: AVATAR_ERROR_CODES.INVALID_VERSION });
  if (typeof record.range === 'string' && !isSemverRange(record.range)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VERSION, `${path}.range`, 'must be a semver range');
  }
  optional(record, 'optional', path, issues, boolean);
};

const vCompatibility: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, [], ['rig', 'socket', 'bone', 'mask', 'action']);
  if (!record) return;
  for (const key of ['rig', 'socket', 'bone', 'mask', 'action']) {
    optional(record, key, path, issues, (entry, entryPath, entryIssues) =>
      string(entry, entryPath, entryIssues, { max: 128, pattern: COMPATIBILITY_ID }));
  }
};

const vPublisher: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['id'], ['name', 'publicKey']);
  if (!record) return;
  vPublisherId(record.id, `${path}.id`, issues);
  optional(record, 'name', path, issues, (entry, entryPath, entryIssues) =>
    string(entry, entryPath, entryIssues, { max: 128 }));
  optional(record, 'publicKey', path, issues, (entry, entryPath, entryIssues) =>
    string(entry, entryPath, entryIssues, {
      min: 44, max: 44, code: AVATAR_ERROR_CODES.INVALID_SIGNATURE,
    }));
  if (typeof record.publicKey === 'string' && !isCanonicalEd25519PublicKey(record.publicKey)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_SIGNATURE, `${path}.publicKey`, 'must be canonical base64 for 32 bytes');
  }
};

const vPackLink: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['relation', 'packageId', 'range']);
  if (!record) return;
  enumString(['compatibility', 'linked-part'] as const)(record.relation, `${path}.relation`, issues);
  vPackageId(record.packageId, `${path}.packageId`, issues);
  string(record.range, `${path}.range`, issues, { max: 512, code: AVATAR_ERROR_CODES.INVALID_VERSION });
  if (typeof record.range === 'string' && !isSemverRange(record.range)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VERSION, `${path}.range`, 'must be a semver range');
  }
};

export function isSafeBlobPath(value: string): boolean {
  return BLOB_PATH.test(value);
}

const vBlobPath: Validator = (value, path, issues) => {
  string(value, path, issues, { max: 256, code: AVATAR_ERROR_CODES.UNSAFE_PATH });
  if (typeof value === 'string' && !isSafeBlobPath(value)) {
    issue(issues, AVATAR_ERROR_CODES.UNSAFE_PATH, path, 'must be a whitelisted content-addressed blob path');
  }
};

const vStringRecord = (keyValidator: Validator, valueValidator: Validator, maximum = 10_000): Validator =>
  (value, path, issues) => {
    if (!isRecord(value)) {
      issue(issues, AVATAR_ERROR_CODES.INVALID_SCHEMA, path, 'must be an object');
      return;
    }
    const record = value;
    const keys = Object.keys(record);
    if (keys.length > maximum) issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, `must contain at most ${maximum} entries`);
    for (const key of keys) {
      keyValidator(key, `${path}.${key}`, issues);
      valueValidator(record[key], `${path}.${key}`, issues);
    }
  };

const vJsonValue: Validator = (value, path, issues) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => vJsonValue(entry, `${path}[${index}]`, issues));
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      string(key, `${path}.${key}`, issues, { max: 128 });
      vJsonValue(entry, `${path}.${key}`, issues);
    }
    return;
  }
  issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, path, 'must be a JSON value');
};

const vExternalBlobs: Validator = (value, path, issues) => {
  vStringRecord(vBlobPath, vDigest)(value, path, issues);
  if (!isRecord(value)) return;
  for (const [blobPath, digest] of Object.entries(value)) {
    if (typeof digest !== 'string' || !DIGEST.test(digest)) continue;
    const match = /^(?:textures|shared-clips|metadata)\/([a-f0-9]{64})\./.exec(blobPath);
    if (match && match[1] !== digest.slice('sha256:'.length)) {
      issue(issues, AVATAR_ERROR_CODES.INVALID_DIGEST, `${path}.${blobPath}`, 'path digest does not match blob digest');
    }
  }
};

const vManifest: Validator = (value, path, issues) => {
  const record = fields(value, path, issues,
    ['schemaVersion', 'package', 'type', 'publisher', 'compatibility', 'dependencies', 'assets', 'externalBlobs', 'signature'],
    ['links']);
  if (!record) return;
  literal(1)(record.schemaVersion, `${path}.schemaVersion`, issues);
  vPackRef(record.package, `${path}.package`, issues);
  enumString(PACK_TYPES)(record.type, `${path}.type`, issues);
  vPublisher(record.publisher, `${path}.publisher`, issues);
  vCompatibility(record.compatibility, `${path}.compatibility`, issues);
  array(record.dependencies, `${path}.dependencies`, issues, vDependencyRef);
  array(record.assets, `${path}.assets`, issues, vAssetRef);
  vExternalBlobs(record.externalBlobs, `${path}.externalBlobs`, issues);
  optional(record, 'links', path, issues, (entry, entryPath, entryIssues) =>
    array(entry, entryPath, entryIssues, vPackLink));
  vSignature(record.signature, `${path}.signature`, issues);

  if (isRecord(record.package) && typeof record.package.packageId === 'string') {
    const packageParts = record.package.packageId.split('/');
    if (record.type !== packageParts[1]) {
      issue(issues, AVATAR_ERROR_CODES.INVALID_REFERENCE, `${path}.type`, 'must match the package ID type');
    }
    if (isRecord(record.publisher) && typeof record.publisher.id === 'string' && packageParts[0] !== `aa:${record.publisher.id}`) {
      issue(issues, AVATAR_ERROR_CODES.INVALID_REFERENCE, `${path}.publisher.id`, 'must match the package ID publisher');
    }
  }
  if (Array.isArray(record.assets)) {
    const ids = new Set<string>();
    for (const asset of record.assets) {
      if (!isRecord(asset) || typeof asset.assetId !== 'string') continue;
      if (ids.has(asset.assetId)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.assets`, `duplicate asset ID ${asset.assetId}`);
      ids.add(asset.assetId);
      if (isRecord(record.package)) {
        for (const key of ['packageId', 'version', 'revision']) {
          if (asset[key] !== record.package[key]) {
            issue(issues, AVATAR_ERROR_CODES.INVALID_REFERENCE, `${path}.assets`, `asset ${asset.assetId} ${key} must match its manifest package`);
          }
        }
      }
    }
  }
  if (Array.isArray(record.dependencies)) {
    const ids = new Set<string>();
    for (const dependency of record.dependencies) {
      if (!isRecord(dependency) || typeof dependency.packageId !== 'string') continue;
      if (ids.has(dependency.packageId)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.dependencies`, `duplicate dependency ${dependency.packageId}`);
      ids.add(dependency.packageId);
    }
  }
};

const vColorRecord: Validator = (value, path, issues) => {
  vStringRecord(
    (key, keyPath, keyIssues) => string(key, keyPath, keyIssues, { max: 128, pattern: SLOT_ID }),
    (entry, entryPath, entryIssues) => string(entry, entryPath, entryIssues, {
      min: 7, max: 7, pattern: COLOR, code: AVATAR_ERROR_CODES.INVALID_VALUE,
    }),
  )(value, path, issues);
};

const vSelection: Validator = (value, path, issues) => {
  const record = fields(value, path, issues,
    ['format', 'version', 'root', 'slots', 'colors', 'graphRevision'], ['action', 'secondaryColors']);
  if (!record) return;
  if (Object.hasOwn(record, 'parts') || (Object.hasOwn(record, 'colors') && !Object.hasOwn(record, 'format'))) {
    issue(issues, AVATAR_ERROR_CODES.LEGACY_AVATAR, path, 'legacy avatar records are not supported');
  }
  if (record.format !== undefined && record.format !== 'aa-avatar') {
    issue(issues, AVATAR_ERROR_CODES.UNSUPPORTED_FORMAT, `${path}.format`, 'only aa-avatar is supported');
  } else {
    literal('aa-avatar')(record.format, `${path}.format`, issues);
  }
  literal(1)(record.version, `${path}.version`, issues);
  vPackRef(record.root, `${path}.root`, issues);
  vStringRecord(
    (key, keyPath, keyIssues) => string(key, keyPath, keyIssues, { max: 128, pattern: SLOT_ID }),
    vAssetRef,
  )(record.slots, `${path}.slots`, issues);
  vColorRecord(record.colors, `${path}.colors`, issues);
  optional(record, 'secondaryColors', path, issues, vColorRecord);
  optional(record, 'action', path, issues, vPackRef);
  vDigest(record.graphRevision, `${path}.graphRevision`, issues);
};

const vGraph: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['graphRevision', 'packs']);
  if (!record) return;
  vDigest(record.graphRevision, `${path}.graphRevision`, issues);
  array(record.packs, `${path}.packs`, issues, vPackRef, 2048);
  if (!Array.isArray(record.packs)) return;
  if (record.packs.length === 0) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, `${path}.packs`, 'must contain at least one package');
  }
  const packageIds = new Set<string>();
  const validPacks: PackRef[] = [];
  let packsValid = true;
  record.packs.forEach((pack, index) => {
    const validated = validatePackRef(pack);
    if (!validated.ok) {
      packsValid = false;
      return;
    }
    validPacks.push(validated.value);
    if (packageIds.has(validated.value.packageId)) {
      issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.packs[${index}].packageId`, 'duplicate graph package');
    }
    packageIds.add(validated.value.packageId);
  });
  if (packsValid && record.packs.length > 0) {
    const actual = avatarGraphRevision(validPacks);
    if (actual !== record.graphRevision) {
      issue(issues, AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${path}.graphRevision`, 'does not match the canonical packages array');
    }
  }
};

const vTimestamp: Validator = (value, path, issues) => {
  string(value, path, issues, { min: 24, max: 24, pattern: TIMESTAMP, code: AVATAR_ERROR_CODES.INVALID_TIMESTAMP });
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_TIMESTAMP, path, 'must be a valid UTC timestamp');
  }
};

const vDependencyNode: Validator = (value, path, issues) => {
  const record = fields(value, path, issues, ['ref', 'manifest', 'depth']);
  if (!record) return;
  vPackRef(record.ref, `${path}.ref`, issues);
  vManifest(record.manifest, `${path}.manifest`, issues);
  number(record.depth, `${path}.depth`, issues, 0, Number.MAX_SAFE_INTEGER, true);
  if (isRecord(record.ref) && isRecord(record.manifest) && isRecord(record.manifest.package)) {
    for (const key of ['packageId', 'version', 'revision']) {
      if (record.ref[key] !== record.manifest.package[key]) {
        issue(issues, AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${path}.ref.${key}`, 'must match the node manifest');
      }
    }
  }
};

const vPlan: Validator = (value, path, issues) => {
  const record = fields(value, path, issues,
    ['planId', 'root', 'nodes', 'assets', 'sharedBlobs', 'required', 'deferred', 'pruneCandidates', 'expiresAt']);
  if (!record) return;
  vOpaqueId(record.planId, `${path}.planId`, issues);
  vPackRef(record.root, `${path}.root`, issues);
  array(record.nodes, `${path}.nodes`, issues, vDependencyNode, 4096);
  array(record.assets, `${path}.assets`, issues, vAssetRef);
  for (const key of ['sharedBlobs', 'required', 'deferred']) {
    array(record[key], `${path}.${key}`, issues, vBlobPath);
    if (Array.isArray(record[key])) {
      const paths = new Set<string>();
      for (const blobPath of record[key]) {
        if (typeof blobPath !== 'string') continue;
        if (paths.has(blobPath)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.${key}`, `duplicate blob path ${blobPath}`);
        paths.add(blobPath);
      }
    }
  }
  if (Array.isArray(record.required) && Array.isArray(record.deferred)) {
    const required = new Set(record.required.filter((entry): entry is string => typeof entry === 'string'));
    for (const blobPath of record.deferred) {
      if (typeof blobPath === 'string' && required.has(blobPath)) {
        issue(issues, AVATAR_ERROR_CODES.CONFLICT, `${path}.deferred`, `blob ${blobPath} cannot be both required and deferred`);
      }
    }
  }
  array(record.pruneCandidates, `${path}.pruneCandidates`, issues, (entry, entryPath, entryIssues) =>
    string(entry, entryPath, entryIssues, { max: 512, pattern: STABLE_KEY, code: AVATAR_ERROR_CODES.INVALID_REFERENCE }));
  vTimestamp(record.expiresAt, `${path}.expiresAt`, issues);

  if (Array.isArray(record.nodes)) {
    const packageIds = new Set<string>();
    const revisions = new Set<string>();
    let hasRoot = false;
    for (const node of record.nodes) {
      if (!isRecord(node) || !isRecord(node.ref)) continue;
      const packageId = node.ref.packageId;
      if (typeof packageId !== 'string') continue;
      const ref = node.ref;
      if (packageIds.has(packageId)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.nodes`, `duplicate package ${packageId}`);
      packageIds.add(packageId);
      if (typeof ref.version === 'string' && typeof ref.revision === 'string') {
        const key = stablePackKey({ packageId, version: ref.version, revision: ref.revision });
        if (revisions.has(key)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.nodes`, `duplicate revision ${key}`);
        revisions.add(key);
      }
      const rootRecord = isRecord(record.root) ? record.root : undefined;
      if (rootRecord && Object.keys(rootRecord).every((key) => ref[key] === rootRecord[key]) && node.depth === 0) hasRoot = true;
    }
    if (isRecord(record.root) && typeof record.root.packageId === 'string' && !packageIds.has(record.root.packageId)) {
      issue(issues, AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${path}.root`, 'root package is absent from nodes');
    }
    if (!hasRoot) issue(issues, AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${path}.nodes`, 'root must have exactly one depth-zero node');
  }
  if (Array.isArray(record.nodes) && Array.isArray(record.assets)) {
    const nodeRefs = new Map<string, JsonRecord>();
    const nodeManifests = new Map<string, JsonRecord>();
    for (const node of record.nodes) {
      if (isRecord(node) && isRecord(node.ref) && typeof node.ref.packageId === 'string') {
        nodeRefs.set(node.ref.packageId, node.ref);
        if (isRecord(node.manifest)) nodeManifests.set(node.ref.packageId, node.manifest);
      }
    }
    const allowedBlobs = new Set<string>();
    const manifestAssetKeys = new Set<string>();
    for (const nodeManifest of nodeManifests.values()) {
      if (isRecord(nodeManifest.externalBlobs)) {
        for (const blobPath of Object.keys(nodeManifest.externalBlobs)) allowedBlobs.add(blobPath);
      }
      if (Array.isArray(nodeManifest.assets)) {
        for (const manifestAsset of nodeManifest.assets) {
          if (!isRecord(manifestAsset) || typeof manifestAsset.packageId !== 'string' ||
              typeof manifestAsset.version !== 'string' || typeof manifestAsset.revision !== 'string' ||
              typeof manifestAsset.assetId !== 'string' || typeof manifestAsset.pixelDigest !== 'string') continue;
          manifestAssetKeys.add(stableAssetKey({
            packageId: manifestAsset.packageId, version: manifestAsset.version, revision: manifestAsset.revision,
            assetId: manifestAsset.assetId, pixelDigest: manifestAsset.pixelDigest, variants: [],
          }));
          if (!Array.isArray(manifestAsset.variants)) continue;
          for (const variant of manifestAsset.variants) {
            if (!isRecord(variant) || typeof variant.digest !== 'string' || !DIGEST.test(variant.digest)) continue;
            const extension = variant.mediaType === 'image/webp' ? 'webp' : variant.mediaType === 'image/png' ? 'png' : undefined;
            if (extension) allowedBlobs.add(`textures/${variant.digest.slice('sha256:'.length)}.${extension}`);
          }
        }
      }
    }
    for (const key of ['sharedBlobs', 'required', 'deferred']) {
      if (!Array.isArray(record[key])) continue;
      for (const blobPath of record[key]) {
        if (typeof blobPath === 'string' && isSafeBlobPath(blobPath) && !allowedBlobs.has(blobPath)) {
          issue(issues, AVATAR_ERROR_CODES.INVALID_REFERENCE, `${path}.${key}`, `blob ${blobPath} is absent from the dependency graph`);
        }
      }
    }
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (const asset of record.assets) {
      if (!isRecord(asset) || typeof asset.packageId !== 'string' || typeof asset.assetId !== 'string') continue;
      const id = `${asset.packageId}:${asset.assetId}`;
      if (ids.has(id)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.assets`, `duplicate asset ${id}`);
      ids.add(id);
      if (typeof asset.version === 'string' && typeof asset.revision === 'string' && typeof asset.pixelDigest === 'string') {
        const key = stableAssetKey({
          packageId: asset.packageId, version: asset.version, revision: asset.revision,
          assetId: asset.assetId, pixelDigest: asset.pixelDigest, variants: [],
        });
        if (keys.has(key)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.assets`, `duplicate asset identity ${key}`);
        if (!manifestAssetKeys.has(key)) issue(issues, AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${path}.assets`, `asset ${id} is absent from its node manifest`);
        keys.add(key);
      }
      const ref = nodeRefs.get(asset.packageId);
      if (!ref) issue(issues, AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${path}.assets`, `asset ${id} has no dependency node`);
      else for (const field of ['version', 'revision']) {
        if (asset[field] !== ref[field]) issue(issues, AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${path}.assets`, `asset ${id} ${field} does not match its node`);
      }
    }
  }
};

const vGrant: Validator = (value, path, issues) => {
  const record = fields(value, path, issues,
    ['grantId', 'memberId', 'planId', 'revision', 'digest', 'expiresAt', 'signature'], ['offlineUntil']);
  if (!record) return;
  vOpaqueId(record.grantId, `${path}.grantId`, issues);
  vOpaqueId(record.memberId, `${path}.memberId`, issues);
  vOpaqueId(record.planId, `${path}.planId`, issues);
  vDigest(record.revision, `${path}.revision`, issues);
  vDigest(record.digest, `${path}.digest`, issues);
  vTimestamp(record.expiresAt, `${path}.expiresAt`, issues);
  optional(record, 'offlineUntil', path, issues, vTimestamp);
  vSignature(record.signature, `${path}.signature`, issues);
  if (typeof record.expiresAt === 'string' && typeof record.offlineUntil === 'string' &&
      TIMESTAMP.test(record.expiresAt) && TIMESTAMP.test(record.offlineUntil) &&
      Date.parse(record.offlineUntil) < Date.parse(record.expiresAt)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_TIMESTAMP, `${path}.offlineUntil`, 'must not precede expiresAt');
  }
};

const vInstallation: Validator = (value, path, issues) => {
  const record = fields(value, path, issues,
    ['installationId', 'planId', 'activeGraphRevision', 'installedAt', 'updatedAt', 'state', 'packs'],
    ['lastGoodGraphRevision']);
  if (!record) return;
  vOpaqueId(record.installationId, `${path}.installationId`, issues);
  vOpaqueId(record.planId, `${path}.planId`, issues);
  vDigest(record.activeGraphRevision, `${path}.activeGraphRevision`, issues);
  optional(record, 'lastGoodGraphRevision', path, issues, vDigest);
  vTimestamp(record.installedAt, `${path}.installedAt`, issues);
  vTimestamp(record.updatedAt, `${path}.updatedAt`, issues);
  enumString(['staged', 'active', 'rolled-back', 'pruned'] as const)(record.state, `${path}.state`, issues);
  array(record.packs, `${path}.packs`, issues, vPackRef, 2048);
  if (typeof record.installedAt === 'string' && typeof record.updatedAt === 'string' &&
      TIMESTAMP.test(record.installedAt) && TIMESTAMP.test(record.updatedAt) &&
      Date.parse(record.updatedAt) < Date.parse(record.installedAt)) {
    issue(issues, AVATAR_ERROR_CODES.INVALID_TIMESTAMP, `${path}.updatedAt`, 'must not precede installedAt');
  }
  if (Array.isArray(record.packs)) {
    const ids = new Set<string>();
    for (const ref of record.packs) {
      if (!isRecord(ref) || typeof ref.packageId !== 'string') continue;
      if (ids.has(ref.packageId)) issue(issues, AVATAR_ERROR_CODES.DUPLICATE_ID, `${path}.packs`, `duplicate package ${ref.packageId}`);
      ids.add(ref.packageId);
    }
  }
};

interface InternalResult<T> {
  issues: Issue[];
  value?: T;
}

function run<T>(input: unknown, validator: Validator, legacyCheck = false): InternalResult<T> {
  const issues: Issue[] = [];
  try {
    if (legacyCheck && isRecord(input) &&
        (Object.hasOwn(input, 'parts') || Object.hasOwn(input, 'spine') || Object.hasOwn(input, 'boneDoll') ||
         Object.hasOwn(input, 'avatarUrl') || Object.hasOwn(input, 'avatar_url') || Object.hasOwn(input, 'snapshot'))) {
      issue(issues, AVATAR_ERROR_CODES.LEGACY_AVATAR, '$', 'legacy avatar records are not supported');
    }
    scanJson(input, '$', 0, new Set<object>(), issues, { nodes: 0 });
    if (issues.length === 0) validator(input, '$', issues);
  } catch {
    issue(issues, AVATAR_ERROR_CODES.INVALID_VALUE, '$', 'input could not be inspected safely');
  }
  return { issues, value: issues.length === 0 ? input as T : undefined };
}

function result<T>(internal: InternalResult<T>): ValidationResult<T> {
  return internal.issues.length === 0 && internal.value !== undefined
    ? { ok: true, value: internal.value }
    : { ok: false, errors: internal.issues.map((entry) => entry.message) };
}

const ERROR_PRIORITY: readonly AvatarContractErrorCode[] = [
  AVATAR_ERROR_CODES.LEGACY_AVATAR,
  AVATAR_ERROR_CODES.UNSUPPORTED_FORMAT,
  AVATAR_ERROR_CODES.UNSAFE_PATH,
  AVATAR_ERROR_CODES.DUPLICATE_ID,
  AVATAR_ERROR_CODES.INVALID_DIGEST,
  AVATAR_ERROR_CODES.INVALID_SIGNATURE,
  AVATAR_ERROR_CODES.INVALID_REFERENCE,
  AVATAR_ERROR_CODES.INVALID_VERSION,
  AVATAR_ERROR_CODES.GRAPH_MISMATCH,
  AVATAR_ERROR_CODES.CONFLICT,
  AVATAR_ERROR_CODES.INVALID_TIMESTAMP,
  AVATAR_ERROR_CODES.UNKNOWN_FIELD,
  AVATAR_ERROR_CODES.INVALID_SCHEMA,
  AVATAR_ERROR_CODES.INVALID_VALUE,
];

function assertInternal<T>(internal: InternalResult<T>, name: string): asserts internal is InternalResult<T> & { value: T } {
  if (internal.issues.length === 0 && internal.value !== undefined) return;
  const errors = internal.issues.map((entry) => entry.message);
  const code = ERROR_PRIORITY.find((candidate) => internal.issues.some((entry) => entry.code === candidate))
    ?? AVATAR_ERROR_CODES.INVALID_SCHEMA;
  throw new AvatarContractError(code, `Invalid ${name}: ${errors.join('; ')}`, { errors });
}

export function validatePackRef(input: unknown): ValidationResult<PackRef> {
  return result(run<PackRef>(input, vPackRef));
}
export function isPackRef(input: unknown): input is PackRef {
  return validatePackRef(input).ok;
}
export function assertPackRef(input: unknown): asserts input is PackRef {
  assertInternal(run<PackRef>(input, vPackRef), 'PackRef');
}

export function validateAssetRef(input: unknown): ValidationResult<AssetRef> {
  return result(run<AssetRef>(input, vAssetRef));
}
export function isAssetRef(input: unknown): input is AssetRef {
  return validateAssetRef(input).ok;
}
export function assertAssetRef(input: unknown): asserts input is AssetRef {
  assertInternal(run<AssetRef>(input, vAssetRef), 'AssetRef');
}

export function validatePackManifest(input: unknown): ValidationResult<PackManifest> {
  return result(run<PackManifest>(input, vManifest));
}
export function isPackManifest(input: unknown): input is PackManifest {
  return validatePackManifest(input).ok;
}
export function assertPackManifest(input: unknown): asserts input is PackManifest {
  assertInternal(run<PackManifest>(input, vManifest), 'PackManifest');
}

export function validateAvatarSelection(input: unknown): ValidationResult<AvatarSelection> {
  return result(run<AvatarSelection>(input, vSelection, true));
}
export function isAvatarSelection(input: unknown): input is AvatarSelection {
  return validateAvatarSelection(input).ok;
}
export function assertAvatarSelection(input: unknown): asserts input is AvatarSelection {
  assertInternal(run<AvatarSelection>(input, vSelection, true), 'AvatarSelection');
}

export function validateAvatarGraph(input: unknown): ValidationResult<AvatarGraph> {
  return result(run<AvatarGraph>(input, vGraph));
}
export function isAvatarGraph(input: unknown): input is AvatarGraph {
  return validateAvatarGraph(input).ok;
}
export function assertAvatarGraph(input: unknown): asserts input is AvatarGraph {
  assertInternal(run<AvatarGraph>(input, vGraph), 'AvatarGraph');
}

export function validateInstallPlan(input: unknown): ValidationResult<InstallPlan> {
  return result(run<InstallPlan>(input, vPlan));
}
export function isInstallPlan(input: unknown): input is InstallPlan {
  return validateInstallPlan(input).ok;
}
export function assertInstallPlan(input: unknown): asserts input is InstallPlan {
  assertInternal(run<InstallPlan>(input, vPlan), 'InstallPlan');
}

export function validateDownloadGrant(input: unknown): ValidationResult<DownloadGrant> {
  return result(run<DownloadGrant>(input, vGrant));
}
export function isDownloadGrant(input: unknown): input is DownloadGrant {
  return validateDownloadGrant(input).ok;
}
export function assertDownloadGrant(input: unknown): asserts input is DownloadGrant {
  assertInternal(run<DownloadGrant>(input, vGrant), 'DownloadGrant');
}

export function validateInstallationRecord(input: unknown): ValidationResult<InstallationRecord> {
  return result(run<InstallationRecord>(input, vInstallation));
}
export function isInstallationRecord(input: unknown): input is InstallationRecord {
  return validateInstallationRecord(input).ok;
}
export function assertInstallationRecord(input: unknown): asserts input is InstallationRecord {
  assertInternal(run<InstallationRecord>(input, vInstallation), 'InstallationRecord');
}

/** Supporting clip metadata validator used by action-family pack builders. */
export function validateClipIndexEntry(input: unknown): ValidationResult<ClipIndexEntry> {
  return result(run<ClipIndexEntry>(input, (value, path, issues) => {
    const record = fields(value, path, issues,
      ['familyId', 'phase', 'direction', 'clip'], ['events', 'held', 'bodySort']);
    if (!record) return;
    vAssetId(record.familyId, `${path}.familyId`, issues);
    enumString(['Start', 'Loop', 'End'] as const)(record.phase, `${path}.phase`, issues);
    enumString(['F', 'B', 'L', 'R'] as const)(record.direction, `${path}.direction`, issues);
    const clip = fields(record.clip, `${path}.clip`, issues, ['digest', 'name', 'duration', 'fps', 'loop']);
    if (clip) {
      vDigest(clip.digest, `${path}.clip.digest`, issues);
      string(clip.name, `${path}.clip.name`, issues, { max: 128 });
      number(clip.duration, `${path}.clip.duration`, issues, 0, 3600);
      number(clip.fps, `${path}.clip.fps`, issues, 1, 240);
      boolean(clip.loop, `${path}.clip.loop`, issues);
    }
    optional(record, 'events', path, issues, (entry, entryPath, entryIssues) =>
      array(entry, entryPath, entryIssues, (event, eventPath, eventIssues) => {
        const eventRecord = fields(event, eventPath, eventIssues, ['at', 'name'], ['data']);
        if (!eventRecord) return;
        number(eventRecord.at, `${eventPath}.at`, eventIssues, 0, 3600);
        string(eventRecord.name, `${eventPath}.name`, eventIssues, { max: 128 });
        optional(eventRecord, 'data', eventPath, eventIssues, (data, dataPath, dataIssues) => {
          if (!isRecord(data)) {
            issue(dataIssues, AVATAR_ERROR_CODES.INVALID_SCHEMA, dataPath, 'must be an object');
            return;
          }
          const dataRecord = data;
          for (const [key, entry] of Object.entries(dataRecord)) {
            string(key, `${dataPath}.${key}`, dataIssues, { max: 128 });
            vJsonValue(entry, `${dataPath}.${key}`, dataIssues);
          }
        });
      }));
    optional(record, 'held', path, issues, (entry, entryPath, entryIssues) =>
      array(entry, entryPath, entryIssues, (held, heldPath, heldIssues) => {
        const heldRecord = fields(held, heldPath, heldIssues, [], ['socket', 'item', 'visibility']);
        if (!heldRecord) return;
        optional(heldRecord, 'socket', heldPath, heldIssues, (socket, socketPath, socketIssues) =>
          string(socket, socketPath, socketIssues, { max: 128, pattern: COMPATIBILITY_ID }));
        optional(heldRecord, 'item', heldPath, heldIssues, vAssetRef);
        optional(heldRecord, 'visibility', heldPath, heldIssues, (visibility, visibilityPath, visibilityIssues) =>
          array(visibility, visibilityPath, visibilityIssues, (windowValue, windowPath, windowIssues) => {
            const windowRecord = fields(windowValue, windowPath, windowIssues, ['from', 'to', 'visible']);
            if (!windowRecord) return;
            number(windowRecord.from, `${windowPath}.from`, windowIssues, 0, 3600);
            number(windowRecord.to, `${windowPath}.to`, windowIssues, 0, 3600);
            boolean(windowRecord.visible, `${windowPath}.visible`, windowIssues);
            if (typeof windowRecord.from === 'number' && typeof windowRecord.to === 'number' && windowRecord.to < windowRecord.from) {
              issue(windowIssues, AVATAR_ERROR_CODES.INVALID_VALUE, `${windowPath}.to`, 'must not precede from');
            }
          }));
      }));
    optional(record, 'bodySort', path, issues, (entry, entryPath, entryIssues) =>
      array(entry, entryPath, entryIssues, (rule, rulePath, ruleIssues) => {
        const ruleRecord = fields(rule, rulePath, ruleIssues, ['layer'], ['before', 'after']);
        if (!ruleRecord) return;
        string(ruleRecord.layer, `${rulePath}.layer`, ruleIssues, { max: 128, pattern: COMPATIBILITY_ID });
        for (const key of ['before', 'after']) {
          optional(ruleRecord, key, rulePath, ruleIssues, (layers, layersPath, layersIssues) =>
            array(layers, layersPath, layersIssues, (layer, layerPath, layerIssues) =>
              string(layer, layerPath, layerIssues, { max: 128, pattern: COMPATIBILITY_ID })));
        }
      }));
  }));
}

export function isClipIndexEntry(input: unknown): input is ClipIndexEntry {
  return validateClipIndexEntry(input).ok;
}

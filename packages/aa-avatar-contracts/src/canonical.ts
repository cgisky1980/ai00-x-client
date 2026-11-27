import { AVATAR_ERROR_CODES, AvatarContractError } from './errors';
import type { AssetRef, PackManifest, PackRef } from './types';

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_CANONICAL_DEPTH = 128;

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
  0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function canonicalFailure(message: string): AvatarContractError {
  return new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, message);
}

function checkCanonicalKey(key: string): void {
  if (DANGEROUS_KEYS.has(key)) {
    throw canonicalFailure(`Dangerous object key is not allowed: ${key}`);
  }
}

function canonicalize(value: unknown, path: string, depth: number, ancestors: Set<object>): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw canonicalFailure(`JSON nesting exceeds ${MAX_CANONICAL_DEPTH} at ${path}`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw canonicalFailure(`Non-finite number at ${path}`);
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw canonicalFailure(`Unsupported JSON value at ${path}`);
  }
  if (ancestors.has(value)) throw canonicalFailure(`Circular JSON value at ${path}`);

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const keys = Object.keys(value);
      const ownNames = Object.getOwnPropertyNames(value);
      if (keys.length !== value.length || ownNames.length !== value.length + 1 || Object.getOwnPropertySymbols(value).length > 0) {
        throw canonicalFailure(`Sparse arrays and extra array keys are not allowed at ${path}`);
      }
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
          throw canonicalFailure(`Sparse array at ${path}[${index}]`);
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
          throw canonicalFailure(`Array accessors and hidden values are not allowed at ${path}`);
        }
        items.push(canonicalize(descriptor.value, `${path}[${index}]`, depth + 1, ancestors));
      }
      return `[${items.join(',')}]`;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw canonicalFailure(`Only plain JSON objects are allowed at ${path}`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw canonicalFailure(`Symbol keys are not allowed at ${path}`);
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const properties: string[] = [];
    for (const key of keys) {
      checkCanonicalKey(key);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
        throw canonicalFailure(`Object accessors and hidden values are not allowed at ${path}`);
      }
      properties.push(
        `${JSON.stringify(key)}:${canonicalize(descriptor.value, `${path}.${key}`, depth + 1, ancestors)}`,
      );
    }
    const hiddenKeys = Object.getOwnPropertyNames(value).filter((key) => !Object.prototype.propertyIsEnumerable.call(value, key));
    for (const key of hiddenKeys) {
      checkCanonicalKey(key);
      throw canonicalFailure(`Hidden object properties are not allowed at ${path}`);
    }
    return `{${properties.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Deterministic RFC 8259 JSON with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, '$', 0, new Set<object>());
}

/** Canonical package ordering shared by resolver, installer and profile persistence. */
export function canonicalAvatarPackRefs(packages: readonly PackRef[]): PackRef[] {
  return packages.map((ref) => ({ ...ref })).sort((left, right) => {
    const a = `${left.packageId}\u0000${left.version}\u0000${left.revision}`;
    const b = `${right.packageId}\u0000${right.version}\u0000${right.revision}`;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** Profile graph identity is exactly SHA-256 of the canonical packages array. */
export function avatarGraphRevision(packages: readonly PackRef[]): string {
  return `sha256:${sha256Hex(canonicalJson(canonicalAvatarPackRefs(packages)))}`;
}

/** Portable synchronous SHA-256; returns lowercase hex without a prefix. */
export function sha256Hex(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const bitLength = bytes.length * 8;
  const paddedLength = Math.floor((bytes.length + 9 + 63) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const highLength = Math.floor(bitLength / 0x1_0000_0000);
  const lowLength = bitLength >>> 0;
  const lengthOffset = paddedLength - 8;
  padded[lengthOffset] = (highLength >>> 24) & 0xff;
  padded[lengthOffset + 1] = (highLength >>> 16) & 0xff;
  padded[lengthOffset + 2] = (highLength >>> 8) & 0xff;
  padded[lengthOffset + 3] = highLength & 0xff;
  padded[lengthOffset + 4] = (lowLength >>> 24) & 0xff;
  padded[lengthOffset + 5] = (lowLength >>> 16) & 0xff;
  padded[lengthOffset + 6] = (lowLength >>> 8) & 0xff;
  padded[lengthOffset + 7] = lowLength & 0xff;

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const position = offset + index * 4;
      words[index] =
        ((padded[position] << 24) |
          (padded[position + 1] << 16) |
          (padded[position + 2] << 8) |
          padded[position + 3]) >>> 0;
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(words[index - 15], 7) ^ rotr(words[index - 15], 18) ^ (words[index - 15] >>> 3);
      const s1 = rotr(words[index - 2], 17) ^ rotr(words[index - 2], 19) ^ (words[index - 2] >>> 10);
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choose + SHA256_K[index] + words[index]) >>> 0;
      const sum0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  return Array.from(hash, (word) => word.toString(16).padStart(8, '0')).join('');
}

/**
 * Canonical manifest content covered by its immutable revision. Both the
 * signature and the derived revision fields are excluded, including the
 * self-revisions embedded in asset references.
 */
export function manifestContentPayload(manifest: PackManifest): string {
  const { signature: _signature, package: pack, assets, ...content } = manifest;
  const { revision: _packageRevision, ...packageIdentity } = pack;
  return canonicalJson({
    ...content,
    package: packageIdentity,
    assets: assets.map((asset) => {
      const { revision: _assetRevision, ...assetIdentity } = asset;
      return assetIdentity;
    }),
  });
}

export function manifestRevision(manifest: PackManifest): string {
  return `sha256:${sha256Hex(manifestContentPayload(manifest))}`;
}

/** Stable identity for one immutable package revision. */
export function stablePackKey(ref: PackRef): string {
  return `${ref.packageId}@${ref.version}#${ref.revision}`;
}

/** Stable asset identity; encoding variants deliberately do not affect it. */
export function stableAssetKey(ref: AssetRef): string {
  return `${stablePackKey(ref)}:${ref.assetId}:${ref.pixelDigest}`;
}

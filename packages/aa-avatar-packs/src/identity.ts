import { canonicalJson, sha256Hex } from 'aa-avatar-contracts';
import type { AssetRef, ImageVariant, PackRef, PackType } from 'aa-avatar-contracts';

export const VERSION = '1.0.0';
export const PUBLISHER_ID = 'team-lsw';

export function digest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}

export function bytesDigest(value: Uint8Array): string {
  return `sha256:${sha256Hex(value)}`;
}

export function token(value: string): string {
  const normalized = value.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return normalized || 'item';
}

export function packageId(type: PackType, name: string): string {
  return `aa:${PUBLISHER_ID}/${type}/${token(name)}-${sha256Hex(name).slice(0, 12)}`;
}

/** Case-folded filesystem directory, derived from the same stable identity as the package. */
export function packDirectory(type: PackType, name: string): string {
  return packageId(type, name).split('/')[2];
}


export function assetId(...parts: string[]): string {
  const readable = token(parts.filter(Boolean).join('-')).slice(0, 100);
  return `${readable}-${sha256Hex(canonicalJson(parts)).slice(0, 12)}`;
}

export function packageRef(type: PackType, name: string, revision: string): PackRef {
  return { packageId: packageId(type, name), version: VERSION, revision };
}

export function assetRef(ref: PackRef, id: string, pixelDigest: string, variants: ImageVariant[]): AssetRef {
  return { ...ref, assetId: id, pixelDigest, variants };
}

export function blobPath(kind: 'textures' | 'shared-clips' | 'metadata', encodedDigest: string, extension: string): string {
  const hash = encodedDigest.slice('sha256:'.length);
  return `${kind}/${hash}.${extension}`;
}

/** RFC 8785-style canonical JSON plus a trailing LF; no platform newline conversion. */
export function jsonBytes(value: unknown): Buffer {
  return Buffer.from(`${canonicalJson(value)}\n`, 'utf8');
}

import {
  assertPackManifest,
  assertPackRef,
  canonicalJson,
  isSemverRange,
  manifestRevision,
  stablePackKey,
  validatePackRef,
} from 'aa-avatar-contracts';
import type { PackManifest, PackRef } from 'aa-avatar-contracts';
import semver from 'semver';
import { AvatarResolverError, fail, isCancellation, isResolverError, RESOLVER_FAILURES, throwIfCancelled } from './errors';
import type { AvatarRepository, RegistryClientOptions, RegistryManifestResponse, RegistryMetadataPage, RegistryTransport, SignatureVerifier } from './types';

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGES = 256;
const MAX_PAGE_ITEMS = 10_000;

interface MetadataCache {
  generation: string;
  versions: Map<string, PackRef[]>;
  expiresAt: number;
}

interface VerifiedCacheEntry {
  manifest: PackManifest;
  generation: string;
}

function isDataRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return Object.getOwnPropertyNames(value).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value');
  });
}

function exactFields(record: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, `Registry response is missing ${key}`);
    }
  }
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail('UNKNOWN_FIELD', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, `Registry response has unknown field ${key}`);
    }
  }
}

function nonemptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, `${name} must be a nonempty string`);
  }
  return value;
}

function parseMetadataPage(input: unknown): RegistryMetadataPage {
  if (!isDataRecord(input)) {
    fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, 'Registry page must be a plain data object');
  }
  exactFields(input, ['schemaVersion', 'generation', 'items'], ['nextCursor']);
  if (input.schemaVersion !== 1 || !Array.isArray(input.items) || input.items.length > MAX_PAGE_ITEMS) {
    fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, 'Registry page has an invalid schema or item count');
  }
  const generation = nonemptyString(input.generation, 'generation');
  const items = input.items.map((entry: unknown) => {
    if (!isDataRecord(entry)) {
      fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, 'Registry metadata must be a plain data object');
    }
    exactFields(entry, ['ref']);
    const result = validatePackRef(entry.ref);
    if (!result.ok) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, 'Registry metadata contains an invalid exact ref', { errors: result.errors });
    }
    return { ref: result.value };
  });
  let nextCursor: string | undefined;
  if (Object.hasOwn(input, 'nextCursor')) {
    nextCursor = nonemptyString(input.nextCursor, 'nextCursor');
  }
  return { schemaVersion: 1, generation, items, nextCursor };
}

function parseManifestResponse(input: unknown): RegistryManifestResponse {
  if (!isDataRecord(input)) {
    fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, 'Manifest response must be a plain data object');
  }
  exactFields(input, ['generation', 'manifest']);
  return { generation: nonemptyString(input.generation, 'generation'), manifest: input.manifest };
}

/** Canonical bytes covered by a manifest signature (the signature field itself is excluded). */
export function unsignedManifestPayload(manifest: PackManifest): string {
  const unsigned: Record<string, unknown> = {};
  for (const key of Object.keys(manifest)) {
    if (key !== 'signature') unsigned[key] = manifest[key as keyof PackManifest];
  }
  return canonicalJson(unsigned);
}

function sameRef(left: PackRef, right: PackRef): boolean {
  return left.packageId === right.packageId && left.version === right.version && left.revision === right.revision;
}

async function awaitWithCancellation<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfCancelled(signal);
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new AvatarResolverError(
      'INVALID_VALUE', RESOLVER_FAILURES.CANCELLED, 'Avatar resolution was cancelled',
    ));
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function registryCall<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    const result = await awaitWithCancellation(operation(), signal);
    throwIfCancelled(signal);
    return result;
  } catch (error) {
    if (isResolverError(error)) throw error;
    if (isCancellation(error) || (signal?.aborted)) {
      throw new AvatarResolverError('INVALID_VALUE', RESOLVER_FAILURES.CANCELLED, 'Avatar resolution was cancelled');
    }
    throw new AvatarResolverError('INVALID_VALUE', RESOLVER_FAILURES.REGISTRY_UNAVAILABLE, 'Registry transport failed', { cause: error });
  }
}

/** Browser-safe pagination, generation checks, exact-ref lookup, and verified-manifest caching. */
export class RegistryClient implements AvatarRepository {
  private readonly transport: RegistryTransport;
  private readonly verifier: SignatureVerifier;
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly pageSize: number;
  private metadata?: MetadataCache;
  private loadingMetadata?: Promise<MetadataCache>;
  private generation?: string;
  private epoch = 0;
  private readonly manifests = new Map<string, VerifiedCacheEntry>();

  constructor(options: RegistryClientOptions) {
    if (!options.transport || !options.verifier) {
      throw new TypeError('RegistryClient requires a transport and signature verifier');
    }
    this.transport = options.transport;
    this.verifier = options.verifier;
    this.now = options.now ?? Date.now;
    this.ttl = options.metadataCacheTtlMs ?? 60_000;
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > MAX_PAGE_ITEMS || this.ttl < 0) {
      throw new TypeError('Invalid registry cache options');
    }
  }

  async listVersions(packageId: string, signal?: AbortSignal): Promise<PackRef[]> {
    assertPackRef({ packageId, version: '0.0.0', revision: `sha256:${'0'.repeat(64)}` });
    const cached = this.metadata;
    if (cached && cached.expiresAt > this.now()) return [...cached.versions.get(packageId) ?? []];
    const cache = await this.getMetadata(signal);
    return [...cache.versions.get(packageId) ?? []];
  }

  async resolveVersion(packageId: string, range = '*', signal?: AbortSignal): Promise<PackRef> {
    if (!isSemverRange(range)) {
      fail('INVALID_VERSION', RESOLVER_FAILURES.INVALID_VERSION, `Invalid semver range for ${packageId}: ${range}`);
    }
    const versions = await this.listVersions(packageId, signal);
    const matches = versions.filter((ref) => semver.satisfies(ref.version, range));
    matches.sort((left, right) => semver.rcompare(left.version, right.version) || (left.revision < right.revision ? -1 : left.revision > right.revision ? 1 : 0));
    const selected = matches[0];
    if (!selected) {
      fail('NOT_FOUND', RESOLVER_FAILURES.MISSING_PACKAGE, `No version of ${packageId} satisfies ${range}`, { packageId, range });
    }
    return { ...selected };
  }

  async loadVerifiedManifest(ref: PackRef, signal?: AbortSignal): Promise<PackManifest> {
    return this.loadManifest(ref, signal);
  }

  async loadClipBytes(request: { ref: PackRef; blobPath: string; digest: string; signal?: AbortSignal }): Promise<Uint8Array> {
    if (!this.transport.getClipBytes) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.INVALID_CLIP_BLOB, 'Registry transport cannot load clip metadata');
    }
    const response = await registryCall(() => this.transport.getClipBytes?.(request) ?? Promise.reject(new Error('Missing clip transport')), request.signal);
    if (!(response instanceof Uint8Array)) {
      fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, 'Clip transport must return encoded bytes');
    }
    return new Uint8Array(response);
  }

  clear(): void {
    this.epoch += 1;
    this.metadata = undefined;
    this.loadingMetadata = undefined;
    this.generation = undefined;
    this.manifests.clear();
  }

  private async getMetadata(signal?: AbortSignal): Promise<MetadataCache> {
    if (this.loadingMetadata) return this.loadingMetadata;
    const epoch = this.epoch;
    const loading = this.fetchMetadata(epoch, signal);
    this.loadingMetadata = loading;
    try {
      return await loading;
    } finally {
      if (this.loadingMetadata === loading) this.loadingMetadata = undefined;
    }
  }

  private observeGeneration(generation: string, epoch: number): void {
    if (epoch !== this.epoch) {
      fail('CONFLICT', RESOLVER_FAILURES.STALE_REGISTRY_RESPONSE, 'Discarded a stale registry response', {
        expected: this.generation,
        received: generation,
      });
    }
    // A fresh complete listing may advance the snapshot. Mixed pages are rejected by fetchMetadata.
    this.generation = generation;
  }

  private async fetchMetadata(epoch: number, signal?: AbortSignal): Promise<MetadataCache> {
    const versions = new Map<string, Map<string, PackRef>>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let generation: string | undefined;
    let pageCount = 0;
    while (true) {
      throwIfCancelled(signal);
      const page = parseMetadataPage(await registryCall(() => this.transport.listMetadata({ cursor, limit: this.pageSize, signal }), signal));
      pageCount += 1;
      if (pageCount > MAX_PAGES) {
        fail('INVALID_VALUE', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, `Registry pagination exceeds ${MAX_PAGES} pages`);
      }
      if (generation !== undefined && generation !== page.generation) {
        fail('CONFLICT', RESOLVER_FAILURES.STALE_REGISTRY_RESPONSE, 'Registry pages belong to different generations');
      }
      generation = page.generation;
      this.observeGeneration(page.generation, epoch);
      for (const { ref } of page.items) {
        const byVersion = versions.get(ref.packageId) ?? new Map<string, PackRef>();
        const existing = byVersion.get(ref.version);
        if (existing && !sameRef(existing, ref)) {
          fail('CONFLICT', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH, `Registry lists conflicting revisions for ${ref.packageId}@${ref.version}`);
        }
        byVersion.set(ref.version, { ...ref });
        versions.set(ref.packageId, byVersion);
      }
      if (page.nextCursor === undefined) break;
      if (cursors.has(page.nextCursor)) {
        fail('CONFLICT', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, 'Registry pagination cursor repeated');
      }
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    const normalized = new Map<string, PackRef[]>();
    for (const [packageId, byVersion] of versions) normalized.set(packageId, [...byVersion.values()]);
    if (generation === undefined) {
      fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_REGISTRY_RESPONSE, 'Registry returned no metadata generation');
    }
    const cache: MetadataCache = { generation, versions: normalized, expiresAt: this.now() + this.ttl };
    if (epoch !== this.epoch) {
      fail('CONFLICT', RESOLVER_FAILURES.STALE_REGISTRY_RESPONSE, 'Discarded registry metadata after cache invalidation');
    }
    this.metadata = cache;
    return cache;
  }

  private async loadManifest(ref: PackRef, signal?: AbortSignal): Promise<PackManifest> {
    assertPackRef(ref);
    throwIfCancelled(signal);
    const key = stablePackKey(ref);
    const cached = this.manifests.get(key);
    if (cached) return structuredClone(cached.manifest);
    const expectedGeneration = this.generation;
    const response = parseManifestResponse(await registryCall(() => this.transport.getManifest({ ref: { ...ref }, signal }), signal));
    if (expectedGeneration !== undefined && response.generation !== expectedGeneration) {
      fail('CONFLICT', RESOLVER_FAILURES.STALE_REGISTRY_RESPONSE, 'Manifest belongs to a stale registry generation', {
        expected: expectedGeneration,
        received: response.generation,
        stage: 'response',
      });
    }
    assertPackManifest(response.manifest);
    if (!sameRef(ref, response.manifest.package)) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH, 'Registry returned a manifest for a different immutable ref', {
        requested: ref,
        received: response.manifest.package,
      });
    }
    if (manifestRevision(response.manifest) !== ref.revision) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH, 'Manifest content does not match its immutable revision', {
        requested: ref,
        received: response.manifest.package,
      });
    }
    if (expectedGeneration !== undefined && response.generation !== this.generation) {
      fail('CONFLICT', RESOLVER_FAILURES.STALE_REGISTRY_RESPONSE, 'Registry generation changed before verifying a manifest', {
        expected: expectedGeneration,
        received: response.generation,
        stage: 'before-verification',
      });
    }
    let verified = false;
    try {
      verified = await awaitWithCancellation(Promise.resolve(this.verifier.verify({
        manifest: structuredClone(response.manifest),
        payload: unsignedManifestPayload(response.manifest),
        signal,
      })), signal);
    } catch (error) {
      if (isResolverError(error)) throw error;
      if (isCancellation(error) || signal?.aborted) {
        throw new AvatarResolverError('INVALID_VALUE', RESOLVER_FAILURES.CANCELLED, 'Avatar resolution was cancelled');
      }
      throw new AvatarResolverError('INVALID_SIGNATURE', RESOLVER_FAILURES.SIGNATURE_VERIFICATION_FAILED, 'Manifest signature verifier failed', { cause: error });
    }
    if (!verified) {
      fail('INVALID_SIGNATURE', RESOLVER_FAILURES.SIGNATURE_REJECTED, `Manifest signature was rejected for ${key}`);
    }
    if (expectedGeneration !== undefined && response.generation !== this.generation) {
      fail('CONFLICT', RESOLVER_FAILURES.STALE_REGISTRY_RESPONSE, 'Registry generation changed while verifying a manifest', { stage: 'after-verification' });
    }
    const manifest = structuredClone(response.manifest);
    this.manifests.set(key, { manifest: structuredClone(manifest), generation: response.generation });
    return manifest;
  }
}

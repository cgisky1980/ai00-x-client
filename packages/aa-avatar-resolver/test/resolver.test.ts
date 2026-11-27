import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AVATAR_ERROR_CODES,
  canonicalJson,
  manifestRevision,
  sha256Hex,
  stablePackKey,
  validateInstallPlan,
} from 'aa-avatar-contracts';
import type {
  AssetRef,
  ClipDirection,
  ClipIndexEntry,
  ClipPhase,
  Compatibility,
  DependencyRef,
  InstallPlan,
  PackLink,
  PackManifest,
  PackRef,
  PackType,
} from 'aa-avatar-contracts';
import {
  AvatarResolverError,
  AvatarSolver,
  RegistryClient,
  RESOLVER_FAILURES,
  unsignedManifestPayload,
} from '../src/index';
import type { AvatarRepository, RegistryTransport } from '../src/index';

const NOW = Date.parse('2026-11-26T00:00:00.000Z');
const SIGNATURE = { algorithm: 'ed25519' as const, keyId: 'test-key', value: `${'A'.repeat(86)}==` };

interface ManifestOptions {
  name: string;
  type?: PackType;
  version?: string;
  dependencies?: DependencyRef[];
  links?: PackLink[];
  compatibility?: Compatibility;
  assets?: AssetRef[];
  externalBlobs?: Record<string, string>;
}

function ref(name: string, type: PackType = 'outfit', version = '1.0.0'): PackRef {
  return {
    packageId: `aa:test/${type}/${name}`,
    version,
    revision: `sha256:${sha256Hex(`${type}/${name}@${version}`)}`,
  };
}

function asset(packageRef: PackRef, name = 'body'): AssetRef {
  return {
    ...packageRef,
    assetId: name,
    pixelDigest: `sha256:${sha256Hex(`pixel/${name}`)}`,
    variants: [
      { mediaType: 'image/webp', digest: `sha256:${sha256Hex(`webp/${name}`)}`, bytes: 128 },
      { mediaType: 'image/png', digest: `sha256:${sha256Hex(`png/${name}`)}`, bytes: 256 },
    ],
  };
}

function manifest(options: ManifestOptions): PackManifest {
  const type = options.type ?? 'outfit';
  const packageRef = ref(options.name, type, options.version);
  const value: PackManifest = {
    schemaVersion: 1,
    package: packageRef,
    type,
    publisher: { id: 'test', publicKey: `${'A'.repeat(43)}=` },
    compatibility: options.compatibility ?? {},
    dependencies: options.dependencies ?? [],
    assets: options.assets ?? [],
    externalBlobs: options.externalBlobs ?? {},
    ...(options.links ? { links: options.links } : {}),
    signature: SIGNATURE,
  };
  value.package = { ...packageRef, revision: manifestRevision(value) };
  value.assets = value.assets.map((entry) => ({ ...entry, ...value.package }));
  return value;
}

class MemoryRepository implements AvatarRepository {
  readonly manifests = new Map<string, PackManifest>();
  readonly clips = new Map<string, Uint8Array>();
  readonly metadata = new Map<string, Uint8Array>();

  add(value: PackManifest): PackRef {
    this.manifests.set(stablePackKey(value.package), structuredClone(value));
    return value.package;
  }

  addAll(values: PackManifest[]): void {
    for (const value of values) this.add(value);
  }

  async listVersions(packageId: string): Promise<PackRef[]> {
    return [...this.manifests.values()].map((value) => value.package)
      .filter((value) => value.packageId === packageId)
      .sort((left, right) => left.version.localeCompare(right.version, undefined, { numeric: true }));
  }

  async loadVerifiedManifest(packageRef: PackRef): Promise<PackManifest> {
    const value = this.manifests.get(stablePackKey(packageRef));
    if (!value) throw new Error(`Missing fixture ${stablePackKey(packageRef)}`);
    return structuredClone(value);
  }

  async loadClipBytes(request: { blobPath: string }): Promise<Uint8Array> {
    const bytes = this.clips.get(request.blobPath);
    if (!bytes) throw new Error(`Missing clip fixture ${request.blobPath}`);
    return bytes;
  }

  async loadMetadataBytes(request: { blobPath: string }): Promise<Uint8Array> {
    const bytes = this.metadata.get(request.blobPath);
    if (!bytes) throw new Error(`Missing metadata fixture ${request.blobPath}`);
    return bytes;
  }
}

function solver(repository: MemoryRepository): AvatarSolver {
  return new AvatarSolver(repository);
}

async function expectFailure(
  operation: Promise<unknown>,
  code: keyof typeof AVATAR_ERROR_CODES,
  reason: (typeof RESOLVER_FAILURES)[keyof typeof RESOLVER_FAILURES],
): Promise<AvatarResolverError> {
  let captured: AvatarResolverError | undefined;
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof AvatarResolverError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.reason, reason, JSON.stringify(error.details));
    captured = error;
    return true;
  });
  assert.ok(captured);
  return captured;
}

function clipFixture(direction: ClipDirection, name = direction): { path: string; digest: string; bytes: Uint8Array } {
  const sourceView = direction === 'L' || direction === 'R' ? 'S' : direction;
  const document = {
    schemaVersion: 1, name, available: true, sourceView, duration: 1, fps: 24, loop: true,
    animation: { v: sourceView, d: 1, f: [{}] }, events: [], heldTracks: {}, bodySort: {},
  };
  const bytes = new TextEncoder().encode(JSON.stringify(document));
  const hash = sha256Hex(bytes);
  return { path: `shared-clips/${hash}.clip.json`, digest: `sha256:${hash}`, bytes };
}

function bindClipMetadata(manifest: PackManifest, entries: ClipIndexEntry[]): { path: string; bytes: Uint8Array } {
  const bytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, entries }));
  const hash = sha256Hex(bytes);
  const path = `metadata/${hash}.json`;
  manifest.externalBlobs[path] = `sha256:${hash}`;
  manifest.package = { ...manifest.package, revision: manifestRevision(manifest) };
  manifest.assets = manifest.assets.map((asset) => ({ ...asset, ...manifest.package }));
  return { path, bytes };
}

function clipEntry(clip: ReturnType<typeof clipFixture>, direction: ClipDirection, phase: ClipPhase = 'Loop'): ClipIndexEntry {
  return {
    familyId: 'family-test', phase, direction,
    clip: { digest: clip.digest, name: direction, duration: 1, fps: 24, loop: true },
  };
}

describe('registry client', () => {
  test('paginates and caches metadata, resolves ranges, and verifies before caching manifests', async () => {
    const root12 = manifest({ name: 'root', type: 'default-look', version: '1.2.0' });
    const root10 = manifest({ name: 'root', type: 'default-look', version: '1.0.0' });
    const child = manifest({ name: 'child' });
    const refs = [root12.package, child.package, root10.package];
    let pages = 0;
    let verifications = 0;
    const transport: RegistryTransport = {
      async listMetadata({ cursor, limit }) {
        pages += 1;
        const start = cursor === undefined ? 0 : Number(cursor);
        const end = Math.min(start + limit, refs.length);
        return {
          schemaVersion: 1,
          generation: 'registry-1',
          items: refs.slice(start, end).map((entry) => ({ ref: entry })),
          ...(end < refs.length ? { nextCursor: String(end) } : {}),
        };
      },
      async getManifest({ ref: requested }) {
        const value = [root12, root10, child].find((entry) => stablePackKey(entry.package) === stablePackKey(requested));
        assert.ok(value);
        return { generation: 'registry-1', manifest: structuredClone(value) };
      },
    };
    const client = new RegistryClient({
      transport,
      now: () => NOW,
      pageSize: 2,
      metadataCacheTtlMs: 60_000,
      verifier: {
        async verify({ manifest: value, payload }) {
          verifications += 1;
          assert.equal(payload, unsignedManifestPayload(value));
          assert.equal(payload, canonicalJson(Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'signature'))));
          assert.ok(!payload.includes('signature'));
          return true;
        },
      },
    });
    assert.deepEqual((await client.resolveVersion(root12.package.packageId, '^1.0.0')).version, '1.2.0');
    assert.deepEqual((await client.resolveVersion(child.package.packageId)).version, '1.0.0');
    assert.equal(pages, 2);
    const first = await client.loadVerifiedManifest(root12.package);
    first.publisher.name = 'mutated';
    const second = await client.loadVerifiedManifest(root12.package);
    assert.equal(second.publisher.name, undefined);
    assert.equal(verifications, 1);
  });

  test('rejects a manifest from a stale generation before signature verification', async () => {
    const root = manifest({ name: 'root', type: 'default-look' });
    let listing = 0;
    let clock = NOW;
    let releaseManifest: ((value: { generation: string; manifest: PackManifest }) => void) | undefined;
    let markManifestStarted: (() => void) | undefined;
    const manifestStarted = new Promise<void>((resolve) => { markManifestStarted = resolve; });
    let verifications = 0;
    const transport: RegistryTransport = {
      async listMetadata() {
        listing += 1;
        return { schemaVersion: 1, generation: listing === 1 ? 'old' : 'new', items: [{ ref: root.package }] };
      },
      getManifest() {
        markManifestStarted?.();
        return new Promise((resolve) => { releaseManifest = resolve; });
      },
    };
    const client = new RegistryClient({
      transport,
      now: () => clock,
      metadataCacheTtlMs: 0,
      verifier: { async verify() { verifications += 1; return true; } },
    });
    await client.listVersions(root.package.packageId);
    const pending = client.loadVerifiedManifest(root.package);
    await manifestStarted;
    clock += 1;
    await client.listVersions(root.package.packageId);
    releaseManifest?.({ generation: 'old', manifest: root });
    const stale = await expectFailure(pending, 'CONFLICT', RESOLVER_FAILURES.STALE_REGISTRY_RESPONSE);
    assert.notEqual(stale.details.stage, 'after-verification', JSON.stringify(stale.details));
    assert.equal(verifications, 0);
  });

  test('rejects a manifest that does not match the requested immutable ref', async () => {
    const requested = manifest({ name: 'requested', type: 'default-look' });
    const wrong = manifest({ name: 'wrong', type: 'default-look' });
    let verifications = 0;
    const client = new RegistryClient({
      transport: {
        async listMetadata() { return { schemaVersion: 1, generation: 'g', items: [{ ref: requested.package }] }; },
        async getManifest() { return { generation: 'g', manifest: wrong }; },
      },
      verifier: { async verify() { verifications += 1; return true; } },
    });
    await expectFailure(client.loadVerifiedManifest(requested.package), 'INVALID_REFERENCE', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH);
    assert.equal(verifications, 0);
  });

  test('rejects tampered signatures without caching the unverified manifest', async () => {
    const root = manifest({ name: 'root', type: 'default-look' });
    let calls = 0;
    const client = new RegistryClient({
      transport: {
        async listMetadata() { return { schemaVersion: 1, generation: 'g', items: [{ ref: root.package }] }; },
        async getManifest() { calls += 1; return { generation: 'g', manifest: { ...root, signature: { ...SIGNATURE, value: `${'Q'.repeat(86)}==` } } }; },
      },
      verifier: { async verify() { return false; } },
    });
    await expectFailure(client.loadVerifiedManifest(root.package), 'INVALID_SIGNATURE', RESOLVER_FAILURES.SIGNATURE_REJECTED);
    await expectFailure(client.loadVerifiedManifest(root.package), 'INVALID_SIGNATURE', RESOLVER_FAILURES.SIGNATURE_REJECTED);
    assert.equal(calls, 2);
  });

  test('honors cancellation before transport and while waiting', async () => {
    const root = manifest({ name: 'root', type: 'default-look' });
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const client = new RegistryClient({
      transport: {
        async listMetadata() { calls += 1; return { schemaVersion: 1, generation: 'g', items: [{ ref: root.package }] }; },
        async getManifest() { return { generation: 'g', manifest: root }; },
      },
      verifier: { async verify() { return true; } },
    });
    await expectFailure(client.listVersions(root.package.packageId, controller.signal), 'INVALID_VALUE', RESOLVER_FAILURES.CANCELLED);
    assert.equal(calls, 0);

    const waiting = new RegistryClient({
      transport: {
        async listMetadata() { return { schemaVersion: 1, generation: 'g', items: [{ ref: root.package }] }; },
        getManifest() { return new Promise(() => undefined); },
      },
      verifier: { async verify() { return true; } },
    });
    const active = new AbortController();
    const pending = waiting.loadVerifiedManifest(root.package, active.signal);
    active.abort();
    await expectFailure(pending, 'INVALID_VALUE', RESOLVER_FAILURES.CANCELLED);
  });
});

describe('deterministic solver', () => {
  test('happy path resolves latest, closes dependencies and linked parts, and keeps exact refs separate', async () => {
    const repository = new MemoryRepository();
    const root10 = manifest({ name: 'root', type: 'default-look', version: '1.0.0', compatibility: { rig: 'rig-a' }, assets: [asset(ref('root', 'default-look', '1.0.0'))] });
    const root12 = manifest({
      name: 'root', type: 'default-look', version: '1.2.0', compatibility: { rig: 'rig-a' },
      dependencies: [{ packageId: ref('outfit').packageId, range: '^2.0.0' }],
      links: [{ relation: 'linked-part', packageId: ref('hair').packageId, range: '1.x' }],
      assets: [asset(ref('root', 'default-look', '1.2.0'))],
    });
    const outfit = manifest({ name: 'outfit', version: '2.1.0', compatibility: { rig: 'rig-a' }, assets: [asset(ref('outfit', 'outfit', '2.1.0'))] });
    const hair = manifest({ name: 'hair', compatibility: { rig: 'rig-a' }, dependencies: [{ packageId: ref('ribbon').packageId, range: '*' }] });
    const ribbon = manifest({ name: 'ribbon', compatibility: { rig: 'rig-a' } });
    repository.addAll([root10, root12, outfit, hair, ribbon]);
    const instance = solver(repository);
    const latest = await instance.resolveLatest({ root: { packageId: root12.package.packageId, range: '^1.0.0' }, now: NOW });
    assert.equal(latest.resolution.packages.length, 4);
    assert.ok(latest.resolution.packages.some((entry) => entry.packageId === hair.package.packageId));
    assert.ok(latest.resolution.packages.some((entry) => entry.packageId === ribbon.package.packageId));
    assert.equal(validateInstallPlan(latest.plan).ok, true);
    const exact = await instance.resolveExact({ root: root10.package, now: NOW });
    assert.deepEqual(exact.resolution.root, root10.package);
    assert.deepEqual(exact.resolution.packages, [root10.package]);
    assert.equal(exact.plan.nodes[0].depth, 0);
    assert.equal(latest.plan.planId, (await instance.resolveLatest({ root: { packageId: root12.package.packageId, range: '^1.0.0' }, now: NOW })).plan.planId);
  });

  test('backtracks to an older compatible root version instead of reporting a greedy conflict', async () => {
    const repository = new MemoryRepository();
    const shared2 = manifest({ name: 'shared', version: '2.0.0' });
    const shared1 = manifest({ name: 'shared', version: '1.0.0' });
    const newer = manifest({ name: 'newer', dependencies: [{ packageId: shared2.package.packageId, range: '>=2.0.0' }] });
    const older = manifest({ name: 'older', dependencies: [{ packageId: shared1.package.packageId, range: '<2.0.0' }] });
    const other = manifest({ name: 'other', dependencies: [{ packageId: shared1.package.packageId, range: '<2.0.0' }] });
    const root2 = manifest({ name: 'root', type: 'default-look', version: '2.0.0', dependencies: [
      { packageId: newer.package.packageId, range: '*' },
      { packageId: other.package.packageId, range: '*' },
    ] });
    const root1 = manifest({ name: 'root', type: 'default-look', version: '1.0.0', dependencies: [
      { packageId: older.package.packageId, range: '*' },
      { packageId: other.package.packageId, range: '*' },
    ] });
    repository.addAll([root2, root1, shared1, shared2, newer, older, other]);
    await expectFailure(solver(repository).resolveExact({ root: root2.package, now: NOW }), 'CONFLICT', RESOLVER_FAILURES.VERSION_CONFLICT);
    const latest = await solver(repository).resolveLatest({ root: { packageId: root2.package.packageId, range: '*' }, now: NOW });
    assert.equal(latest.resolution.root.version, '1.0.0');
    assert.ok(latest.resolution.packages.some((entry) => entry.packageId === older.package.packageId));
    assert.ok(!latest.resolution.packages.some((entry) => entry.packageId === newer.package.packageId));
  });

  test('reports a missing required dependency but omits a missing optional dependency', async () => {
    const requiredRepository = new MemoryRepository();
    const requiredRoot = manifest({ name: 'root', type: 'default-look', dependencies: [{ packageId: ref('missing').packageId, range: '*' }] });
    requiredRepository.add(requiredRoot);
    await expectFailure(solver(requiredRepository).resolveExact({ root: requiredRoot.package, now: NOW }), 'NOT_FOUND', RESOLVER_FAILURES.MISSING_PACKAGE);

    const optionalRepository = new MemoryRepository();
    const optionalRoot = manifest({ name: 'root', type: 'default-look', dependencies: [{ packageId: ref('missing').packageId, range: '*', optional: true }] });
    optionalRepository.add(optionalRoot);
    const result = await solver(optionalRepository).resolveExact({ root: optionalRoot.package, now: NOW });
    assert.deepEqual(result.resolution.packages, [optionalRoot.package]);
  });

  test('reports conflicting dependency ranges', async () => {
    const repository = new MemoryRepository();
    const shared1 = manifest({ name: 'shared', version: '1.0.0' });
    const shared2 = manifest({ name: 'shared', version: '2.0.0' });
    const left = manifest({ name: 'left', dependencies: [{ packageId: shared1.package.packageId, range: '^1' }] });
    const right = manifest({ name: 'right', dependencies: [{ packageId: shared2.package.packageId, range: '^2' }] });
    const root = manifest({ name: 'root', type: 'default-look', dependencies: [
      { packageId: left.package.packageId, range: '*' },
      { packageId: right.package.packageId, range: '*' },
    ] });
    repository.addAll([shared1, shared2, left, right, root]);
    await expectFailure(solver(repository).resolveExact({ root: root.package, now: NOW }), 'CONFLICT', RESOLVER_FAILURES.VERSION_CONFLICT);
  });

  test('reports dependency cycles', async () => {
    const repository = new MemoryRepository();
    const first = manifest({ name: 'first', dependencies: [{ packageId: ref('second').packageId, range: '*' }] });
    const second = manifest({ name: 'second', dependencies: [{ packageId: first.package.packageId, range: '*' }] });
    const root = manifest({ name: 'root', type: 'default-look', dependencies: [{ packageId: first.package.packageId, range: '*' }] });
    repository.addAll([first, second, root]);
    const error = await expectFailure(solver(repository).resolveExact({ root: root.package, now: NOW }), 'CONFLICT', RESOLVER_FAILURES.GRAPH_CYCLE);
    assert.deepEqual(error.details.path, [first.package.packageId, second.package.packageId, first.package.packageId]);
  });

  test('enforces depth 64 and node 256 limits', async () => {
    const depthRepository = new MemoryRepository();
    const chain: PackManifest[] = [];
    for (let index = 0; index < 66; index += 1) {
      const name = `depth-${index}`;
      chain.push(manifest({
        name,
        type: index === 0 ? 'default-look' : 'outfit',
        dependencies: index < 65 ? [{ packageId: ref(`depth-${index + 1}`).packageId, range: '*' }] : [],
      }));
    }
    depthRepository.addAll(chain);
    await expectFailure(solver(depthRepository).resolveExact({ root: chain[0].package, now: NOW }), 'CONFLICT', RESOLVER_FAILURES.GRAPH_DEPTH_LIMIT);

    const nodeRepository = new MemoryRepository();
    const wide: PackManifest[] = [];
    for (let index = 0; index < 257; index += 1) {
      wide.push(manifest({ name: `node-${index}`, type: index === 0 ? 'default-look' : 'outfit' }));
    }
    const root = manifest({ name: 'wide-root', type: 'default-look', dependencies: wide.slice(1).map((entry) => ({ packageId: entry.package.packageId, range: '*' })) });
    nodeRepository.addAll([...wide.slice(1), root]);
    await expectFailure(solver(nodeRepository).resolveExact({ root: root.package, now: NOW }), 'CONFLICT', RESOLVER_FAILURES.GRAPH_NODE_LIMIT);
  });

  test('rejects incompatible rig and socket metadata', async () => {
    const repository = new MemoryRepository();
    const root = manifest({ name: 'root', type: 'default-look', compatibility: { rig: 'rig-a', socket: 'socket-body' }, dependencies: [{ packageId: ref('wrong').packageId, range: '*' }] });
    const wrong = manifest({ name: 'wrong', compatibility: { rig: 'rig-b', socket: 'socket-other' } });
    repository.addAll([root, wrong]);
    const error = await expectFailure(solver(repository).resolveExact({ root: root.package, now: NOW }), 'GRAPH_MISMATCH', RESOLVER_FAILURES.INCOMPATIBLE);
    assert.deepEqual(error.details.fields, ['rig', 'socket']);
  });

  test('prunes shared clip documents by public direction and phase while accepting internal S', async () => {
    const repository = new MemoryRepository();
    const clip = clipFixture('L');
    const path = clip.path;
    const root = manifest({ name: 'root', type: 'action-family', externalBlobs: { [path]: clip.digest } });
    const metadata = bindClipMetadata(root, [clipEntry(clip, 'L')]);
    repository.add(root);
    repository.clips.set(path, clip.bytes);
    repository.metadata.set(metadata.path, metadata.bytes);
    const result = await solver(repository).resolveExact({ root: root.package, directions: ['L'], phases: ['Loop'], now: NOW });
    assert.deepEqual(result.plan.required, [metadata.path, path].sort());
    assert.deepEqual(result.plan.deferred, []);
    const wrongDirection = await solver(repository).resolveExact({ root: root.package, directions: ['R'], phases: ['Loop'], now: NOW });
    assert.deepEqual(wrongDirection.plan.required, [metadata.path]);
    assert.deepEqual(wrongDirection.plan.deferred, [path]);
    const inactive = await solver(repository).resolveExact({ root: root.package, directions: ['L'], phases: ['Start'], now: NOW });
    assert.deepEqual(inactive.plan.required, [metadata.path]);
    assert.deepEqual(inactive.plan.deferred, [path]);
    await expectFailure(solver(repository).resolveExact({ root: root.package, directions: ['S' as ClipDirection], now: NOW }), 'UNSUPPORTED_FORMAT', RESOLVER_FAILURES.INVALID_DIRECTION);

    const invalidBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, sourceView: 'X' }));
    repository.clips.set(path, invalidBytes);
    await expectFailure(solver(repository).resolveExact({ root: root.package, now: NOW }), 'INVALID_DIGEST', RESOLVER_FAILURES.INVALID_CLIP_BLOB);
    const invalid = clipFixture('F');
    const invalidRoot = manifest({ name: 'invalid', type: 'action-family', externalBlobs: { [invalid.path]: invalid.digest } });
    const invalidMetadata = bindClipMetadata(invalidRoot, [clipEntry(invalid, 'F')]);
    invalidRoot.externalBlobs[invalid.path] = `sha256:${sha256Hex(invalidBytes)}`;
    invalidRoot.package = { ...invalidRoot.package, revision: manifestRevision(invalidRoot) };
    repository.add(invalidRoot);
    repository.clips.set(invalid.path, invalidBytes);
    repository.metadata.set(invalidMetadata.path, invalidMetadata.bytes);
    await expectFailure(solver(repository).resolveExact({ root: invalidRoot.package, now: NOW }), 'INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB);
  });

  test('verifies clip bytes and reports tampering', async () => {
    const repository = new MemoryRepository();
    const clip = clipFixture('F');
    const path = clip.path;
    const root = manifest({ name: 'root', type: 'action-family', externalBlobs: { [path]: clip.digest } });
    const metadata = bindClipMetadata(root, [clipEntry(clip, 'F')]);
    repository.add(root);
    repository.clips.set(path, clip.bytes.map((value) => value ^ 1));
    repository.metadata.set(metadata.path, metadata.bytes);
    await expectFailure(solver(repository).resolveExact({ root: root.package, now: NOW }), 'INVALID_DIGEST', RESOLVER_FAILURES.INVALID_CLIP_BLOB);
  });

  test('plans shared, required, deferred and prune candidates without pruning protected exact refs', async () => {
    const repository = new MemoryRepository();
    const shared = clipFixture('F');
    const sharedDigest = shared.digest;
    const sharedPath = shared.path;
    const root = manifest({
      name: 'root', type: 'action-family',
      dependencies: [{ packageId: ref('keep', 'action-family').packageId, range: '*' }],
      assets: [asset(ref('root', 'action-family'))],
      externalBlobs: { [sharedPath]: sharedDigest },
    });
    const keep = manifest({ name: 'keep', type: 'action-family', assets: [asset(ref('keep', 'action-family'))], externalBlobs: { [sharedPath]: sharedDigest } });
    const rootMetadata = bindClipMetadata(root, [clipEntry(shared, 'F')]);
    const keepMetadata = bindClipMetadata(keep, [clipEntry(shared, 'F')]);
    const old = manifest({ name: 'old' });
    const protectedOld = manifest({ name: 'protected-old' });
    repository.addAll([root, keep]);
    repository.clips.set(sharedPath, shared.bytes);
    repository.metadata.set(rootMetadata.path, rootMetadata.bytes);
    repository.metadata.set(keepMetadata.path, keepMetadata.bytes);
    const result = await solver(repository).resolveExact({
      root: root.package,
      previous: { packs: [old.package, keep.package, protectedOld.package, root.package] },
      protectedPacks: [protectedOld.package],
      assets: [
        { packageId: root.package.packageId, assetIds: ['body'] },
        { packageId: keep.package.packageId, assetIds: [] },
      ],
      now: NOW,
    });
    assert.deepEqual(result.plan.sharedBlobs, [sharedPath, rootMetadata.path, `textures/${sha256Hex('png/body')}.png`, `textures/${sha256Hex('webp/body')}.webp`].sort());
    assert.equal(result.plan.assets.length, 1);
    assert.ok(result.plan.required.includes(`textures/${sha256Hex('webp/body')}.webp`));
    assert.ok(result.plan.deferred.includes(`textures/${sha256Hex('webp/body')}.webp`) === false);
    assert.ok(result.plan.deferred.includes(`textures/${sha256Hex('png/body')}.png`));
    assert.ok(result.plan.required.includes(sharedPath));
    assert.ok(!result.plan.deferred.includes(sharedPath));
    assert.deepEqual(result.plan.pruneCandidates, [stablePackKey(old.package)]);
    assert.ok(!result.plan.pruneCandidates.includes(stablePackKey(keep.package)));
    assert.ok(!result.plan.pruneCandidates.includes(stablePackKey(protectedOld.package)));
    assert.ok(!result.plan.pruneCandidates.includes(stablePackKey(root.package)));
    assert.equal(validateInstallPlan(result.plan).ok, true);
    const plan: InstallPlan = result.plan;
    assert.ok(plan.required.every((pathValue) => !plan.deferred.includes(pathValue)));
  });
});

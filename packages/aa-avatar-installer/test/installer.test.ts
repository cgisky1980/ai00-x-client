import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AVATAR_ERROR_CODES, AvatarContractError, avatarGraphRevision, sha256Hex } from 'aa-avatar-contracts';
import type { AvatarSelection, InstallPlan, PackManifest, PackRef } from 'aa-avatar-contracts';
import { AvatarInstaller } from '../src/installer';
import { MemoryAvatarStore } from '../src/memoryStore';

const VERIFIER = { async verify() { return true; } };
const NOW = Date.parse('2026-11-26T00:00:00.000Z');

function graph(id: string): string {
  return `sha256:${sha256Hex(`graph-${id}`)}`;
}

function pack(id: string): PackRef {
  return { packageId: `aa:ai00/default-look/${id}`, version: '1.0.0', revision: `sha256:${sha256Hex(id)}` };
}

function manifest(ref: PackRef, blobPath: string, blobDigest: string): PackManifest {
  return {
    schemaVersion: 1,
    package: ref,
    type: 'default-look',
    publisher: { id: 'ai00', name: 'Ai00-X' },
    compatibility: { rig: 'rig-64', socket: 'socket-body' },
    dependencies: [],
    assets: [],
    externalBlobs: { [blobPath]: `sha256:${blobDigest}` },
    signature: { algorithm: 'ed25519', keyId: 'test', value: `${'A'.repeat(86)}==` },
  };
}

function plan(id: string, bytes: Uint8Array): { value: InstallPlan; digest: string; ref: PackRef; manifest: PackManifest } {
  const ref = pack(id);
  const bare = sha256Hex(bytes);
  const blobPath = `textures/${bare}.png`;
  const packManifest = manifest(ref, blobPath, bare);
  return {
    ref,
    digest: bare,
    manifest: packManifest,
    value: {
      planId: `plan-${id}`,
      root: ref,
      nodes: [{ ref, manifest: packManifest, depth: 0 }],
      assets: [],
      sharedBlobs: [],
      required: [blobPath],
      deferred: [],
      pruneCandidates: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
  };
}

async function staged(id: string, bytes: Uint8Array): Promise<{ installer: AvatarInstaller; store: MemoryAvatarStore; graph: string; digest: string }> {
  const store = new MemoryAvatarStore();
  let time = NOW;
  const installer = new AvatarInstaller(store, { now: () => time, verifier: VERIFIER });
  const item = plan(id, bytes);
  await installer.stageBlob(item.digest, bytes);
  await installer.stageManifest(item.manifest);
  const record = await installer.commitInstallation({ plan: item.value, graphRevision: graph(id) }, 0);
  assert.equal(record.state, 'staged');
  return { installer, store, graph: graph(id), digest: item.digest };
}

describe('AvatarInstaller graph transactions', () => {
  test('repository exposes only exact declared metadata and clip blobs', async () => {
    const store = new MemoryAvatarStore();
    const installer = new AvatarInstaller(store, { now: () => NOW, verifier: VERIFIER });
    const ref = pack('metadata');
    const bytes = new TextEncoder().encode('{"schemaVersion":1,"entries":[]}');
    const bare = sha256Hex(bytes);
    const blobPath = `metadata/${bare}.json`;
    const value = manifest(ref, blobPath, bare);
    await installer.stageManifest(value);
    await installer.stageBlob(bare, bytes);
    const repository = installer.createRepository();
    assert.equal((await repository.loadVerifiedManifest(ref)).package.packageId, ref.packageId);
    assert.deepEqual(await repository.loadMetadataBytes?.({ ref, blobPath, digest: `sha256:${bare}` }), bytes);
    await assert.rejects(repository.loadClipBytes?.({ ref, blobPath, digest: `sha256:${bare}` }) as Promise<Uint8Array>, /Unexpected avatar blob kind/);
    await assert.rejects(repository.loadMetadataBytes?.({ ref: pack('other'), blobPath, digest: `sha256:${bare}` }) as Promise<Uint8Array>, /not installed/);
  });

  test('installed runtime source exposes only the exact active declared graph', async () => {
    const store = new MemoryAvatarStore();
    const installer = new AvatarInstaller(store, { now: () => NOW, verifier: VERIFIER });
    const bytes = new Uint8Array([4, 5, 6]);
    const item = plan('runtime-source', bytes);
    const revision = avatarGraphRevision([item.ref]);
    const selection: AvatarSelection = {
      format: 'aa-avatar',
      version: 1,
      root: item.ref,
      slots: {},
      colors: {},
      graphRevision: revision,
    };
    await installer.stageBlob(item.digest, bytes);
    await installer.stageManifest(item.manifest);
    await installer.commitInstallation({ plan: item.value, graphRevision: revision }, 0);
    const source = installer.createInstalledAvatarSource(revision);
    await assert.rejects(source.loadGraph(selection), (error: unknown) =>
      error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.NOT_FOUND);
    await installer.activateGraph(revision, 0, () => true);
    const nodes = await source.loadGraph(selection);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0]?.depth, 0);
    assert.deepEqual(nodes[0]?.ref, item.ref);
    assert.deepEqual(await source.readBlob(`sha256:${item.digest}`), bytes);
    assert.equal(await source.readBlob(`sha256:${'f'.repeat(64)}`), undefined);
    await assert.rejects(source.loadGraph({ ...selection, graphRevision: graph('other') }), /different installation/);
  });

  test('rejects corrupt bytes without changing the active graph', async () => {
    const store = new MemoryAvatarStore();
    const installer = new AvatarInstaller(store, { now: () => NOW, verifier: VERIFIER });
    const bytes = new Uint8Array([1, 2, 3]);
    const item = plan('good', bytes);
    await installer.stageBlob(item.digest, bytes);
    await installer.stageManifest(item.manifest);
    await installer.commitInstallation({ plan: item.value, graphRevision: graph('good') }, 0);
    await installer.activateGraph(graph('good'), 0, () => true);
    await assert.rejects(installer.stageBlob(`sha256:${'f'.repeat(64)}`, bytes), (error: unknown) =>
      error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.INVALID_DIGEST);
    assert.equal((await installer.getState()).activeGraphRevision, graph('good'));
  });

  test('missing content cannot create or replace a pending installation', async () => {
    const { installer } = await staged('a', new Uint8Array([1]));
    const missing = plan('b', new Uint8Array([2]));
    await assert.rejects(
      installer.commitInstallation({ plan: missing.value, graphRevision: graph('b') }, 0),
      (error: unknown) => error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.NOT_FOUND,
    );
    const state = await installer.getState();
    assert.equal(state.activeGraphRevision, undefined);
    assert.equal(state.pending?.graphRevision, graph('a'));
  });

  test('activation is generation guarded and rollback rechecks entitlement', async () => {
    const { installer } = await staged('a', new Uint8Array([1]));
    await installer.activateGraph(graph('a'), 0, () => true);
    const bytesB = new Uint8Array([2]);
    const b = plan('b', bytesB);
    await installer.stageBlob(b.digest, bytesB);
    await installer.stageManifest(b.manifest);
    await installer.commitInstallation({ plan: b.value, graphRevision: graph('b') }, 1);
    await assert.rejects(installer.activateGraph(graph('b'), 0, () => true), /Stale activation generation/);
    await installer.activateGraph(graph('b'), 1, () => true);
    const state = await installer.getState();
    assert.equal(state.activeGraphRevision, graph('b'));
    assert.equal(state.lastGoodGraphRevision, graph('a'));
    await assert.rejects(installer.rollbackGraph(undefined, state.generation, () => false), /entitlement/);
    assert.equal((await installer.getState()).activeGraphRevision, graph('b'));
    await installer.rollbackGraph(undefined, state.generation, () => true);
    const rolledBack = await installer.getState();
    assert.equal(rolledBack.activeGraphRevision, graph('a'));
    assert.equal(rolledBack.lastGoodGraphRevision, graph('a'));
  });

  test('prune protects active, last-good, pending and pinned blobs', async () => {
    const store = new MemoryAvatarStore();
    const installer = new AvatarInstaller(store, { diskBudgetBytes: 13, now: () => NOW, verifier: VERIFIER });
    const graphs: Array<{ plan: ReturnType<typeof plan>; graph: string }> = [];
    for (const [index, id] of ['a', 'b', 'c'].entries()) {
      const bytes = new Uint8Array(index + 1);
      const item = plan(id, bytes);
      await installer.stageBlob(item.digest, bytes);
      await installer.stageManifest(item.manifest);
      await installer.commitInstallation({ plan: item.value, graphRevision: graph(id) }, 0);
      graphs.push({ plan: item, graph: graph(id) });
    }
    await installer.activateGraph(graph('a'), 0, () => true);
    await installer.commitInstallation({ plan: graphs[1]?.plan.value as InstallPlan, graphRevision: graph('b') }, 1);
    await installer.activateGraph(graph('b'), 1, () => true);
    await installer.commitInstallation({ plan: graphs[2]?.plan.value as InstallPlan, graphRevision: graph('c') }, 2);
    const orphan = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
    const orphanDigest = await installer.stageBlob(sha256Hex(orphan), orphan);
    await installer.pinBlobs([orphanDigest], 2);
    assert.deepEqual(await installer.removePrunable(true), []);
    await installer.unpinBlobs([orphanDigest], 2);
    const removed = await installer.removePrunable(true);
    assert.deepEqual(removed, [orphanDigest]);
    assert.equal((await installer.getState()).pending?.graphRevision, graph('c'));
    await installer.removePrunable(false);
    assert.equal(await installer.readBlob(orphanDigest), undefined);
    assert.ok(await installer.readBlob(graphs[0]?.plan.digest as string));
    assert.ok(await installer.readBlob(graphs[1]?.plan.digest as string));
    assert.ok(await installer.readBlob(graphs[2]?.plan.digest as string));
  });

  test('does not require deferred shared clips and rejects undeclared blobs', async () => {
    const store = new MemoryAvatarStore();
    const installer = new AvatarInstaller(store, { now: () => NOW, verifier: VERIFIER });
    const bytes = new Uint8Array([7]);
    const item = plan('required', bytes);
    const deferredDigest = sha256Hex(new Uint8Array([8]));
    const deferredPath = `shared-clips/${deferredDigest}.clip.json`;
    item.value.deferred = [deferredPath];
    item.value.sharedBlobs = [deferredPath];
    item.manifest.externalBlobs[deferredPath] = `sha256:${deferredDigest}`;
    await installer.stageBlob(item.digest, bytes);
    await installer.stageManifest(item.manifest);
    await installer.commitInstallation({ plan: item.value, graphRevision: graph('required') }, 0);
    assert.equal((await installer.getState()).pending?.graphRevision, graph('required'));
    const outsideDigest = sha256Hex(new Uint8Array([9]));
    await assert.rejects(
      installer.commitInstallation({ plan: item.value, graphRevision: graph('undeclared'), blobDigests: [outsideDigest] }, 0),
      (error: unknown) => error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.GRAPH_MISMATCH,
    );
  });

  test('requires a trusted manifest signature and accepts prefixed blob reads', async () => {
    const store = new MemoryAvatarStore();
    const untrusted = new AvatarInstaller(store, { now: () => NOW });
    const item = plan('signed', new Uint8Array([3]));
    await assert.rejects(untrusted.stageManifest(item.manifest), /verifier is required/);
    const rejected = new AvatarInstaller(store, { now: () => NOW, verifier: { async verify() { return false; } } });
    await assert.rejects(rejected.stageManifest(item.manifest), /signature was rejected/);
    const installer = new AvatarInstaller(store, { now: () => NOW, verifier: VERIFIER });
    await installer.stageBlob(item.digest, new Uint8Array([3]));
    assert.deepEqual(await installer.readBlob(`sha256:${item.digest}`), new Uint8Array([3]));
  });

  test('sweep abandons stale pending work but retains the active graph', async () => {
    const store = new MemoryAvatarStore();
    let time = NOW;
    const installer = new AvatarInstaller(store, { now: () => time, maxPendingAgeMS: 10, verifier: VERIFIER });
    const item = plan('stale', new Uint8Array([4]));
    await installer.stageBlob(item.digest, new Uint8Array([4]));
    await installer.stageManifest(item.manifest);
    await installer.commitInstallation({ plan: item.value, graphRevision: graph('stale') }, 0);
    time += 20;
    const result = await installer.sweep();
    assert.deepEqual(result.abandonedGraphs, [graph('stale')]);
    assert.deepEqual(result.removedBlobs, [item.digest]);
    assert.equal((await installer.getState()).pending, undefined);
  });
});

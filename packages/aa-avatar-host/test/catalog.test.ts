import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  avatarGraphRevision,
  canonicalAvatarPackRefs,
  manifestRevision,
  sha256Hex,
} from 'aa-avatar-contracts';
import type { AvatarSelection, DependencyNode, PackManifest, PackRef } from 'aa-avatar-contracts';
import { graphFromCatalog, loadInstalledAvatarCatalog } from '../src/catalog';

function node(packageId: string, type: 'core-rig' | 'action-family', dependencies: PackRef[] = []): DependencyNode {
  const ref: PackRef = { packageId, version: '1.0.0', revision: `sha256:${'0'.repeat(64)}` };
  const metadataBytes = new TextEncoder().encode(JSON.stringify(type === 'core-rig'
    ? { colorSets: { 'Top|A': { p: '#112233', s: '#445566', t: 0 } }, dyePalette: ['#112233', '#445566'] }
    : {}));
  const metadataDigest = `sha256:${sha256Hex(metadataBytes)}`;
  const manifest: PackManifest = {
    schemaVersion: 1,
    package: ref,
    type,
    publisher: { id: 'test' },
    compatibility: type === 'action-family' ? { action: 'Idle' } : { rig: 'test-rig' },
    dependencies: dependencies.map(dependency => ({ packageId: dependency.packageId, range: dependency.version })),
    assets: [],
    externalBlobs: { [`metadata/${metadataDigest.slice(7)}.json`]: metadataDigest },
    signature: { algorithm: 'ed25519', keyId: 'test', value: Buffer.alloc(64).toString('base64') },
  };
  ref.revision = manifestRevision(manifest);
  return { ref, manifest, depth: dependencies.length };
}

const root = node('aa:test/core-rig/root', 'core-rig');
const idle = node('aa:test/action-family/idle', 'action-family', [root.ref]);
const nodes = [root, idle];
const revision = avatarGraphRevision(nodes.map(item => item.ref));
const selection: AvatarSelection = {
  format: 'aa-avatar',
  version: 1,
  root: root.ref,
  slots: {},
  colors: {},
  action: idle.ref,
  graphRevision: revision,
};

describe('verified installed avatar catalog', () => {
  test('loads through the bound source and canonicalizes the verified graph', async () => {
    let receivedSignal: AbortSignal | undefined;
    const source = {
      async loadGraph(value: AvatarSelection, signal?: AbortSignal) {
        assert.deepEqual(value, selection);
        receivedSignal = signal;
        return [idle, root];
      },
      async readBlob(digest: string) {
        const owner = nodes.find(node => Object.values(node.manifest.externalBlobs).includes(digest));
        if (!owner) return undefined;
        return new TextEncoder().encode(JSON.stringify(owner.manifest.type === 'core-rig'
          ? { colorSets: { 'Top|A': { p: '#112233', s: '#445566', t: 0 } }, dyePalette: ['#112233', '#445566'] }
          : {}));
      },
    };
    const controller = new AbortController();
    const loaded = await loadInstalledAvatarCatalog(source, selection, controller.signal);
    assert.equal(receivedSignal, controller.signal);
    assert.deepEqual(loaded.graph, { graphRevision: revision, packs: canonicalAvatarPackRefs([root.ref, idle.ref]) });
    assert.deepEqual(loaded.catalog.installedPackageIds, [idle.ref.packageId, root.ref.packageId]);
    assert.deepEqual(loaded.catalog.colorSets, { 'Top|A': { p: '#112233', s: '#445566', t: 0 } });
    assert.deepEqual(loaded.catalog.dyePalette, ['#112233', '#445566']);
    assert.deepEqual(graphFromCatalog(loaded.catalog), loaded.graph);
  });

  test('rejects empty and revision-inconsistent verified graphs', async () => {
    await assert.rejects(
      loadInstalledAvatarCatalog({ loadGraph: async () => [], readBlob: async () => undefined }, selection),
      (error: unknown) => error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.GRAPH_MISMATCH,
    );
    const inconsistent = {
      graphRevision: `sha256:${'f'.repeat(64)}`,
      nodes: [root, idle],
      installedPackageIds: [root.ref.packageId, idle.ref.packageId],
    };
    assert.throws(
      () => graphFromCatalog(inconsistent),
      (error: unknown) => error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.GRAPH_MISMATCH,
    );
  });

  test('propagates cancellation without building a catalog', async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    await assert.rejects(
      loadInstalledAvatarCatalog({
        async loadGraph() { called = true; return nodes; },
        async readBlob() { return undefined; },
      }, selection, controller.signal),
      { name: 'AbortError' },
    );
    assert.equal(called, false);
  });
});

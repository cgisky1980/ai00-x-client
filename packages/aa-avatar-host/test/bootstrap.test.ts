import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  canonicalJson,
  manifestRevision,
  sha256Hex,
  stableAssetKey,
} from 'aa-avatar-contracts';
import type { AvatarSelection, PackManifest, PackRef } from 'aa-avatar-contracts';
import { createSaveModel, getAvatarSaveReadiness } from '../../aa-avatar-editor/src/logic';
import { prepareInstalledAvatar } from '../../aa-avatar-runtime/src/installedAvatar';
import { MemoryAvatarStore } from 'aa-avatar-installer';
import { zipSync } from 'fflate';
import {
  ensureBootstrapInstallation,
  type AvatarBootstrapRelease,
} from '../src/bootstrap';

const encoder = new TextEncoder();

function reference(type: 'core-rig' | 'core-character' | 'default-look' | 'action-family', name: string): PackRef {
  return {
    packageId: `aa:test/${type}/${name}`,
    version: '1.0.0',
    revision: `sha256:${'0'.repeat(64)}`,
  };
}

function manifest(ref: PackRef, type: 'core-rig' | 'default-look' | 'action-family', dependencies: PackRef[], blobPath?: string): PackManifest {
  const value: PackManifest = {
    schemaVersion: 1,
    package: ref,
    type,
    publisher: { id: 'test', name: 'Test' },
    compatibility: type === 'action-family' ? { action: 'Idle' } : type === 'default-look' ? { socket: 'Body' } : { rig: 'test-rig' },
    dependencies: dependencies.map(dependency => ({ packageId: dependency.packageId, range: dependency.version })),
    assets: [],
    externalBlobs: blobPath ? { [blobPath]: `sha256:${blobPath.split('/')[1]?.split('.')[0]}` } : {},
    signature: { algorithm: 'ed25519', keyId: 'bundled-test', value: Buffer.alloc(64).toString('base64') },
  };
  value.package.revision = manifestRevision(value);
  return value;
}

interface Fixture {
  bytes: Uint8Array;
  release: AvatarBootstrapRelease;
  root: PackRef;
  idle: PackRef;
  selection: AvatarSelection;
  files: Record<string, Uint8Array>;
}

function fixture(name = 'root'): Fixture {
  const rootRef = reference('default-look', name);
  const metadata = encoder.encode(canonicalJson({ fixture: name }));
  const bare = sha256Hex(metadata);
  const blobPath = `metadata/${bare}.json`;
  const rigRef = reference('core-rig', 'test');
  const rigManifest = manifest(rigRef, 'core-rig', []);
  const rootManifest = manifest(rootRef, 'default-look', [rigRef], blobPath);
  const idleRef = reference('action-family', 'idle');
  const idleManifest = manifest(idleRef, 'action-family', [rigRef]);
  const rootPath = `packs/default-look/${name}/manifest.json`;
  const rigPath = 'packs/core-rig/test/manifest.json';
  const idlePath = 'packs/action-family/idle/manifest.json';
  const selection: AvatarSelection = {
    format: 'aa-avatar',
    version: 1,
    root: rootRef,
    slots: {},
    colors: {},
    graphRevision: 'sha256:placeholder',
  };
  const files: Record<string, Uint8Array> = {
    'bootstrap.json': encoder.encode(canonicalJson({
      root: rootRef,
      graph: [rootRef, rigRef],
      packs: [rootRef, rigRef, idleRef],
      blobs: [blobPath],
      selection,
    })),
    'registry.json': encoder.encode(canonicalJson({
      schemaVersion: 1,
      packs: [
        { ref: rootRef, path: rootPath, bootstrap: true },
        { ref: rigRef, path: rigPath, bootstrap: true },
        { ref: idleRef, path: idlePath, bootstrap: true },
      ],
    })),
    [rootPath]: encoder.encode(canonicalJson(rootManifest)),
    [rigPath]: encoder.encode(canonicalJson(rigManifest)),
    [idlePath]: encoder.encode(canonicalJson(idleManifest)),
    [blobPath]: metadata,
  };
  const bytes = zipSync(files, { level: 6 });
  const release = {
    schemaVersion: 1 as const,
    digest: `sha256:${sha256Hex(bytes)}`,
    bytes: bytes.byteLength,
    files: Object.keys(files).length,
  };
  return { bytes, release, root: rootRef, idle: idleRef, selection, files };
}

function archive(files: Record<string, Uint8Array>): { bytes: Uint8Array; release: AvatarBootstrapRelease } {
  const bytes = zipSync(files, { level: 6 });
  return {
    bytes,
    release: {
      schemaVersion: 1,
      digest: `sha256:${sha256Hex(bytes)}`,
      bytes: bytes.byteLength,
      files: Object.keys(files).length,
    },
  };
}

function contractError(code: string): (error: unknown) => boolean {
  return error => error instanceof AvatarContractError && error.code === code;
}

describe('bundled avatar bootstrap', () => {
  test('installs the exact Idle graph and reuses a valid cached installation', async () => {
    const item = fixture();
    const store = new MemoryAvatarStore();
    const installed = await ensureBootstrapInstallation(store, item.bytes, item.release);
    assert.equal((await installed.installer.getState()).activeGraphRevision, installed.graphRevision);
    assert.equal(installed.selection.action?.packageId, item.idle.packageId);
    assert.notEqual(installed.selection.graphRevision, item.selection.graphRevision);
    const source = installed.installer.createInstalledAvatarSource(installed.graphRevision);
    const nodes = await source.loadGraph(installed.selection);
    assert.equal(nodes.length, 3);
    assert.ok(nodes.some(node => node.ref.packageId === item.root.packageId && node.depth === 0));
    assert.ok(nodes.some(node => node.ref.packageId === item.idle.packageId));

    const cached = await ensureBootstrapInstallation(store, new Uint8Array(), item.release);
    assert.equal(cached.graphRevision, installed.graphRevision);
    assert.deepEqual(cached.selection, installed.selection);
    assert.equal((await cached.installer.getState()).generation, (await installed.installer.getState()).generation);
  });

  test('rejects digest and size mismatches before writing installation state', async () => {
    const item = fixture();
    const store = new MemoryAvatarStore();
    await assert.rejects(
      ensureBootstrapInstallation(store, item.bytes, { ...item.release, digest: `sha256:${'f'.repeat(64)}` }),
      contractError(AVATAR_ERROR_CODES.INVALID_DIGEST),
    );
    await assert.rejects(
      ensureBootstrapInstallation(store, item.bytes, { ...item.release, bytes: item.release.bytes + 1 }),
      contractError(AVATAR_ERROR_CODES.INVALID_VALUE),
    );
    assert.equal((await store.get<unknown>('installations', item.release.digest)), undefined);
  });

  test('rejects traversal paths even when the release digest matches', async () => {
    const item = fixture();
    const changed = archive({ ...item.files, '../escape.txt': encoder.encode('unsafe') });
    const store = new MemoryAvatarStore();
    await assert.rejects(
      ensureBootstrapInstallation(store, changed.bytes, changed.release),
      contractError(AVATAR_ERROR_CODES.UNSAFE_PATH),
    );
    assert.equal((await store.getAll('manifests')).length, 0);
  });

  test('rejects a changed manifest whose package revision was not updated', async () => {
    const item = fixture();
    const changedManifest = JSON.parse(new TextDecoder().decode(item.files['packs/default-look/root/manifest.json'])) as Record<string, unknown>;
    changedManifest.publisher = { id: 'other' };
    const changed = archive({
      ...item.files,
      'packs/default-look/root/manifest.json': encoder.encode(canonicalJson(changedManifest)),
    });
    await assert.rejects(
      ensureBootstrapInstallation(new MemoryAvatarStore(), changed.bytes, changed.release),
      contractError(AVATAR_ERROR_CODES.INVALID_DIGEST),
    );
  });

  test('rejects incomplete declared blob coverage and non-object bootstrap JSON', async () => {
    const item = fixture();
    const document = JSON.parse(new TextDecoder().decode(item.files['bootstrap.json'])) as Record<string, unknown>;
    const incomplete = archive({ ...item.files, 'bootstrap.json': encoder.encode(canonicalJson({ ...document, blobs: [] })) });
    await assert.rejects(
      ensureBootstrapInstallation(new MemoryAvatarStore(), incomplete.bytes, incomplete.release),
      contractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH),
    );
    const malformed = archive({ ...item.files, 'bootstrap.json': encoder.encode('null') });
    await assert.rejects(
      ensureBootstrapInstallation(new MemoryAvatarStore(), malformed.bytes, malformed.release),
      contractError(AVATAR_ERROR_CODES.INVALID_SCHEMA),
    );
  });

  test('never implicitly replaces an existing active graph', async () => {
    const store = new MemoryAvatarStore();
    const first = fixture('first');
    const installed = await ensureBootstrapInstallation(store, first.bytes, first.release);
    const second = fixture('second');
    const pending = await ensureBootstrapInstallation(store, second.bytes, second.release);
    const state = await installed.installer.getState();
    assert.equal(state.activeGraphRevision, installed.graphRevision);
    assert.equal(state.pending?.graphRevision, pending.graphRevision);
    assert.notEqual(pending.graphRevision, installed.graphRevision);
  });

  test('installs the application-staged bootstrap with editable slot identities', async () => {
    const archivePath = fileURLToPath(new URL('../../../src/web-ui/public/avatar/avatar-bootstrap.zip', import.meta.url));
    const releasePath = fileURLToPath(new URL('../../../src/web-ui/public/avatar/avatar-bootstrap-release.json', import.meta.url));
    const bytes = await readFile(archivePath);
    const release = JSON.parse(await readFile(releasePath, 'utf8')) as AvatarBootstrapRelease;
    assert.equal(release.bytes, bytes.byteLength);
    assert.equal(release.digest, `sha256:${sha256Hex(bytes)}`);
    const installed = await ensureBootstrapInstallation(new MemoryAvatarStore(), bytes, release);
    const source = installed.installer.createInstalledAvatarSource(installed.graphRevision);
    const nodes = await source.loadGraph(installed.selection);
    assert.ok(Object.keys(installed.selection.slots).length > 0);
    for (const [slot, selected] of Object.entries(installed.selection.slots)) {
      const owner = nodes.find(node => node.manifest.assets.some(asset => stableAssetKey(asset) === stableAssetKey(selected)));
      assert.ok(owner, `Selected slot ${slot} must exist in the installed graph`);
      assert.equal(owner.manifest.compatibility.socket, slot);
    }
    const readiness = getAvatarSaveReadiness(installed.selection, createSaveModel({ graphRevision: installed.graphRevision, nodes }));
    assert.equal(readiness.ready, true, readiness.errors.join('\n'));
    for (const direction of ['F', 'B', 'L', 'R'] as const) {
      const prepared = await prepareInstalledAvatar(source, installed.selection, { direction });
      assert.equal(prepared.look.direction, direction);
      assert.ok(Object.keys(prepared.dataset.library).length > 0);
    }
  });

  test('does not trust an invalid cached selection record', async () => {
    const item = fixture();
    const store = new MemoryAvatarStore();
    const installed = await ensureBootstrapInstallation(store, item.bytes, item.release);
    await store.put('meta', 'bootstrap-release', {
      digest: item.release.digest,
      graphRevision: installed.graphRevision,
      selection: { ...installed.selection, graphRevision: `sha256:${'f'.repeat(64)}` },
    });
    await assert.rejects(
      ensureBootstrapInstallation(store, item.bytes, item.release),
      contractError(AVATAR_ERROR_CODES.INVALID_SCHEMA),
    );
  });
});

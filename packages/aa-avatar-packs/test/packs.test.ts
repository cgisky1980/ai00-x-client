import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import sharp from 'sharp';
import { canonicalJson, sha256Hex, validatePackManifest } from 'aa-avatar-contracts';
import { assetId, bytesDigest, digest, packageId, packageRef, packDirectory } from '../src/identity.js';
import { ImageBuilder } from '../src/images.js';
import { appDirectionForSourceArt, normalizeDirectionMap, publicDirections, resolveCatalogSourceDirection, safeRelativePath, sourceDirectionMap, type Whitelist } from '../src/source.js';
import { archiveBootstrap, assertBootstrapCoverage, compareTrees, validateOutput } from '../src/validate.js';

const temporary: string[] = [];
async function temp(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aa-avatar-packs-'));
  temporary.push(root);
  return root;
}

test.after(() => Promise.all(temporary.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

test('stable identities use canonical contracts digests and avoid slug collisions', () => {
  assert.equal(digest({ b: 1, a: 2 }), `sha256:${sha256Hex(canonicalJson({ a: 2, b: 1 }))}`);
  assert.notEqual(packageId('outfit', 'A_B'), packageId('outfit', 'A-B'));
  assert.equal(assetId('mesh', 'same.png'), assetId('mesh', 'same.png'));
  assert.match(packageRef('held-item', '42', `sha256:${'a'.repeat(64)}`).packageId, /^aa:team-lsw\/held-item\/42-[a-f0-9]{12}$/);
  assert.notEqual(packDirectory('action-family', 'knowledgeFail'), packDirectory('action-family', 'KnowledgeFail'));
  assert.notEqual(packDirectory('outfit', 'Top-Tank_TurtleNeck'), packDirectory('outfit', 'Top_Tank-TurtleNeck'));
  assert.equal(packDirectory('outfit', 'Top-Tank_TurtleNeck'), packageId('outfit', 'Top-Tank_TurtleNeck').split('/')[2]);
  assert.equal(bytesDigest(Buffer.from('abc')), `sha256:${sha256Hex(Buffer.from('abc'))}`);
});

test('public directions are F/B/L/R with source art swap and SideView expansion', () => {
  assert.deepEqual(publicDirections('S'), ['L', 'R']);
  assert.equal(appDirectionForSourceArt('S', 'Right'), 'L');
  assert.equal(appDirectionForSourceArt('S', 'Left'), 'R');
  assert.deepEqual(normalizeDirectionMap({ F: 'front', R: 'right-art', L: 'left-art', S: 'side' }), { F: 'front', L: 'right-art', R: 'left-art' });
  assert.deepEqual(normalizeDirectionMap({ S: 'side' }), { L: 'side', R: 'side' });
  assert.deepEqual(sourceDirectionMap({ F: 'front', R: 'right-art', L: 'left-art', S: 'side' }), { F: 'front', R: 'right-art', L: 'left-art', S: 'side' });
});

test('catalog fallback preserves app direction mapping and explicit source chains', () => {
  assert.equal(resolveCatalogSourceDirection({ R: 1 }, 'L'), 'R');
  assert.equal(resolveCatalogSourceDirection({ L: 1 }, 'R'), 'L');
  assert.equal(resolveCatalogSourceDirection({ R: 1 }, 'R'), 'R');
  assert.equal(resolveCatalogSourceDirection({ L: 1 }, 'L'), 'L');
  assert.equal(resolveCatalogSourceDirection({ S: 1 }, 'L'), 'S');
  assert.equal(resolveCatalogSourceDirection({}, 'L'), undefined);
});

test('safe paths reject traversal, absolute paths, and noncanonical input', () => {
  for (const value of ['../x', 'a/../x', '/x', 'C:/x', 'a\\x', '.', '']) assert.throws(() => safeRelativePath(value));
  assert.equal(safeRelativePath('textures/a.png'), 'textures/a.png');
});

test('lossless WebP is selected only after RGBA equality and PNG remains fallback', async () => {
  const root = await temp();
  const source = path.join(root, 'source');
  const output = path.join(root, 'output');
  await mkdir(path.join(source, 'assets', 'sprites'), { recursive: true });
  const pixels = Buffer.from([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 255, 255, 255, 0]);
  const png = await sharp(pixels, { raw: { width: 2, height: 2, channels: 4 } }).png().toBuffer();
  await writeFile(path.join(source, 'assets', 'sprites', 'pixel.png'), png);
  const whitelist: Whitelist = {
    schemaVersion: 1, frozenAt: '2026-11-26', sourceRoot: source, authorization: 'test',
    dataFiles: [], summary: { files: 1, bytes: png.length, roles: {} },
    files: [{ path: 'assets/sprites/pixel.png', bytes: png.length, sha256: sha256Hex(png), roles: ['sprite'] }],
  };
  const builder = new ImageBuilder(source, whitelist, output);
  const texture = await builder.texture('assets/sprites/pixel.png');
  assert.equal(texture.pixelMismatches, 1);
  assert.equal(texture.webpPixelMismatches, 1);
  assert.equal(texture.selected.mediaType, 'image/png');
  assert.equal(texture.webp, undefined);
  assert.equal(texture.png.digest, bytesDigest(png));
  assert.ok(texture.png.bytes > 0);
  assert.equal(builder.report().textures.pixelMismatches, 0);
  const changed = Buffer.from(png);
  changed[0] ^= 1;
  await writeFile(path.join(source, 'assets', 'sprites', 'pixel.png'), changed);
  await assert.rejects(() => builder.texture('assets/sprites/other.png'));
});

test('opaque pixels keep lossless WebP only when it is smaller than PNG', async () => {
  const root = await temp();
  const source = path.join(root, 'source');
  const output = path.join(root, 'output');
  await mkdir(path.join(source, 'assets', 'sprites'), { recursive: true });
  const pixels = Buffer.alloc(16 * 16 * 4, 255);
  for (let index = 0; index < pixels.length; index += 4) pixels[index] = index % 251;
  const png = await sharp(pixels, { raw: { width: 16, height: 16, channels: 4 } }).png().toBuffer();
  await writeFile(path.join(source, 'assets', 'sprites', 'opaque.png'), png);
  const whitelist: Whitelist = {
    schemaVersion: 1, frozenAt: '2026-11-26', sourceRoot: source, authorization: 'test',
    dataFiles: [], summary: { files: 1, bytes: png.length, roles: {} },
    files: [{ path: 'assets/sprites/opaque.png', bytes: png.length, sha256: sha256Hex(png), roles: ['sprite'] }],
  };
  const builder = new ImageBuilder(source, whitelist, output);
  const texture = await builder.texture('assets/sprites/opaque.png');
  assert.equal(texture.pixelMismatches, 0);
  assert.ok(texture.webp);
  assert.ok(texture.webp.bytes < texture.png.bytes);
  assert.equal(texture.selected.mediaType, 'image/webp');
  assert.equal(texture.png.digest, bytesDigest(png));
});

test('bootstrap export must include the complete dependency closure', () => {
  const root = packageRef('default-look', 'default', `sha256:${'1'.repeat(64)}`);
  const dependency = packageRef('outfit', 'required', `sha256:${'2'.repeat(64)}`);
  const registry = { packs: [{ ref: root, bootstrap: true }, { ref: dependency, bootstrap: false }] };
  const bootstrap = { packs: [root, dependency], graph: [root, dependency] };
  assert.throws(() => assertBootstrapCoverage(registry, bootstrap), /missing required pack/);
  registry.packs[1].bootstrap = true;
  assert.doesNotThrow(() => assertBootstrapCoverage(registry, bootstrap));
});

test('bootstrap archives are sorted, reproducible, byte preserving, and budgeted', async () => {
  const root = await temp();
  const bootstrap = path.join(root, 'bootstrap');
  await mkdir(path.join(bootstrap, 'packs', 'nested'), { recursive: true });
  await mkdir(path.join(bootstrap, 'textures'));
  await writeFile(path.join(bootstrap, 'packs', 'nested', 'manifest.json'), '{"name":"nested"}');
  await writeFile(path.join(bootstrap, 'registry.json'), '{"schemaVersion":1}');
  await writeFile(path.join(bootstrap, 'textures', 'pixel.png'), Buffer.from([0, 1, 2, 255]));
  const first = await archiveBootstrap(bootstrap);
  const firstBytes = await readFile(first.path);
  const changedTime = new Date(2020, 5, 1, 12, 30, 0);
  await utimes(path.join(bootstrap, 'registry.json'), changedTime, changedTime);
  const second = await archiveBootstrap(bootstrap);
  assert.equal(second.digest, first.digest);
  assert.deepEqual(await readFile(second.path), firstBytes);
  assert.equal(first.files, 3);
  assert.equal(first.rawBytes, Buffer.byteLength('{"name":"nested"}') + Buffer.byteLength('{"schemaVersion":1}') + 4);
  assert.equal(first.withinBudget, true);
  const unpacked = unzipSync(firstBytes);
  assert.deepEqual(Object.keys(unpacked), ['packs/nested/manifest.json', 'registry.json', 'textures/pixel.png']);
  assert.equal(Buffer.from(unpacked['textures/pixel.png']).toString('hex'), '000102ff');
  const limited = await archiveBootstrap(bootstrap, { maxRawBytes: first.rawBytes - 1, maxZipBytes: 1024 });
  assert.equal(limited.withinBudget, false);
  const zipLimited = await archiveBootstrap(bootstrap, { maxRawBytes: first.rawBytes, maxZipBytes: first.zipBytes - 1 });
  assert.equal(zipLimited.withinBudget, false);
});

test('tree comparison is byte based and reports missing files', async () => {
  const root = await temp();
  const left = path.join(root, 'left');
  const right = path.join(root, 'right');
  await mkdir(left); await mkdir(right);
  await writeFile(path.join(left, 'a.json'), '{"a":1}');
  await writeFile(path.join(right, 'a.json'), '{"a":1}');
  assert.equal((await compareTrees(left, right)).equal, true);
  await writeFile(path.join(right, 'a.json'), '{"a":2}');
  assert.deepEqual((await compareTrees(left, right)).mismatches, ['a.json']);
});

test('output validator checks contract manifests, blob hashes, and bootstrap refs', async () => {
  const root = await temp();
  const ref = packageRef('core-rig', 'test', `sha256:${'1'.repeat(64)}`);
  const linkedRef = packageRef('outfit', 'linked', `sha256:${'3'.repeat(64)}`);
  const clipBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, name: 'Idle', sourceView: 'F', duration: 1, fps: 12, loop: true,
    heldTracks: { F: { L: { g: { c: 0 } }, R: { g: { c: 0 } } } },
  }));
  const clipDigest = bytesDigest(clipBytes);
  const clipPath = `shared-clips/${clipDigest.slice(7)}.clip.json`;
  const manifest = {
    schemaVersion: 1, package: ref, type: 'core-rig', publisher: { id: 'team-lsw' }, compatibility: {},
    dependencies: [], links: [{ relation: 'linked-part', packageId: linkedRef.packageId, range: linkedRef.version }],
    assets: [], externalBlobs: { [clipPath]: clipDigest }, signature: { algorithm: 'ed25519', keyId: 'local-unsigned', value: Buffer.alloc(64).toString('base64') },
  };
  const manifestValidation = validatePackManifest(manifest);
  assert.equal(manifestValidation.ok, true, JSON.stringify(manifestValidation));
  await mkdir(path.join(root, 'packs', 'core-rig', 'test'), { recursive: true });
  await writeFile(path.join(root, 'packs', 'core-rig', 'test', 'manifest.json'), canonicalJson(manifest));
  await writeFile(path.join(root, 'packs', 'core-rig', 'test', 'metadata.json'), '{}');
  const linkedManifest = { ...manifest, package: linkedRef, type: 'outfit', links: [] };
  await mkdir(path.join(root, 'packs', 'outfit', 'linked'), { recursive: true });
  await writeFile(path.join(root, 'packs', 'outfit', 'linked', 'manifest.json'), canonicalJson(linkedManifest));
  await writeFile(path.join(root, 'packs', 'outfit', 'linked', 'metadata.json'), canonicalJson({
    schemaVersion: 1, slot: 'Top', style: 'test', viewSprites: {}, topArms: {},
    views: { F: { meshKey: 'Top|test|F', mesh: { verts: [[0, 0]], tris: [0] } } },
  }));
  await writeFile(path.join(root, 'registry.json'), canonicalJson({ schemaVersion: 1, release: `sha256:${'2'.repeat(64)}`, packs: [{ type: 'core-rig', name: 'test', ref, path: 'packs/core-rig/test/manifest.json', bootstrap: true }, { type: 'outfit', name: 'linked', ref: linkedRef, path: 'packs/outfit/linked/manifest.json', bootstrap: false }] }));
  await writeFile(path.join(root, 'bootstrap.json'), canonicalJson({ root: ref, packs: [ref], graph: [ref], blobs: [], selection: {} }));
  await mkdir(path.join(root, 'textures'));
  await mkdir(path.join(root, 'shared-clips'));
  await writeFile(path.join(root, clipPath), clipBytes);
  await writeFile(path.join(root, 'textures', `${'a'.repeat(64)}.png`), 'orphan');
  const validation = await validateOutput(root);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.some((error) => error.includes('Bootstrap selection is incomplete')));
  assert.ok(validation.errors.some((error) => error.includes('Bootstrap graph is missing required edge')));
  assert.ok(validation.errors.some((error) => error.includes('outfit.metadata.views.F.mesh.meshAssetId must be a non-empty string')));
  assert.ok(validation.errors.some((error) => error.includes('heldTracks.F view must be F, B, or S')));
  assert.equal(validation.counts.orphanBlobs, 1);
  assert.ok(validation.errors.some((error) => error.includes('Orphan blob:')));
});

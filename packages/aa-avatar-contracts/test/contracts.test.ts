import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  assertAvatarSelection,
  assertInstallationRecord,
  assertPackManifest,
  avatarGraphRevision,
  canonicalAvatarPackRefs,
  canonicalJson,
  isAvatarSelection,
  isSemverRange,
  sha256Hex,
  stableAssetKey,
  stablePackKey,
  validateAssetRef,
  validateAvatarGraph,
  validateAvatarSelection,
  validateClipIndexEntry,
  validateDownloadGrant,
  validateInstallPlan,
  validateInstallationRecord,
  validatePackManifest,
  validatePackRef,
} from '../src/index';
import type {
  AssetRef,
  AvatarGraph,
  AvatarSelection,
  DownloadGrant,
  InstallPlan,
  InstallationRecord,
  PackManifest,
  PackRef,
} from '../src/index';

const revision = `sha256:${'1'.repeat(64)}`;
const pixelDigest = `sha256:${'2'.repeat(64)}`;
const webpDigest = `sha256:${'3'.repeat(64)}`;
const pngDigest = `sha256:${'4'.repeat(64)}`;
const graphRevision = `sha256:${'5'.repeat(64)}`;
const signature = { algorithm: 'ed25519' as const, keyId: 'ai00-2026', value: `${'A'.repeat(86)}==` };

const root: PackRef = {
  packageId: 'aa:ai00/default-look/starter',
  version: '1.2.3',
  revision,
};

const asset: AssetRef = {
  ...root,
  assetId: 'starter-outfit',
  pixelDigest,
  variants: [
    { mediaType: 'image/webp', digest: webpDigest, bytes: 2048 },
    { mediaType: 'image/png', digest: pngDigest, bytes: 4096 },
  ],
};

const manifest: PackManifest = {
  schemaVersion: 1,
  package: root,
  type: 'default-look',
  publisher: { id: 'ai00', name: 'Ai00-X' },
  compatibility: { rig: 'rig-64', socket: 'socket-body' },
  dependencies: [{ packageId: 'aa:ai00/outfit/starter', range: '^1.2.0', optional: false }],
  assets: [asset],
  externalBlobs: {
    [`shared-clips/${'6'.repeat(64)}.clip.json`]: `sha256:${'6'.repeat(64)}`,
  },
  links: [{ relation: 'linked-part', packageId: 'aa:ai00/outfit/starter', range: '1.2.x' }],
  signature,
};

const selection: AvatarSelection = {
  format: 'aa-avatar',
  version: 1,
  root,
  slots: { outfit: asset },
  colors: { skin: '#F0C8A0', hair: '#112233' },
  action: { packageId: 'aa:ai00/action-family/idle', version: '2.0.0', revision },
  graphRevision,
};

const graph: AvatarGraph = {
  graphRevision: avatarGraphRevision([root, selection.action!]),
  packs: [root, selection.action!],
};

const plan: InstallPlan = {
  planId: 'plan-2026-001',
  root,
  nodes: [{ ref: root, manifest, depth: 0 }],
  assets: [asset],
  sharedBlobs: [],
  required: [],
  deferred: [],
  pruneCandidates: [],
  expiresAt: '2026-11-27T00:00:00.000Z',
};

const grant: DownloadGrant = {
  grantId: 'grant-001',
  memberId: 'member-001',
  planId: plan.planId,
  revision,
  digest: pngDigest,
  expiresAt: '2026-11-26T12:00:00.000Z',
  offlineUntil: '2026-11-27T12:00:00.000Z',
  signature,
};

const installation: InstallationRecord = {
  installationId: 'install-001',
  planId: plan.planId,
  activeGraphRevision: graphRevision,
  lastGoodGraphRevision: graphRevision,
  installedAt: '2026-11-26T10:00:00.000Z',
  updatedAt: '2026-11-26T10:05:00.000Z',
  state: 'active',
  packs: [root],
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function expectFailure(result: { ok: true } | { ok: false; errors: string[] }, fragment: string): void {
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.errors.some((error) => error.includes(fragment)), result.errors.join('\n'));
}

describe('canonical JSON and stable identities', () => {
  test('golden canonical JSON sorts keys recursively and preserves array order', () => {
    const input = { m: { y: null, x: true }, a: [{ z: 1, b: 2 }, 3] };
    assert.equal(canonicalJson(input), '{"a":[{"b":2,"z":1},3],"m":{"x":true,"y":null}}');
    assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
    assert.equal(canonicalJson({ value: -0 }), '{"value":0}');
    assert.equal(canonicalJson({ value: 'line\n"quote"' }), '{"value":"line\\n\\"quote\\""}');
  });

  test('SHA-256 golden fixtures cover strings, bytes, and multi-block input', () => {
    assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(sha256Hex(new Uint8Array([97, 98, 99])), sha256Hex('abc'));
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(sha256Hex('a'.repeat(1000)), '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
  });

  test('profile graph revision hashes only the canonical packages array', () => {
    const first: PackRef = { packageId: 'aa:test/a', version: '1.0.0', revision };
    const second: PackRef = { packageId: 'aa:test/b', version: '1.0.0', revision: `sha256:${'2'.repeat(64)}` };
    const packages = canonicalAvatarPackRefs([second, first]);
    assert.deepEqual(packages, [first, second]);
    assert.equal(avatarGraphRevision([second, first]), `sha256:${sha256Hex(canonicalJson([first, second]))}`);
    assert.notEqual(avatarGraphRevision([first]), avatarGraphRevision([first, second]));
  });

  test('stable keys include immutable identity but exclude image encoding variants', () => {
    assert.equal(stablePackKey(root), `${root.packageId}@1.2.3#${revision}`);
    assert.equal(stableAssetKey(asset), `${stablePackKey(root)}:starter-outfit:${pixelDigest}`);
    assert.equal(stableAssetKey({ ...asset, variants: [asset.variants[1]] }), stableAssetKey(asset));
  });

  test('canonicalization rejects dangerous keys, cycles, sparse arrays, and non-JSON values', () => {
    const dangerous = JSON.parse('{"safe":{"__proto__":{"polluted":true}}}') as unknown;
    assert.throws(() => canonicalJson(dangerous), AvatarContractError);
    assert.throws(() => canonicalJson({ constructor: 1 }), AvatarContractError);
    assert.throws(() => canonicalJson(Object.create({ inherited: true }) as unknown), AvatarContractError);
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    assert.throws(() => canonicalJson(cyclic), AvatarContractError);
    assert.throws(() => canonicalJson([, 1] as unknown[]), AvatarContractError);
    assert.throws(() => canonicalJson({ value: Number.NaN }), AvatarContractError);
    assert.throws(() => canonicalJson({ value: undefined }), AvatarContractError);
  });
});

describe('valid contracts', () => {
  test('accepts valid refs, manifest, selection, install plan, grant, and installation', () => {
    const results = [
      validatePackRef(root), validateAssetRef(asset), validatePackManifest(manifest),
      validateAvatarSelection(selection), validateAvatarGraph(graph), validateInstallPlan(plan), validateDownloadGrant(grant),
      validateInstallationRecord(installation),
    ];
    for (const result of results) assert.equal(result.ok, true, result.ok ? undefined : result.errors.join('\n'));
    assert.equal(isAvatarSelection(selection), true);
    assert.doesNotThrow(() => assertPackManifest(manifest));
    assert.doesNotThrow(() => assertAvatarSelection(selection));
    assert.doesNotThrow(() => assertInstallationRecord(installation));
  });

  test('persists only a canonical exact package graph with unique package identities', () => {
    const unordered = { ...graph, packs: [selection.action!, root] };
    assert.equal(validateAvatarGraph(unordered).ok, true);
    expectFailure(validateAvatarGraph({ ...graph, graphRevision }), 'canonical packages');
    expectFailure(validateAvatarGraph({ ...graph, packs: [] }), 'at least one');
    expectFailure(validateAvatarGraph({ ...graph, packs: [root, { ...root, version: '2.0.0' }] }), 'duplicate graph package');
    expectFailure(validateAvatarGraph({ ...graph, packs: Array.from({ length: 257 }, (_, index) => ({
      ...root, packageId: `aa:ai00/outfit/pack-${index}`,
    })) }), 'at most 256');
  });

  test('accepts case-sensitive rig slot names without weakening asset IDs', () => {
    const value = { ...selection, slots: { Top: asset, ForeArm: asset }, colors: { HairBack: '#112233' } };
    const result = validateAvatarSelection(value);
    assert.equal(result.ok, true, result.ok ? undefined : result.errors.join('\n'));
    expectFailure(validateAvatarSelection({ ...value, slots: { 'bad slot': asset } }), 'invalid format');
    expectFailure(validateAssetRef({ ...asset, assetId: 'Uppercase' }), 'invalid format');
  });

  test('accepts independent secondary colors and rejects malformed secondary records', () => {
    const value = { ...selection, secondaryColors: { Top: '#ABCDEF', HairBack: '#112233' } };
    const result = validateAvatarSelection(value);
    assert.equal(result.ok, true, result.ok ? undefined : result.errors.join('\n'));
    if (result.ok) assert.deepEqual(result.value.secondaryColors, value.secondaryColors);
    expectFailure(validateAvatarSelection({ ...value, secondaryColors: { 'bad slot': '#ABCDEF' } }), 'invalid format');
    expectFailure(validateAvatarSelection({ ...value, secondaryColors: { Top: '#abcdef' } }), 'invalid format');
    expectFailure(validateAvatarSelection({ ...value, secondaryColors: null }), 'must be an object');
  });

  test('accepts declared clip tracks, held visibility, events, and body sorting', () => {
    const entry = {
      familyId: 'idle',
      phase: 'Loop',
      direction: 'F',
      clip: { digest: revision, name: 'idle-loop', duration: 1.5, fps: 24, loop: true },
      events: [{ at: 0.5, name: 'blink', data: { count: 1 } }],
      held: [{ socket: 'hand-right', item: asset, visibility: [{ from: 0, to: 1.5, visible: true }] }],
      bodySort: [{ layer: 'hair-back', before: ['body'] }],
    };
    const result = validateClipIndexEntry(entry);
    assert.equal(result.ok, true, result.ok ? undefined : result.errors.join('\n'));
  });

  test('accepts exactly four public directions and rejects the old S orientation', () => {
    const base = {
      familyId: 'idle', phase: 'Loop',
      clip: { digest: revision, name: 'idle-loop', duration: 1.5, fps: 24, loop: true },
    };
    for (const direction of ['F', 'B', 'L', 'R']) {
      const result = validateClipIndexEntry({ ...base, direction });
      assert.equal(result.ok, true, `${direction}: ${result.ok ? undefined : result.errors.join('\n')}`);
    }
    expectFailure(validateClipIndexEntry({ ...base, direction: 'S' }), 'direction');
  });

  test('supports declared semver range forms without accepting tags or URLs', () => {
    for (const range of ['1.2.3', '^1.2.3', '~1.2', '1.x', '*', '>=1.2.3 <2.0.0', '1.2.3 - 2.3.4', '^1 || ^2']) {
      assert.equal(isSemverRange(range), true, range);
    }
    for (const range of ['latest', 'https://example.com/a.tgz', '1.2.3 ||', '1.x.3', '']) {
      assert.equal(isSemverRange(range), false, range);
    }
  });
});

describe('strict rejection boundaries', () => {
  test('rejects legacy parts/colors, Spine, static URL, snapshot-only, and unknown formats', () => {
    expectFailure(validateAvatarSelection({ parts: [], colors: {} }), 'legacy');
    expectFailure(validateAvatarSelection({ format: 'spine', version: 1 }), 'only aa-avatar');
    expectFailure(validateAvatarSelection({ avatarUrl: 'https://example.com/a.png' }), 'legacy');
    expectFailure(validateAvatarSelection({ snapshot: 'data:image/webp;base64,AAAA' }), 'legacy');
    expectFailure(validateAvatarSelection({ ...selection, version: 2 }), 'must equal 1');
    expectFailure(validateAvatarSelection({ ...selection, format: 'static-url' }), 'only aa-avatar');
  });

  test('rejects dangerous keys anywhere, unknown fields, and malformed package IDs', () => {
    const dangerous = JSON.parse('{"format":"aa-avatar","version":1,"colors":{"__proto__":"#112233"}}') as unknown;
    expectFailure(validateAvatarSelection(dangerous), 'dangerous key');
    expectFailure(validatePackRef({ ...root, extra: true }), 'unknown field');
    expectFailure(validatePackRef({ ...root, packageId: 'ai00/default-look/starter' }), 'invalid format');
    expectFailure(validatePackRef({ ...root, packageId: 'aa:AI00/default-look/starter' }), 'invalid format');
    expectFailure(validatePackRef({ ...root, version: '01.2.3' }), 'invalid format');
    expectFailure(validatePackRef({ ...root, version: 'latest' }), 'invalid format');
  });

  test('rejects traversal, absolute paths, backslashes, encoded paths, and digest/path mismatches', () => {
    for (const blobPath of [
      '../escape.clip.json',
      '/textures/absolute.png',
      'textures\\..\\escape.png',
      'textures/%2e%2e/escape.png',
      'textures/CON.png',
      'assets/manifest.json',
    ]) {
      const value = { ...manifest, externalBlobs: { [blobPath]: revision } };
      const result = validatePackManifest(value);
      assert.equal(result.ok, false, blobPath);
      if (!result.ok) assert.ok(result.errors.some((error) => error.includes('whitelisted')));
    }
    const mismatch = {
      ...manifest,
      externalBlobs: { [`textures/${'3'.repeat(64)}.webp`]: pngDigest },
    };
    const result = validatePackManifest(mismatch);
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.errors.some((error) => error.includes('path digest')));
  });

  test('binds content-addressed metadata and rejects path digest mismatches', () => {
    const metadataDigest = `sha256:${'7'.repeat(64)}`;
    const metadataPath = `metadata/${'7'.repeat(64)}.json`;
    const bound = { ...manifest, externalBlobs: { ...manifest.externalBlobs, [metadataPath]: metadataDigest } };
    const result = validatePackManifest(bound);
    assert.equal(result.ok, true, result.ok ? undefined : result.errors.join('\n'));
    const mismatch = { ...bound, externalBlobs: { ...bound.externalBlobs, [metadataPath]: revision } };
    const invalid = validatePackManifest(mismatch);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.ok(invalid.errors.some((error) => error.includes('path digest')));
  });

  test('rejects duplicate manifest assets and duplicate graph packages', () => {
    const duplicateAssets = { ...manifest, assets: [asset, clone(asset)] };
    const manifestResult = validatePackManifest(duplicateAssets);
    assert.equal(manifestResult.ok, false);
    if (!manifestResult.ok) assert.ok(manifestResult.errors.some((error) => error.includes('duplicate asset ID')));
    const duplicateNodes = { ...plan, nodes: [plan.nodes[0], clone(plan.nodes[0])] };
    const planResult = validateInstallPlan(duplicateNodes);
    assert.equal(planResult.ok, false);
    if (!planResult.ok) assert.ok(planResult.errors.some((error) => error.includes('duplicate package')));
  });

  test('rejects bad pixel digests and unsafe image variant sets', () => {
    expectFailure(validateAssetRef({ ...asset, pixelDigest: '2'.repeat(64) }), 'invalid format');
    expectFailure(validateAssetRef({ ...asset, pixelDigest: `sha256:${'A'.repeat(64)}` }), 'invalid format');
    expectFailure(validateAssetRef({ ...asset, variants: [{ mediaType: 'image/jpeg', digest: pngDigest, bytes: 10 }] }), 'image/webp, image/png');
    expectFailure(validateAssetRef({ ...asset, variants: [{ mediaType: 'image/webp', digest: webpDigest, bytes: 10 }] }), 'PNG fallback');
    expectFailure(validateAssetRef({ ...asset, variants: [
      { mediaType: 'image/png', digest: pngDigest, bytes: 10 },
      { mediaType: 'image/png', digest: pngDigest, bytes: 10 },
    ] }), 'duplicate media type');
    expectFailure(validateAssetRef({ ...asset, variants: [{ mediaType: 'image/png', digest: pngDigest, bytes: 0 }] }), '1..');
    expectFailure(validateAssetRef({ ...asset, variants: [{ mediaType: 'image/png', digest: pngDigest, bytes: 1.5 }] }), 'integer');
  });

  test('rejects invalid slot colors, asset/package mismatches, and graph mismatches', () => {
    expectFailure(validateAvatarSelection({ ...selection, colors: { skin: '#fff' } }), 'invalid format');
    expectFailure(validateAvatarSelection({ ...selection, colors: { skin: '#GG0000' } }), 'invalid format');
    expectFailure(validatePackManifest({ ...manifest, assets: [{ ...asset, revision: graphRevision }] }), 'must match its manifest package');
    expectFailure(validatePackManifest({ ...manifest, type: 'outfit' }), 'must match the package ID type');
    expectFailure(validateInstallPlan({ ...plan, root: { ...root, version: '9.0.0' } }), 'root');
    expectFailure(validateInstallPlan({ ...plan, assets: [{ ...asset, packageId: 'aa:ai00/outfit/missing' }] }), 'no dependency node');
  });

  test('rejects invalid timestamps, signatures, and installation state', () => {
    expectFailure(validateDownloadGrant({ ...grant, expiresAt: 'tomorrow' }), 'expiresAt');
    expectFailure(validateDownloadGrant({ ...grant, signature: { ...signature, algorithm: 'rsa' } }), 'ed25519');
    expectFailure(validateInstallationRecord({ ...installation, state: 'pending' }), 'must be one of');
    expectFailure(validateInstallationRecord({ ...installation, updatedAt: '2026-11-25T10:05:00.000Z' }), 'must not precede');
  });

  test('keeps install blob lists unique, disjoint, and inside the resolved graph', () => {
    const pngPath = `textures/${'4'.repeat(64)}.png`;
    const clipPath = `shared-clips/${'6'.repeat(64)}.clip.json`;
    const valid = { ...plan, required: [pngPath], deferred: [clipPath] };
    const validResult = validateInstallPlan(valid);
    assert.equal(validResult.ok, true, validResult.ok ? undefined : validResult.errors.join('\n'));
    expectFailure(validateInstallPlan({ ...plan, required: [pngPath, pngPath] }), 'duplicate blob path');
    expectFailure(validateInstallPlan({ ...plan, required: [clipPath], deferred: [clipPath] }), 'both required and deferred');
    expectFailure(validateInstallPlan({ ...plan, required: [`textures/${'9'.repeat(64)}.png`] }), 'absent from the dependency graph');
    expectFailure(validateInstallPlan({ ...plan, assets: [{ ...asset, assetId: 'not-in-manifest' }] }), 'absent from its node manifest');
  });

  test('rejects non-canonical signatures and never throws for hostile object inputs', () => {
    expectFailure(validateDownloadGrant({
      ...grant,
      signature: { ...signature, value: `${'B'.repeat(86)}==` },
    }), 'canonical base64');
    const cyclic: { packageId?: unknown; self?: unknown } = { packageId: root.packageId };
    cyclic.self = cyclic;
    assert.doesNotThrow(() => validatePackRef(cyclic));
    const getter = Object.defineProperty({}, 'packageId', {
      enumerable: true,
      get: () => { throw new Error('must not be invoked'); },
    }) as unknown;
    assert.doesNotThrow(() => validatePackRef(getter));
    const hiddenArray = [root] as unknown[];
    Object.defineProperty(hiddenArray, 'hidden', { value: true });
    const result = validateInstallPlan({ ...plan, nodes: hiddenArray });
    assert.equal(result.ok, false);
  });

  test('assert helpers throw stable coded errors instead of returning partial values', () => {
    assert.throws(
      () => assertAvatarSelection({ parts: [], colors: {} }),
      (error: unknown) => error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.LEGACY_AVATAR,
    );
    assert.throws(
      () => assertPackManifest({ ...manifest, externalBlobs: { '../bad': revision } }),
      (error: unknown) => error instanceof AvatarContractError && error.code === AVATAR_ERROR_CODES.UNSAFE_PATH,
    );
  });
});

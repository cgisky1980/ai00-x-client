import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AVATAR_ERROR_CODES, AvatarContractError, avatarGraphRevision, canonicalJson, sha256Hex, stablePackKey } from 'aa-avatar-contracts';
import type { AssetRef, AvatarSelection, ClipRef, DependencyNode, PackManifest, PackRef, PackType } from 'aa-avatar-contracts';
import { AvatarActionState, heldItemState } from '../src/animation';
import { assembleRuntimeDataset } from '../src/dataset';
import type { AssembleRuntimeDatasetOptions, AvatarClipDocument } from '../src/dataset';
import { resolveNode } from '../src/fix16';
import { prepareInstalledAvatar } from '../src/installedAvatar';
import { IDENTITY } from '../src/math';
import type { AffineMatrix, ArtDirection, AuthoredView } from '../src/types';

const VIEWS: AuthoredView[] = ['F', 'B', 'S'];
const DIRECTIONS: ArtDirection[] = ['F', 'B', 'S', 'L', 'R'];
const GRAPH_REVISION = `sha256:${'g'.repeat(64)}`;

function digest(character: string): string {
  return `sha256:${character.repeat(64)}`;
}

function ref(type: PackType, id: string): PackRef {
  const index = ['default-look', 'core-rig', 'outfit', 'action-family', 'held-item'].indexOf(type) + 1;
  return { packageId: `aa:test/${type}/${id.toLowerCase()}`, version: '1.0.0', revision: digest(String(index)) };
}

function asset(pack: PackRef, assetId: string, character: string): AssetRef {
  return {
    ...pack,
    assetId: assetId.toLowerCase(),
    pixelDigest: digest(character),
    variants: [{ mediaType: 'image/png', digest: digest(character), bytes: 4 }],
  };
}

function node(
  type: PackType,
  id: string,
  dependencies: PackRef[] = [],
  assets: AssetRef[] = [],
  links: Array<{ relation: 'linked-part'; packageId: string; range: string }> = [],
  externalBlobs: Record<string, string> = {},
): DependencyNode {
  const pack = ref(type, id);
  const manifest: PackManifest = {
    schemaVersion: 1,
    package: pack,
    type,
    publisher: { id: 'test' },
    compatibility: {},
    dependencies: dependencies.map(dependency => ({ packageId: dependency.packageId, range: dependency.version })),
    assets,
    externalBlobs,
    links,
    signature: { algorithm: 'ed25519', keyId: 'test-key', value: 'x'.repeat(88) },
  };
  return { ref: pack, manifest, depth: type === 'default-look' ? 0 : 1 };
}

const RIG_NODES = [
  { node: 'BodySprite', sort: 1, slot: 'Body', slots: ['Body'], lib: ['Body'], rest: [IDENTITY], pair: true },
  { node: 'SleeveSprite_L', sort: 2, slot: 'Sleeve', slots: ['Sleeve'], lib: ['Arm'], rest: [IDENTITY] },
  { node: 'ForeArmSprite_L', sort: 3, slot: 'ForeArm', slots: ['ForeArm'], lib: ['Leg'], rest: [IDENTITY] },
  { node: 'HandSprite_R', sort: 4, slot: 'Hands', slots: ['Hands'], lib: ['Hand'], rest: [IDENTITY] },
  { node: 'ButtSprite', sort: 5, slot: '', slots: [], lib: [], rest: [IDENTITY], pair: false },
];

function pose(x = 0): Record<string, AffineMatrix[]> {
  const translated: AffineMatrix = [1, 0, x, 0, 1, 0];
  return Object.fromEntries(RIG_NODES.map((entry, index) => [entry.node, [index === 0 ? translated : IDENTITY]]));
}

function meshData(meshAssetId: string, maskAssetId?: string) {
  return {
    meshAssetId,
    ...(maskAssetId ? { maskAssetId, mask: 'mask-1' } : {}),
    verts: [[0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0], [1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0], [0, 1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0]],
    tris: [0, 1, 2],
  };
}

function outfit(slot: string, style: string, withMask = false) {
  const assets: AssetRef[] = [];
  const views: Record<string, unknown> = {};
  for (const direction of DIRECTIONS) {
    const meshAsset = asset(ref('outfit', `${slot}-${style}`), `${slot}-${style}-${direction}`, 'a');
    const maskAsset = withMask && direction === 'F'
      ? asset(ref('outfit', `${slot}-${style}`), `${slot}-${style}-mask`, 'b')
      : undefined;
    assets.push(meshAsset);
    if (maskAsset) assets.push(maskAsset);
    views[direction] = {
      meshKey: `${slot}|${style}|${direction}`,
      mesh: meshData(meshAsset.assetId, maskAsset?.assetId),
    };
  }
  return { node: node('outfit', `${slot}-${style}`, [], assets), assets, views };
}

interface Fixture {
  options: AssembleRuntimeDatasetOptions;
  documents: Record<string, AvatarClipDocument>;
  top: ReturnType<typeof outfit>;
  rig: DependencyNode;
  action: DependencyNode;
}

function fixture(): Fixture {
  const top = outfit('Top', 'A', true);
  const arm = outfit('Arm', 'B');
  const leg = outfit('Leg', 'C');
  const topNode = {
    ...top.node,
    manifest: {
      ...top.node.manifest,
      links: [
        { relation: 'linked-part' as const, packageId: arm.node.ref.packageId, range: '1.0.0' },
        { relation: 'linked-part' as const, packageId: leg.node.ref.packageId, range: '1.0.0' },
      ],
    },
  };
  const heldAssetF = asset(ref('held-item', 'phone'), 'phone-f', 'c');
  const heldAssetL = asset(ref('held-item', 'phone'), 'phone-l', 'd');
  const held = node('held-item', 'phone', [], [heldAssetF, heldAssetL]);
  const frontRef = { digest: digest('1'), name: 'WaveFront', duration: 1, fps: 12, loop: true };
  const sideRef = { digest: digest('2'), name: 'WaveSide', duration: 1, fps: 12, loop: true };
  const action = node('action-family', 'wave', [], [], [], {
    [`shared-clips/${frontRef.digest.slice(7)}.clip.json`]: frontRef.digest,
    [`shared-clips/${sideRef.digest.slice(7)}.clip.json`]: sideRef.digest,
  });
  const rig = node('core-rig', 'rig');
  topNode.manifest.dependencies.push({ packageId: rig.ref.packageId, range: rig.ref.version });
  // Action is intentionally not a manifest dependency: the resolver connects it synthetically.
  const root = node('default-look', 'look', [rig.ref, topNode.ref, held.ref]);
  const nodes = [root, rig, topNode, arm.node, leg.node, held, action];
  const metadata = new Map<string, unknown>([
    [stablePackKey(rig.ref), {
      schemaVersion: 1,
      camera: { ppu: 64, originX: 0, originY: 0 },
      views: Object.fromEntries(VIEWS.map(view => [view, { nodes: structuredClone(RIG_NODES) }])),
      defaults: { sel: { Top: 'A' }, fallback: {} },
      colorSets: { skin: { p: '#112233', s: '#445566', t: 1 } },
      animation: {
        views: Object.fromEntries(VIEWS.map(view => [view, { n: RIG_NODES.map(entry => entry.node), k: RIG_NODES.map(() => 1) }])),
        idle: {
          frames: Object.fromEntries(VIEWS.map(view => [view, [pose()]])),
          duration: { F: 1, B: 1, S: 1 },
          fps: 12,
        },
      },
      held: {
        ppu: 32,
        viewmap: { F: 'F', B: 'B', S: 'S' },
        socket: { offset: [0, 0], sort: { F: { L: 10, R: 11 }, B: { L: 10, R: 11 }, S: { L: 10, R: 11 } } },
        events: { WaveSide: [[0.25, 'R', 1]] },
        seed: { WaveSide: [['R', 1]] },
        pre: {},
      },
      heldSockets: {
        hand: Object.fromEntries(VIEWS.map(view => [view, { L: IDENTITY, R: IDENTITY }])),
        item: IDENTITY,
        rest: Object.fromEntries(VIEWS.map(view => [view, { L: IDENTITY, R: IDENTITY }])),
        tracks: {},
      },
    }],
    [stablePackKey(topNode.ref), {
      schemaVersion: 1,
      slot: 'Top', style: 'A', sourceDirections: ['F', 'B', 'S'], views: top.views,
      viewSprites: { Body: { F: 'Top|A|F', B: 'Top|A|B', S: 'Top|A|S', L: 'Top|A|L', R: 'Top|A|R' } },
      colorSetRefs: [], linkedParts: [{ slot: 'Arm', style: 'B', ref: arm.node.ref }, { slot: 'Leg', style: 'C', ref: leg.node.ref }],
      topArms: { sleeve: { slot: 'Arm', style: 'B' }, forearm: { slot: 'Leg', style: 'C' }, limbColor: '#112233' },
    }],
    [stablePackKey(arm.node.ref), {
      schemaVersion: 1, slot: 'Arm', style: 'B', views: arm.views, viewSprites: { 'Arm|B|18': { L: 'Arm|B|R', R: 'Arm|B|L' } }, topArms: {},
    }],
    [stablePackKey(leg.node.ref), {
      schemaVersion: 1, slot: 'Leg', style: 'C', views: leg.views, viewSprites: { 'Leg|C|20': { L: 'Leg|C|R', R: 'Leg|C|L' } }, topArms: {},
    }],
    [stablePackKey(held.ref), {
      schemaVersion: 1, sourceId: '1', name: 'Phone', ppu: 32, viewmap: { F: 'F', B: 'B', S: 'S' },
      views: Object.fromEntries([
        ['F', { img: 'phone-f', assetId: heldAssetF.assetId, offset: [0, 0], w: 1, h: 1, rw: 1, rh: 1, ox: 0, oy: 0, px: 0, py: 0 }],
        ['L', { img: 'phone-l', assetId: heldAssetL.assetId, offset: [0, 0], w: 1, h: 1, rw: 1, rh: 1, ox: 0, oy: 0, px: 0, py: 0 }],
      ]),
      events: {}, seed: {}, pre: {},
    }],
    [stablePackKey(action.ref), {
      schemaVersion: 1, familyId: 'wave', name: 'Wave',
      entries: [
        { familyId: 'wave', phase: 'Loop', direction: 'F', clip: frontRef },
        { familyId: 'wave', phase: 'Loop', direction: 'L', clip: sideRef },
        { familyId: 'wave', phase: 'Loop', direction: 'R', clip: sideRef },
      ],
    }],
  ]);
  const documents: Record<string, AvatarClipDocument> = {
    [frontRef.digest]: { schemaVersion: 1, name: frontRef.name, sourceView: 'F', duration: 1, fps: 12, loop: true, animation: { v: 'F', d: 1, f: [pose(0.1)] } },
    [sideRef.digest]: {
      schemaVersion: 1, name: sideRef.name, sourceView: 'S', duration: 1, fps: 12, loop: true,
      animation: { v: 'S', d: 1, f: [pose(0.2)] },
      heldTracks: { WaveSide: { F: { R: { g: { f: [0, 1] } } }, B: {}, S: {} } },
    },
  };
  const selection: AvatarSelection = {
    format: 'aa-avatar', version: 1, root: root.ref,
    slots: { Top: top.assets[0] }, colors: {}, action: action.ref, graphRevision: GRAPH_REVISION,
  };
  return {
    top, rig, action, documents,
    options: { nodes, selection, graphRevision: GRAPH_REVISION, metadata, loadClip: async key => documents[key] },
  };
}

async function rejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, error => error instanceof AvatarContractError && error.code === code);
}

test('loads installed Expression outfits into the mesh library without exposing them as slots', async () => {
  const { options } = fixture();
  const expression = outfit('Expression', 'Eyes_Closed');
  const root = options.nodes.find(candidate => candidate.manifest.type === 'default-look');
  assert.ok(root);
  root.manifest.dependencies.push({ packageId: expression.node.ref.packageId, range: expression.node.ref.version });
  options.nodes = [...options.nodes, expression.node];
  const metadata = new Map(options.metadata);
  metadata.set(stablePackKey(expression.node.ref), {
    schemaVersion: 1,
    slot: 'Expression',
    style: 'Eyes_Closed',
    views: expression.views,
    viewSprites: {},
    topArms: {},
  });
  options.metadata = metadata;
  const dataset = await assembleRuntimeDataset(options);
  assert.equal(dataset.library['Expression|Eyes_Closed|F'].asset?.assetId, 'expression-eyes_closed-f');
  assert.equal(dataset.library['Expression|Eyes_Closed|S'].asset?.assetId, 'expression-eyes_closed-s');
  assert.equal(dataset.catalog!.Expression, undefined);

  const blink = outfit('Eyes', 'Closed1');
  root.manifest.dependencies.push({ packageId: blink.node.ref.packageId, range: blink.node.ref.version });
  options.nodes = [...options.nodes, blink.node];
  const nextMetadata = new Map(options.metadata);
  nextMetadata.set(stablePackKey(blink.node.ref), {
    schemaVersion: 1,
    slot: 'Eyes',
    style: 'Closed1',
    views: blink.views,
    viewSprites: {},
    topArms: {},
  });
  options.metadata = nextMetadata;
  const withBlink = await assembleRuntimeDataset(options);
  assert.equal(withBlink.library['Eyes|Closed1|F'].asset?.assetId, 'eyes-closed1-f');
  assert.equal(withBlink.catalog!.Eyes, undefined);
});

test('loads rig defaults for restore-default slots without reviving parts whose clear card means none', async () => {
  const { options, rig } = fixture();
  const root = options.nodes.find(candidate => candidate.manifest.type === 'default-look');
  assert.ok(root);
  const rigMetadata = options.metadata.get(stablePackKey(rig.ref)) as { defaults: { sel: Record<string, string> } };
  rigMetadata.defaults.sel.Eyes = 'Round_Almond';
  rigMetadata.defaults.sel.Hair = 'Straight_Long';
  const sidecars = [
    { outfit: outfit('Eyes', 'Round_Almond'), slot: 'Eyes', style: 'Round_Almond' },
    { outfit: outfit('Eyes', 'Almond'), slot: 'Eyes', style: 'Almond' },
    { outfit: outfit('Hair', 'Straight_Long'), slot: 'Hair', style: 'Straight_Long' },
  ];
  const metadata = new Map(options.metadata);
  for (const sidecar of sidecars) {
    root.manifest.dependencies.push({ packageId: sidecar.outfit.node.ref.packageId, range: sidecar.outfit.node.ref.version });
    metadata.set(stablePackKey(sidecar.outfit.node.ref), {
      schemaVersion: 1,
      slot: sidecar.slot,
      style: sidecar.style,
      views: sidecar.outfit.views,
      viewSprites: {},
      topArms: {},
    });
  }
  options.nodes = [...options.nodes, ...sidecars.map(sidecar => sidecar.outfit.node)];
  options.metadata = metadata;

  const dataset = await assembleRuntimeDataset(options);
  assert.ok(dataset.library['Eyes|Round_Almond|F'], 'the unselected rig default must stay renderable');
  assert.equal(dataset.library['Eyes|Almond|F'], undefined, 'non-default styles stay unloaded');
  assert.equal(dataset.library['Hair|Straight_Long|F'], undefined, 'clearable-as-none slots keep no default mesh');
  assert.equal(dataset.catalog!.Eyes, undefined);
  assert.equal(dataset.catalog!.Hair, undefined);
});

test('assembles selected slots, linked top-arm meshes, held assets, and normalized clips without mutating inputs', async () => {
  const { options, documents } = fixture();
  const before = structuredClone({ nodes: options.nodes, selection: options.selection, metadata: options.metadata, documents });
  const loads: string[] = [];
  options.loadClip = async key => {
    loads.push(key);
    return documents[key];
  };
  const dataset = await assembleRuntimeDataset(options);

  assert.equal(dataset.graphRevision, GRAPH_REVISION);
  assert.deepEqual(Object.keys(dataset.catalog!), ['Top']);
  assert.equal(dataset.catalog!.Top.A.F, 'Top|A|F');
  assert.equal(dataset.library['Top|A|F'].asset?.assetId, 'top-a-f');
  assert.equal(dataset.library['Top|A|F'].maskAsset?.assetId, 'top-a-mask');
  assert.ok(dataset.library['Arm|B|F']);
  assert.ok(dataset.library['Leg|C|F']);
  assert.equal(dataset.viewSprites!['Arm|B|18'].L, 'Arm|B|R');
  assert.equal(dataset.topArms!.A.sleeve?.style, 'B');
  assert.equal(dataset.held!.items['1'].dirs.F?.asset?.assetId, 'phone-f');
  assert.equal(dataset.held!.items['1'].dirs.L?.asset?.assetId, 'phone-l');
  assert.deepEqual(dataset.held!.events.WaveSide, [[0.25, 'R', 1]]);
  assert.deepEqual(dataset.held!.tracks!.WaveSide.F.R?.g, { f: [0, 1] });
  assert.deepEqual(Object.keys(dataset.rig), ['F', 'B', 'S']);
  assert.equal(dataset.rig.F[0].pair, true);
  assert.equal(dataset.rig.B[4].slot, '');
  assert.deepEqual(dataset.animation.actions![0].clips.map(clip => clip.dir), ['F', 'S']);
  assert.equal(loads.length, 2, 'L/R entries share one digest-keyed load');
  assert.equal(new Set(loads).size, 2);

  const state = new AvatarActionState(dataset);
  state.setDirection('R');
  state.select('Wave', 'Loop');
  assert.equal(state.snapshot.view, 'S');
  assert.equal(state.snapshot.clipName, 'WaveSide');
  assert.deepEqual(heldItemState(dataset.held!, 'WaveSide', 0.25, 'F'), { L: 0, R: 1 });
  const sleeve = resolveNode(dataset, dataset.rig.F[1], { direction: 'F', slots: { Top: 'A' } });
  const forearm = resolveNode(dataset, dataset.rig.F[2], { direction: 'F', slots: { Top: 'A' } });
  assert.equal(sleeve?.key, 'Arm|B|F');
  assert.equal(sleeve?.source, 'top-arms');
  assert.equal(forearm?.key, 'Leg|C|F');
  assert.deepEqual({ nodes: options.nodes, selection: options.selection, metadata: options.metadata, documents }, before);
});

test('assembles every installed action family without phase collisions and loads shared clip digests once', async () => {
  const { options, documents, action } = fixture();
  const waveMetadata = options.metadata.get(stablePackKey(action.ref)) as {
    familyId: string;
    name: string;
    entries: Array<{ familyId: string; phase: string; direction: string; clip: ClipRef }>;
  };
  const walkMetadata = structuredClone(waveMetadata);
  walkMetadata.familyId = 'walk';
  walkMetadata.name = 'Walk';
  for (const entry of walkMetadata.entries) entry.familyId = 'walk';
  const backEntry = {
    familyId: 'walk', phase: 'Loop', direction: 'B',
    clip: { ...walkMetadata.entries[0].clip, digest: digest('3'), name: 'WalkBack' },
  };
  walkMetadata.entries.push(backEntry);
  const walk = node('action-family', 'walk', [], [], [], {
    ...action.manifest.externalBlobs,
    [`shared-clips/${backEntry.clip.digest.slice(7)}.clip.json`]: backEntry.clip.digest,
  });
  documents[backEntry.clip.digest] = {
    schemaVersion: 1, name: backEntry.clip.name, sourceView: 'B', duration: 1, fps: 12, loop: true,
    animation: { v: 'B', d: 1, f: [pose(0.3)] },
  };
  options.nodes = [...options.nodes, walk];
  options.nodes[0].manifest.dependencies.push(
    { packageId: action.ref.packageId, range: action.ref.version },
    { packageId: walk.ref.packageId, range: walk.ref.version },
  );
  options.metadata = new Map([...options.metadata, [stablePackKey(walk.ref), walkMetadata]]);
  const loads: string[] = [];
  options.loadClip = async key => {
    loads.push(key);
    return documents[key];
  };

  const dataset = await assembleRuntimeDataset(options);
  assert.deepEqual(dataset.animation.actions!.map(action => action.name), ['Wave', 'Walk']);
  const walkClips = dataset.animation.actions![1].clips;
  assert.deepEqual(walkClips.map(clip => `${clip.phase}/${clip.dir}`), ['Loop/F', 'Loop/S', 'Loop/B']);
  assert.deepEqual(walkClips.slice(0, 2).map(clip => clip.name), ['WaveFront', 'WaveSide']);
  assert.equal(canonicalJson(dataset.animation.clips!.WaveFront), canonicalJson(documents[digest('1')].animation));
  assert.equal(loads.length, 3, 'action families share identical clip digest loads');
  assert.equal(new Set(loads).size, 3);

  const state = new AvatarActionState(dataset);
  state.select('Walk', 'Loop');
  state.setDirection('B');
  assert.equal(state.snapshot.clipName, 'WalkBack');
  state.setDirection('R');
  assert.equal(state.snapshot.clipName, 'WaveSide');
});

test('does not load action metadata or clips when no action is selected', async () => {
  const { options, action } = fixture();
  options.nodes = options.nodes.filter(entry => entry !== action);
  options.metadata = new Map([...options.metadata].filter(([key]) => key !== stablePackKey(action.ref)));
  delete options.selection.action;
  options.loadClip = async () => { throw new Error('must not load'); };
  const dataset = await assembleRuntimeDataset(options);
  assert.equal(dataset.animation.actions, undefined);
  assert.equal(dataset.animation.clips, undefined);
});

test('rejects stale graph revisions and foreign or absent selected assets', async () => {
  const stale = fixture();
  stale.options.graphRevision = digest('f');
  await rejectsCode(assembleRuntimeDataset(stale.options), AVATAR_ERROR_CODES.GRAPH_MISMATCH);

  const foreign = fixture();
  foreign.options.selection.slots.Top = { ...foreign.options.selection.slots.Top, revision: digest('e') };
  await rejectsCode(assembleRuntimeDataset(foreign.options), AVATAR_ERROR_CODES.INVALID_REFERENCE);

  const absent = fixture();
  absent.options.selection.slots.Top = { ...absent.options.selection.slots.Top, assetId: 'absent', pixelDigest: digest('d') };
  await rejectsCode(assembleRuntimeDataset(absent.options), AVATAR_ERROR_CODES.INVALID_REFERENCE);

  const foreignAction = fixture();
  foreignAction.options.selection.action = { ...foreignAction.options.selection.action!, revision: digest('c') };
  await rejectsCode(assembleRuntimeDataset(foreignAction.options), AVATAR_ERROR_CODES.INVALID_REFERENCE);

  const absentAction = fixture();
  absentAction.options.nodes = absentAction.options.nodes.filter(entry => entry !== absentAction.action);
  await rejectsCode(assembleRuntimeDataset(absentAction.options), AVATAR_ERROR_CODES.INVALID_REFERENCE);
});

test('fails closed for missing rig metadata, selected mesh views, and mask assets', async () => {
  const missingRig = fixture();
  missingRig.options.metadata = new Map([...missingRig.options.metadata].filter(([key]) => key !== stablePackKey(missingRig.rig.ref)));
  await rejectsCode(assembleRuntimeDataset(missingRig.options), AVATAR_ERROR_CODES.NOT_FOUND);

  const missingMesh = fixture();
  const topMetadata = missingMesh.options.metadata.get(stablePackKey(missingMesh.top.node.ref)) as { views: Record<string, unknown> };
  delete topMetadata.views.F;
  await rejectsCode(assembleRuntimeDataset(missingMesh.options), AVATAR_ERROR_CODES.INVALID_REFERENCE);

  const missingMask = fixture();
  const maskMetadata = missingMask.options.metadata.get(stablePackKey(missingMask.top.node.ref)) as { views: { F: { mesh: Record<string, unknown> } } };
  delete maskMetadata.views.F.mesh.maskAssetId;
  await rejectsCode(assembleRuntimeDataset(missingMask.options), AVATAR_ERROR_CODES.INVALID_SCHEMA);
});

test('rejects missing, inconsistent, and corrupt selected clip blobs', async () => {
  const missing = fixture();
  missing.options.loadClip = async () => { throw new Error('offline'); };
  await rejectsCode(assembleRuntimeDataset(missing.options), AVATAR_ERROR_CODES.NOT_FOUND);

  const inconsistent = fixture();
  inconsistent.documents[digest('1')].duration = 2;
  await rejectsCode(assembleRuntimeDataset(inconsistent.options), AVATAR_ERROR_CODES.GRAPH_MISMATCH);

  const corrupt = fixture();
  corrupt.documents[digest('2')].animation.f = ['AA=='];
  await rejectsCode(assembleRuntimeDataset(corrupt.options), AVATAR_ERROR_CODES.INVALID_SCHEMA);
});

test('rejects dependency cycles and unreachable foreign nodes while allowing omitted optional dependencies', async () => {
  const cycle = fixture();
  cycle.rig.manifest.dependencies.push({ packageId: cycle.options.selection.root.packageId, range: '1.0.0' });
  await rejectsCode(assembleRuntimeDataset(cycle.options), AVATAR_ERROR_CODES.GRAPH_MISMATCH);

  const foreign = fixture();
  foreign.options.nodes = [...foreign.options.nodes, node('outfit', 'foreign')];
  await rejectsCode(assembleRuntimeDataset(foreign.options), AVATAR_ERROR_CODES.GRAPH_MISMATCH);

  const optional = fixture();
  optional.options.nodes[0].manifest.dependencies.push({ packageId: 'aa:test/outfit/omitted', range: '^1.0.0', optional: true });
  await assembleRuntimeDataset(optional.options);
});

test('rejects foreign linked parts and held events that reference missing items', async () => {
  const linked = fixture();
  const metadata = linked.options.metadata.get(stablePackKey(linked.top.node.ref)) as { linkedParts: Array<{ ref: PackRef }> };
  metadata.linkedParts[0].ref = { ...metadata.linkedParts[0].ref, revision: digest('9') };
  await rejectsCode(assembleRuntimeDataset(linked.options), AVATAR_ERROR_CODES.INVALID_REFERENCE);

  const held = fixture();
  const rigMetadata = held.options.metadata.get(stablePackKey(held.rig.ref)) as { held: { events: { WaveSide: Array<[number, string, number]> } } };
  rigMetadata.held.events.WaveSide = [[0.25, 'R', 2]];
  await rejectsCode(assembleRuntimeDataset(held.options), AVATAR_ERROR_CODES.INVALID_REFERENCE);
});

async function installedFixture() {
  const { options, documents, action } = fixture();
  const metadata = new Map(options.metadata);
  const encoder = new TextEncoder();
  const clips = new Map<string, Uint8Array>();
  for (const document of Object.values(documents)) {
    const bytes = encoder.encode(JSON.stringify(document));
    clips.set(`sha256:${sha256Hex(bytes)}`, bytes);
  }
  const clipDigests = [...clips.keys()];
  const actionMetadata = structuredClone(metadata.get(stablePackKey(action.ref))) as {
    entries: Array<{ clip: { digest: string } }>;
  };
  actionMetadata.entries[0].clip.digest = clipDigests[0];
  actionMetadata.entries[1].clip.digest = clipDigests[1];
  actionMetadata.entries[2].clip.digest = clipDigests[1];
  metadata.set(stablePackKey(action.ref), actionMetadata);
  const blobs = new Map<string, Uint8Array>(clips);
  const nodes = options.nodes.map(node => {
    const document = structuredClone(metadata.get(stablePackKey(node.ref)) ?? {});
    if (node.manifest.type === 'action-family') {
      node.manifest.externalBlobs = Object.fromEntries(clipDigests.map(digest => [`shared-clips/${digest.slice(7)}.clip.json`, digest]));
    }
    const bytes = encoder.encode(JSON.stringify(document));
    const digest = `sha256:${sha256Hex(bytes)}`;
    blobs.set(digest, bytes);
    return {
      ...node,
      manifest: {
        ...node.manifest,
        externalBlobs: { ...node.manifest.externalBlobs, [`metadata/${digest.slice(7)}.json`]: digest },
      },
    };
  });
  const selection = {
    ...options.selection,
    secondaryColors: { Top: '#334455' },
    graphRevision: avatarGraphRevision(nodes.map(node => node.ref)),
  };
  const source = {
    loadGraph: async () => nodes,
    readBlob: async (digest: string) => blobs.get(digest),
  };
  return { source, nodes, selection };
}

test('installed avatar preparation verifies graph, metadata and clips before creating renderer inputs', async () => {
  const { source, selection } = await installedFixture();
  const prepared = await prepareInstalledAvatar(source, selection);
  assert.equal(prepared.dataset.graphRevision, selection.graphRevision);
  assert.equal(prepared.graph.graphRevision, selection.graphRevision);
  assert.deepEqual(prepared.graph.packs.map(pack => stablePackKey(pack)), [...prepared.graph.packs].sort().map(pack => stablePackKey(pack)));
  assert.deepEqual(prepared.look.slots, { Top: 'A' });
  assert.deepEqual(prepared.look.secondaryColors, { Top: '#334455' });
  assert.equal(prepared.look.direction, 'F');
  assert.ok(prepared.textureLoader);
  assert.ok(prepared.dataset.library['Top|A|F']);
});

test('installed avatar preparation rejects stale graph revisions before reading content', async () => {
  const { source, selection } = await installedFixture();
  let reads = 0;
  await rejectsCode(prepareInstalledAvatar({
    loadGraph: source.loadGraph,
    readBlob: async digest => { reads++; return source.readBlob(digest); },
  }, { ...selection, graphRevision: digest('0') }), AVATAR_ERROR_CODES.GRAPH_MISMATCH);
  assert.equal(reads, 0);
});

test('installed avatar preparation rejects two versions of the same package before reading content', async () => {
  const { source, nodes, selection } = await installedFixture();
  const first = structuredClone(nodes[0]);
  first.ref = { ...first.ref, version: '9.9.9' };
  first.manifest = { ...first.manifest, package: first.ref };
  const conflicting = [...nodes, first];
  let reads = 0;
  await rejectsCode(prepareInstalledAvatar({
    loadGraph: async () => conflicting,
    readBlob: async blobDigest => { reads++; return source.readBlob(blobDigest); },
  }, { ...selection, graphRevision: avatarGraphRevision(conflicting.map(node => node.ref)) }), AVATAR_ERROR_CODES.GRAPH_MISMATCH);
  assert.equal(reads, 0);
});

test('installed avatar preparation rejects missing or misaddressed metadata', async () => {
  const missing = await installedFixture();
  await rejectsCode(prepareInstalledAvatar({
    loadGraph: missing.source.loadGraph,
    readBlob: async () => undefined,
  }, missing.selection), AVATAR_ERROR_CODES.NOT_FOUND);

  const misaddressed = await installedFixture();
  const rig = misaddressed.nodes.find(node => node.manifest.type === 'core-rig')!;
  const [path, digest] = Object.entries(rig.manifest.externalBlobs).find(([key]) => key.startsWith('metadata/'))!;
  delete rig.manifest.externalBlobs[path];
  rig.manifest.externalBlobs[`metadata/${'0'.repeat(64)}.json`] = digest;
  await rejectsCode(prepareInstalledAvatar(misaddressed.source, misaddressed.selection), AVATAR_ERROR_CODES.INVALID_DIGEST);
});

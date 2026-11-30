import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { stableAssetKey, stablePackKey, validateAvatarSelection } from 'aa-avatar-contracts';
import type { AssetRef, AvatarSelection, DependencyNode, PackManifest, PackRef } from 'aa-avatar-contracts';
import {
  AVATAR_EDITOR_DIRECTIONS,
  avatarEditorColorFields,
  avatarEditorColorKeys,
  avatarEditorColorPalette,
  createSaveModel,
  deriveAvatarEditorModel,
  directionForPreviewKey,
  getAvatarSaveReadiness,
  removeAvatarStyle,
  resetAvatarColor,
  resetAvatarColorChannel,
  selectAvatarAction,
  selectAvatarStyle,
  setAvatarColor,
  setAvatarColorChannel,
  stepAvatarDirection,
} from '../src/logic';
import type { AvatarEditorCatalog } from '../src/types';

const revision = `sha256:${'1'.repeat(64)}`;
const graphRevision = `sha256:${'5'.repeat(64)}`;
const signature = { algorithm: 'ed25519' as const, keyId: 'test-2026', value: `${'A'.repeat(86)}==` };

function ref(packageId: string): PackRef {
  return { packageId, version: '1.0.0', revision };
}

function asset(pack: PackRef, assetId: string, seed: string): AssetRef {
  return {
    ...pack,
    assetId,
    pixelDigest: `sha256:${seed.repeat(64)}`,
    variants: [
      { mediaType: 'image/webp', digest: `sha256:${'3'.repeat(64)}`, bytes: 1024 },
      { mediaType: 'image/png', digest: `sha256:${'4'.repeat(64)}`, bytes: 2048 },
    ],
  };
}

function node(pack: PackRef, type: PackManifest['type'], options: {
  socket?: string;
  mask?: string;
  assets?: AssetRef[];
  links?: PackManifest['links'];
  depth?: number;
} = {}): DependencyNode {
  return {
    ref: pack,
    depth: options.depth ?? 1,
    manifest: {
      schemaVersion: 1,
      package: pack,
      type,
      publisher: { id: 'ai00' },
      compatibility: { rig: 'rig-64', ...(options.socket ? { socket: options.socket } : {}), ...(options.mask ? { mask: options.mask } : {}) },
      dependencies: [],
      assets: options.assets ?? [],
      externalBlobs: {},
      links: options.links ?? [],
      signature,
    },
  };
}

const root = ref('aa:ai00/core-rig/test');
const top = ref('aa:ai00/outfit/top');
const bottoms = ref('aa:ai00/outfit/bottoms');
const topAsset = asset(top, 'top-asset', 'a');
const bottomsAsset = asset(bottoms, 'bottoms-asset', 'b');
const idle = ref('aa:ai00/action-family/idle');
const rootNode = node(root, 'core-rig', { depth: 0 });
const topNode = node(top, 'outfit', {
  socket: 'top',
  assets: [topAsset],
  links: [{ relation: 'linked-part', packageId: bottoms.packageId, range: '^1.0.0' }],
});
const bottomsNode = node(bottoms, 'outfit', { socket: 'bottoms', assets: [bottomsAsset] });
const actionNode = node(idle, 'action-family');

function catalog(nodes: DependencyNode[] = [rootNode, topNode, bottomsNode, actionNode], installedPackageIds?: string[]): AvatarEditorCatalog {
  return { graphRevision, nodes, installedPackageIds };
}

function selection(slots: AvatarSelection['slots'] = {}): AvatarSelection {
  return { format: 'aa-avatar', version: 1, root, slots, colors: {}, graphRevision };
}

describe('linked outfits', () => {
  test('selecting one linked part atomically selects every required slot', () => {
    const model = createSaveModel(catalog());
    assert.equal(validateAvatarSelection(selection({ top: topAsset, bottoms: bottomsAsset })).ok, true);
    const result = selectAvatarStyle(selection(), model, stableAssetKey(topAsset));
    assert.equal(result.errors.length, 0, result.errors.join('\n'));
    assert.ok(result.selection);
    assert.equal(stableAssetKey(result.selection.slots.top), stableAssetKey(topAsset));
    assert.equal(stableAssetKey(result.selection.slots.bottoms), stableAssetKey(bottomsAsset));
    assert.equal(getAvatarSaveReadiness(result.selection, model).ready, true);
  });

  test('rig-authored case-sensitive slots remain valid and editable', () => {
    const upperArm = node(ref('aa:ai00/outfit/upper-arm'), 'outfit', {
      socket: 'UpperArm', assets: [asset(ref('aa:ai00/outfit/upper-arm'), 'upper-arm-front', '7')],
    });
    const model = createSaveModel(catalog([rootNode, upperArm]));
    const selected = selection({ UpperArm: upperArm.manifest.assets[0] });
    assert.equal(model.errors.length, 0, model.errors.join('\n'));
    assert.equal(model.styles[0]?.installed, true);
    assert.equal(getAvatarSaveReadiness(selected, model).ready, true);
  });

  test('clearing head, eyes and mouth restores rig defaults without blocking save', () => {
    const head = ref('aa:ai00/outfit/head');
    const eyes = ref('aa:ai00/outfit/eyes');
    const mouth = ref('aa:ai00/outfit/mouth');
    const headNode = node(head, 'outfit', { socket: 'Head', assets: [asset(head, 'head-round1', '8')] });
    const eyesNode = node(eyes, 'outfit', { socket: 'Eyes', assets: [asset(eyes, 'eyes-round-almond', '9')] });
    const mouthNode = node(mouth, 'outfit', { socket: 'Mouth', assets: [asset(mouth, 'mouth-small-smile', 'b')] });
    const model = createSaveModel(catalog([rootNode, headNode, eyesNode, mouthNode]));
    assert.equal(model.errors.length, 0, model.errors.join('\n'));
    let current = selection({
      Head: headNode.manifest.assets[0],
      Eyes: eyesNode.manifest.assets[0],
      Mouth: mouthNode.manifest.assets[0],
    });
    assert.equal(getAvatarSaveReadiness(current, model).ready, true);
    for (const slot of ['Head', 'Eyes', 'Mouth'] as const) {
      const style = model.styles.find(candidate => candidate.slot === slot);
      assert.ok(style, `missing ${slot} style`);
      const result = removeAvatarStyle(current, model, style.groupId);
      assert.equal(result.errors.length, 0, result.errors.join('\n'));
      assert.ok(result.selection);
      current = result.selection;
      assert.equal(current.slots[slot], undefined);
      assert.equal(getAvatarSaveReadiness(current, model).ready, true);
    }
  });

  test('directional and mask assets collapse into one primary style option', () => {
    const front = asset(top, 'top-front', 'a');
    const mask = asset(top, 'top-mask', 'e');
    const back = asset(top, 'top-back', 'f');
    const directional = node(top, 'outfit', { socket: 'top', assets: [front, mask, back] });
    const model = createSaveModel(catalog([rootNode, directional]));
    assert.equal(model.errors.length, 0, model.errors.join('\n'));
    assert.equal(model.styles.length, 1);
    assert.equal(model.styles[0]?.id, stableAssetKey(front));
    assert.equal(model.styles[0]?.installed, true);
    assert.equal(getAvatarSaveReadiness(selection({ top: front }), model).ready, true);
  });

  test('held items do not require an outfit style and remain selectable', () => {
    const held = ref('aa:ai00/held-item/writing-pen');
    const heldAsset = asset(held, 'writing-pen-front', 'c');
    const heldNode = node(held, 'held-item', { socket: 'Held', assets: [heldAsset] });
    const model = createSaveModel({
      ...catalog([rootNode, heldNode]),
      packMetadata: { [stablePackKey(held)]: { name: 'Writing Pen' } },
    });
    assert.equal(model.errors.length, 0, model.errors.join('\n'));
    const option = model.styles.find((style) => style.id === stableAssetKey(heldAsset));
    assert.equal(option?.installed, true);
    const result = selectAvatarStyle(selection(), model, stableAssetKey(heldAsset));
    assert.ok(result.selection);
    assert.equal(getAvatarSaveReadiness(result.selection, model).ready, true);
  });

  test('outfit metadata still requires an authored style', () => {
    const model = createSaveModel({
      ...catalog([rootNode, topNode]),
      packMetadata: { [stablePackKey(top)]: { name: 'Top' } },
    });
    assert.ok(model.errors.some((error) => error.includes('no valid outfit style for top')));
    assert.equal(model.styles.find((style) => style.id === stableAssetKey(topAsset))?.installed, false);
  });

  test('display names use authored presets instead of internal asset identifiers', () => {
    const arm = ref('aa:ai00/outfit/arm-a-c601728d57f8');
    const armAsset = asset(arm, 'mesh-assets-sprites-arm-a-f-7662-png-27fd1d6c8c33', 'a');
    const walk = ref('aa:ai00/action-family/walk-loop-08ee52ae125a');
    const model = createSaveModel(catalog([
      rootNode,
      node(arm, 'outfit', { socket: 'Arm', assets: [armAsset] }),
      node(walk, 'action-family'),
    ]));
    assert.equal(model.styles[0]?.name, 'Arm · A');
    assert.equal(model.actions[0]?.name, 'Walk loop');
  });

  test('partial linked outfits and partial removal are rejected', () => {
    const model = createSaveModel(catalog());
    const partial = selection({ top: topAsset });
    assert.equal(getAvatarSaveReadiness(partial, model).ready, false);
    const groupId = model.styles.find((style) => style.id === stableAssetKey(topAsset))?.groupId;
    assert.ok(groupId);
    const removal = removeAvatarStyle(selection({ top: topAsset }), model, groupId);
    assert.equal(removal.selection, undefined);
    assert.ok(removal.errors.length > 0);
    const completeRemoval = removeAvatarStyle(selection({ top: topAsset, bottoms: bottomsAsset }), model, groupId);
    assert.deepEqual(completeRemoval.selection?.slots, {});
    assert.equal(completeRemoval.errors.length, 0);
  });

  test('incoming linked-part edges join the same atomic outfit', () => {
    const reverseTop = node(top, 'outfit', { socket: 'top', assets: [topAsset] });
    const reverseBottoms = node(bottoms, 'outfit', {
      socket: 'bottoms',
      assets: [bottomsAsset],
      links: [{ relation: 'linked-part', packageId: top.packageId, range: '^1.0.0' }],
    });
    const model = createSaveModel(catalog([rootNode, reverseTop, reverseBottoms]));
    const result = selectAvatarStyle(selection(), model, stableAssetKey(topAsset));
    assert.ok(result.selection);
    assert.deepEqual(Object.keys(result.selection.slots).sort(), ['bottoms', 'top']);
    assert.equal(getAvatarSaveReadiness(result.selection, model).ready, true);
  });

  test('missing linked packages produce install-required options', () => {
    const model = createSaveModel(catalog([rootNode, topNode], [top.packageId]));
    const option = model.styles.find((style) => style.id === stableAssetKey(topAsset));
    assert.equal(option?.installed, false);
    assert.deepEqual(option?.missingPackageIds, [bottoms.packageId]);
    assert.equal(selectAvatarStyle(selection(), model, stableAssetKey(topAsset)).selection, undefined);
  });
});

describe('mutual exclusion and save readiness', () => {
  const hat = ref('aa:ai00/outfit/hat');
  const hair = ref('aa:ai00/outfit/hair');
  const hatAsset = asset(hat, 'hat-asset', 'c');
  const hairAsset = asset(hair, 'hair-asset', 'd');
  const nodes = [
    rootNode,
    node(hat, 'outfit', { socket: 'hat', mask: 'Head', assets: [hatAsset] }),
    node(hair, 'outfit', { socket: 'hair', mask: 'Head', assets: [hairAsset] }),
  ];

  test('conflicting masks reject selection and crafted saves', () => {
    const model = createSaveModel(catalog(nodes));
    const first = selectAvatarStyle(selection(), model, stableAssetKey(hatAsset));
    assert.ok(first.selection);
    const conflict = selectAvatarStyle(first.selection, model, stableAssetKey(hairAsset));
    assert.equal(conflict.selection, undefined);
    assert.ok(conflict.errors.some((error) => error.includes('Mutual exclusion')));
    const readiness = getAvatarSaveReadiness(selection({ hat: hatAsset, hair: hairAsset }), model);
    assert.equal(readiness.ready, false);
    assert.ok(readiness.errors.some((error) => error.includes('Mutual exclusion')));
  });

  test('legacy values and invalid catalog refs are rejected through contracts', () => {
    const model = createSaveModel(catalog(nodes));
    const legacy = getAvatarSaveReadiness({ parts: { clothes: 'styled' }, colors: {} }, model);
    assert.equal(legacy.ready, false);
    assert.ok(legacy.errors.some((error) => error.includes('legacy avatar')));
    const invalid = { ...hatAsset, revision: `sha256:${'9'.repeat(64)}` };
    const readiness = getAvatarSaveReadiness(selection({ hat: invalid }), model);
    assert.equal(readiness.ready, false);
    assert.ok(readiness.errors.some((error) => error.includes('absent from this catalog')));
    const invalidSocket = createSaveModel(catalog([
      rootNode,
      node(hat, 'outfit', { socket: 'invalid slot', mask: 'head', assets: [hatAsset] }),
    ]));
    assert.ok(invalidSocket.errors.some((error) => error.includes('compatibility.socket')));
    assert.equal(invalidSocket.styles.length, 0);
    assert.equal(selectAvatarStyle(selection(), invalidSocket, stableAssetKey(hatAsset)).selection, undefined);
  });

  test('installation, action, root and graph mismatches block saving', () => {
    const installed = createSaveModel(catalog(nodes, nodes.map((entry) => entry.ref.packageId)));
    assert.equal(getAvatarSaveReadiness(selection({ hat: hatAsset }), installed).ready, true);
    const missing = createSaveModel(catalog(nodes, [root.packageId, hair.packageId]));
    assert.equal(getAvatarSaveReadiness(selection({ hat: hatAsset }), missing).ready, false);
    const model = createSaveModel(catalog());
    assert.equal(getAvatarSaveReadiness({ ...selection(), graphRevision: `sha256:${'8'.repeat(64)}` }, model).ready, false);
    assert.equal(getAvatarSaveReadiness({ ...selection(), root: top }, model).ready, false);
    assert.equal(getAvatarSaveReadiness({ ...selection(), action: top }, model).ready, false);
    const rootless = createSaveModel(catalog([topNode, bottomsNode, actionNode]));
    assert.equal(getAvatarSaveReadiness(selection(), rootless).ready, false);
    const action = selectAvatarAction(selection(), model, stablePackKey(idle));
    assert.ok(action.selection);
    assert.equal(getAvatarSaveReadiness(action.selection, model).ready, true);
  });

  test('colors only commit contract-valid values', () => {
    const model = createSaveModel(catalog());
    assert.equal(setAvatarColor(selection(), model, 'cloth', '#abcdef').selection, undefined);
    const changed = setAvatarColor(selection(), model, 'cloth', '#ABCDEF');
    assert.equal(changed.selection?.colors.cloth, '#ABCDEF');
    assert.equal(changed.errors.length, 0);
  });

  test('preset palettes follow source dye groups and contain only valid persisted colors', () => {
    assert.deepEqual(avatarEditorColorPalette('Arm'), avatarEditorColorPalette('Leg'));
    assert.deepEqual(avatarEditorColorPalette('Hair'), avatarEditorColorPalette('FacialHair'));
    assert.deepEqual(avatarEditorColorPalette('Mouth'), avatarEditorColorPalette('Blush'));
    assert.equal(avatarEditorColorPalette('Top'), avatarEditorColorPalette('Bottom'));
    assert.equal(avatarEditorColorPalette('Top')[0], '#E8534F');
    assert.equal(avatarEditorColorPalette('Arm')[0], '#F6D9C0');
    for (const key of ['Arm', 'Hair', 'Eyes', 'Mouth', 'Top', 'Bottom', 'Shoes']) {
      const palette = avatarEditorColorPalette(key);
      assert.ok(palette.length > 0);
      assert.equal(new Set(palette).size, palette.length);
      assert.ok(palette.every(color => /^#[0-9A-F]{6}$/.test(color)));
    }
  });

  test('default color button clears only its own override', () => {
    const model = createSaveModel(catalog());
    const changed = setAvatarColor(selection(), model, 'Arm', '#EBD0BD');
    assert.ok(changed.selection);
    const withHair = setAvatarColor(changed.selection, model, 'Hair', '#2B2B33');
    assert.ok(withHair.selection);
    const reset = resetAvatarColor(withHair.selection, model, 'Arm');
    assert.equal(reset.errors.length, 0);
    assert.ok(reset.selection);
    assert.equal(Object.hasOwn(reset.selection.colors, 'Arm'), false);
    assert.equal(reset.selection.colors.Hair, '#2B2B33');
    assert.equal(getAvatarSaveReadiness(reset.selection, model).ready, true);
    const unchanged = resetAvatarColor(reset.selection, model, 'Arm');
    assert.deepEqual(unchanged.selection?.colors, { Hair: '#2B2B33' });
  });

  test('color controls expose only effective channels and label Arm as the shared skin color', () => {
    const definitions = [
      ['Arm', 'arm-front'], ['Top', 'top-front'], ['Bottom', 'bottom-front'],
      ['Leg', 'leg-front'], ['Sleeve', 'sleeve-front'], ['ForeArm', 'forearm-front'],
      ['Hands', 'hands-front'], ['Head', 'head-front'], ['Shoes', 'shoes-barefoot-front'],
      ['HairBack', 'hair-back'],
    ] as const;
    const nodes = definitions.map(([socket, assetId], index) => {
      const pack = ref(`aa:ai00/outfit/color-${index}`);
      return node(pack, 'outfit', { socket, assets: [asset(pack, assetId, String((index % 6) + 1))] });
    });
    const model = deriveAvatarEditorModel(catalog([rootNode, ...nodes]));
    const selected = selection(Object.fromEntries(nodes.map(entry => [
      entry.manifest.compatibility.socket!, entry.manifest.assets[0]!,
    ])));
    assert.deepEqual(avatarEditorColorKeys(selected, model.styles), ['Arm', 'Bottom', 'Hair', 'Top']);
  });

  test('ColorSet.t gates exact primary and secondary channels, including equal source colors', () => {
    const definitions = [
      ['Dual', 0], ['Primary', 1], ['Secondary', 3], ['Legacy', 2], ['HairBack', 0],
    ] as const;
    const colorNodes = definitions.map(([slot], index) => {
      const pack = ref(`aa:ai00/outfit/channel-${index}`);
      return node(pack, 'outfit', { socket: slot, assets: [asset(pack, `${slot.toLowerCase()}-front`, String(index + 1))] });
    });
    const input: AvatarEditorCatalog = {
      ...catalog([rootNode, ...colorNodes]),
      colorSets: Object.fromEntries(definitions.map(([slot, t]) => [`${slot}|A`, { p: '#112233', s: '#112233', t }])),
      dyePalette: ['#9e2d5b', '#ffffff'],
      packMetadata: Object.fromEntries(colorNodes.map(entry => [stablePackKey(entry.ref), { style: 'A' }])),
    };
    const model = createSaveModel(input);
    const selected = selection(Object.fromEntries(colorNodes.map(entry => [
      entry.manifest.compatibility.socket!, entry.manifest.assets[0]!,
    ])));
    assert.equal(model.errors.length, 0, model.errors.join('\n'));
    assert.deepEqual(avatarEditorColorFields(selected, model.styles), [
      { key: 'Arm', channel: 'primary' },
      { key: 'Dual', channel: 'primary' },
      { key: 'Dual', channel: 'secondary' },
      { key: 'Hair', channel: 'primary' },
      { key: 'HairBack', channel: 'secondary' },
      { key: 'Legacy', channel: 'primary' },
      { key: 'Primary', channel: 'primary' },
      { key: 'Secondary', channel: 'secondary' },
    ]);
    assert.deepEqual(avatarEditorColorKeys(selected, model.styles), ['Arm', 'Dual', 'Hair', 'Legacy', 'Primary']);
    assert.deepEqual(model.dyePalette, ['#9E2D5B', '#FFFFFF']);
    assert.deepEqual(avatarEditorColorPalette('Dual', model.dyePalette), ['#9E2D5B', '#FFFFFF']);
  });

  test('primary and secondary overrides persist and reset independently', () => {
    const pack = ref('aa:ai00/outfit/dual');
    const dualAsset = asset(pack, 'dual-front', 'a');
    const dualNode = node(pack, 'outfit', { socket: 'Dual', assets: [dualAsset] });
    const model = createSaveModel({
      ...catalog([rootNode, dualNode]),
      colorSets: { 'Dual|A': { p: '#112233', s: '#445566', t: 0 } },
      packMetadata: { [stablePackKey(pack)]: { style: 'A' } },
    });
    const selected = selection({ Dual: dualAsset });
    const primary = setAvatarColorChannel(selected, model, { key: 'Dual', channel: 'primary' }, '#ABCDEF');
    assert.ok(primary.selection);
    const secondary = setAvatarColorChannel(primary.selection, model, { key: 'Dual', channel: 'secondary' }, '#123456');
    assert.ok(secondary.selection);
    assert.deepEqual(secondary.selection.colors, { Dual: '#ABCDEF' });
    assert.deepEqual(secondary.selection.secondaryColors, { Dual: '#123456' });
    const resetSecondary = resetAvatarColorChannel(secondary.selection, model, { key: 'Dual', channel: 'secondary' });
    assert.ok(resetSecondary.selection);
    assert.equal(resetSecondary.selection.colors.Dual, '#ABCDEF');
    assert.equal(Object.hasOwn(resetSecondary.selection, 'secondaryColors'), false);
    assert.equal(setAvatarColorChannel(selected, model, { key: 'Dual', channel: 'secondary' }, '#123456').selection?.secondaryColors?.Dual, '#123456');
    assert.equal(setAvatarColorChannel(selected, model, { key: 'Other', channel: 'secondary' }, '#123456').selection, undefined);
  });
});

describe('four-direction controls', () => {
  test('public directions are exactly F/B/L/R and wrap in both directions', () => {
    assert.deepEqual(AVATAR_EDITOR_DIRECTIONS, ['F', 'B', 'L', 'R']);
    assert.equal(stepAvatarDirection('F', -1), 'R');
    assert.equal(stepAvatarDirection('R', 1), 'F');
    assert.equal(directionForPreviewKey('F', 'ArrowRight'), 'B');
    assert.equal(directionForPreviewKey('F', 'ArrowLeft'), 'R');
    assert.equal(directionForPreviewKey('B', 'Home'), 'F');
    assert.equal(directionForPreviewKey('B', 'End'), 'R');
    assert.equal(directionForPreviewKey('F', 's'), undefined);
    assert.equal(stepAvatarDirection('F', Number.NaN), 'F');
    assert.equal(stepAvatarDirection('F', 5), 'B');
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveNode } from '../src/fix16';
import { artDirOf, completeRig, expressionMesh } from '../src/fix16';
import { authoredView, IDENTITY } from '../src/math';
import { deformPart, mirrorAroundCenter } from '../src/skinning';
import type { Direction, PartPlan, RigNode } from '../src/types';
import { makeDataset, mesh } from './fixtures';

test('public directions are exactly F/B/L/R and map to authored art without exposing S', () => {
  const directions: Direction[] = ['F', 'B', 'L', 'R'];
  assert.deepEqual(directions.map(artDirOf), ['F', 'B', 'R', 'L']);
  assert.deepEqual(directions.map(authoredView), ['F', 'B', 'S', 'S']);
  // @ts-expect-error S is an internal authored view, never a public Direction.
  const invalidDirection: Direction = 'S';
  assert.equal(invalidDirection, 'S');
});

test('app L selects art R without mirroring and app R selects art L with whole-model mirroring', () => {
  const dataset = makeDataset();
  const node = dataset.rig.F[0];
  assert.equal(resolveNode(dataset, node, { direction: 'L', slots: { Top: 'A' } })?.key, 'Top|A|R');
  assert.equal(resolveNode(dataset, node, { direction: 'R', slots: { Top: 'A' } })?.key, 'Top|A|L');

  const part: PartPlan = {
    node: 'TopSprite', sort: 0, baseSort: 0, slot: 'Top', style: 'A', key: 'Top|A|F',
    verts: [[1, 2, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]], tris: [],
    rest: [IDENTITY], skin: [IDENTITY], flipX: false, flipY: false, rot: 0,
  };
  const viewport = { width: 700, height: 1000, centerX: 350, pivotY: 500, scale: 1 };
  const camera = { ppu: 1, originX: 0, originY: 0 };
  const left = deformPart(part, viewport, 'L', camera).positions;
  const right = deformPart(part, viewport, 'R', camera).positions;
  assert.equal(left[0], 1);
  assert.equal(right[0], 699);
  assert.equal(left[0] + right[0], 700);
  assert.equal(left[1], right[1]);
  assert.equal(mirrorAroundCenter(12, 20), 28);
});

test('square logical viewports preserve the source camera aspect ratio instead of flattening the avatar', () => {
  const part: PartPlan = {
    node: 'Probe', sort: 0, baseSort: 0, slot: null, style: '', key: '',
    verts: [
      [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
      [100, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
      [0, 100, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
    ],
    tris: [], rest: [IDENTITY], skin: [IDENTITY], flipX: false, flipY: false, rot: 0,
  };
  const camera = { ppu: 1, originX: 350, originY: 500 };
  const positions = deformPart(part,
    { width: 128, height: 128, centerX: 64, pivotY: 64, scale: 1 },
    'F', camera).positions;
  assert.equal(positions[0], 64);
  assert.equal(positions[1], 64);
  assert.ok(Math.abs(Math.abs(positions[2] - positions[0]) - Math.abs(positions[5] - positions[3])) < 0.0001,
    'equal source-axis lengths must remain equal after projection');
  assert.ok(Math.abs(positions[2] - positions[0] - 12.8) < 0.0001);
});

test('affine skinning applies weighted bone matrices before projection', () => {
  const part: PartPlan = {
    node: 'Weighted', sort: 0, baseSort: 0, slot: null, style: '', key: '',
    verts: [[1, 2, 0.25, 0.75, 0.25, 0.75, 0, 0, 0, 1, 0, 0]], tris: [],
    rest: [IDENTITY, IDENTITY],
    skin: [[2, 0, 1, 0, 2, 0], [1, 0, -1, 0, 1, 1]],
    flipX: false, flipY: false, rot: 0,
  };
  const deformed = deformPart(part,
    { width: 700, height: 1000, centerX: 350, pivotY: 500, scale: 1 },
    'F', { ppu: 1, originX: 0, originY: 0 });
  assert.deepEqual(Array.from(deformed.positions), [0.75, -3.25]);
  assert.deepEqual(Array.from(deformed.uvs), [0.25, 0.75]);
});

test('fix16 top-arm binding distinguishes Blazer from SlingBag instead of using generic sleeves', () => {
  const dataset = makeDataset();
  const node: RigNode = {
    node: 'SleeveSprite_L', sort: 18, slot: 'Sleeve', slots: ['Sleeve'], lib: ['Arm'],
    rest: [IDENTITY],
  };
  dataset.library['Arm|Blazer_Business|F'] = mesh('Arm|Blazer_Business|F');
  dataset.library['Arm|Army_Jacket_SlingBag|F'] = mesh('Arm|Army_Jacket_SlingBag|F');
  dataset.library['Arm|TShirt_Secondary|F'] = mesh('Arm|TShirt_Secondary|F');
  dataset.defaults.sel.Sleeve = 'TShirt_Secondary';
  dataset.topArms = {
    Blazer_Business: { sleeve: { slot: 'Arm', style: 'Blazer_Business' } },
    Army_Jacket_SlingBag: { sleeve: { slot: 'Arm', style: 'Army_Jacket_SlingBag' } },
  };
  assert.equal(resolveNode(dataset, node, { direction: 'F', slots: { Top: 'Blazer_Business' } })?.key,
    'Arm|Blazer_Business|F');
  assert.equal(resolveNode(dataset, node, { direction: 'F', slots: { Top: 'Army_Jacket_SlingBag' } })?.key,
    'Arm|Army_Jacket_SlingBag|F');
});

test('expression styles override only the face part they name, falling back across art directions', () => {
  const dataset = makeDataset();
  const eyes: RigNode = {
    node: 'EyesSprite', sort: 9, slot: 'Eyes', slots: ['Eyes'], lib: ['Eyes'], rest: [IDENTITY],
  };
  dataset.library['Eyes|A|F'] = mesh('Eyes|A|F');
  dataset.library['Eyes|A|S'] = mesh('Eyes|A|S');
  dataset.library['Expression|Eyes_Closed|F'] = mesh('Expression|Eyes_Closed|F');
  dataset.library['Expression|Eyes_Closed|S'] = mesh('Expression|Eyes_Closed|S');
  dataset.defaults.sel.Eyes = 'A';
  assert.equal(resolveNode(dataset, eyes, { direction: 'F', slots: {} })?.key, 'Eyes|A|F');
  const front = resolveNode(dataset, eyes, { direction: 'F', slots: {} }, { expression: { eyes: 'Eyes_Closed' } });
  assert.equal(front?.key, 'Expression|Eyes_Closed|F');
  assert.equal(front?.source, 'expression');
  // App L maps to art R, which has no Expression mesh and falls back to S.
  const side = resolveNode(dataset, eyes, { direction: 'L', slots: {} }, { expression: { eyes: 'Eyes_Closed' } });
  assert.equal(side?.key, 'Expression|Eyes_Closed|S');
  assert.equal(expressionMesh(dataset, 'Eyes_Closed', 'R')?.key, 'Expression|Eyes_Closed|S');
  assert.equal(resolveNode(dataset, eyes, { direction: 'F', slots: {} }, { expression: { mouth: 'Mouth_Smile' } })?.key,
    'Eyes|A|F');
});

test('blink resolves the Eyes-slot closed style and side-specific HairBack is never mirrored', () => {
  const dataset = makeDataset();
  const eyes: RigNode = {
    node: 'EyesSprite', sort: 9, slot: 'Eyes', slots: ['Eyes'], lib: ['Eyes'], rest: [IDENTITY],
  };
  dataset.library['Eyes|A|F'] = mesh('Eyes|A|F');
  dataset.library['Eyes|Closed1|F'] = mesh('Eyes|Closed1|F');
  dataset.library['Eyes|Closed1|S'] = mesh('Eyes|Closed1|S');
  dataset.defaults.sel.Eyes = 'A';
  assert.equal(resolveNode(dataset, eyes, { direction: 'F', slots: {} }, { expression: { eyes: 'Closed1' } })?.key,
    'Eyes|Closed1|F');
  assert.equal(resolveNode(dataset, eyes, { direction: 'L', slots: {} }, { expression: { eyes: 'Closed1' } })?.key,
    'Eyes|Closed1|S');

  const hairBack: RigNode = {
    node: 'HairBack', sort: 18, slot: 'HairBack', slots: ['HairBack'], lib: ['HairBack'], rest: [IDENTITY],
  };
  dataset.library['HairBack|SideBraid|R'] = mesh('HairBack|SideBraid|R');
  assert.equal(resolveNode(dataset, hairBack, { direction: 'L', slots: { Hair: 'SideBraid' } })?.key, 'HairBack|SideBraid|R');
  assert.equal(resolveNode(dataset, hairBack, { direction: 'R', slots: { Hair: 'SideBraid' } }), null);

  dataset.library['HairBack|Wavy_Twin|S'] = mesh('HairBack|Wavy_Twin|S');
  assert.equal(resolveNode(dataset, hairBack, { direction: 'L', slots: { Hair: 'Wavy_Twin' } })?.key, 'HairBack|Wavy_Twin|S');
  assert.equal(resolveNode(dataset, hairBack, { direction: 'R', slots: { Hair: 'Wavy_Twin' } })?.key, 'HairBack|Wavy_Twin|S');
});

test('completeRig draws the head under the hair in the back view', () => {
  const dataset = makeDataset();
  const head: RigNode = {
    node: 'HeadSprite', sort: 7, slot: 'Head', slots: ['Head'], lib: ['Head'], rest: [IDENTITY],
  };
  const hair: RigNode = {
    node: 'HairSprite', sort: 18, slot: 'Hair', slots: ['Hair'], lib: ['Hair'],
    rest: [[1, 0, 0.05, 0, 1, 0.1]],
  };
  const backHair: RigNode = {
    node: 'HairSprite', sort: 11, slot: 'Hair', slots: ['Hair'], lib: ['Hair'],
    rest: [[1, 0, -0.02, 0, 1, 0.08]],
  };
  dataset.rig.F.push(head, hair);
  dataset.rig.B.push(backHair);
  const rig = completeRig(dataset);
  assert.equal(rig.F.filter(node => node.node === 'HeadSprite').length, 1);
  const synthesized = rig.B.find(node => node.node === 'HeadSprite');
  assert.ok(synthesized);
  assert.equal(synthesized.sort, 10);
  assert.deepEqual(synthesized.anchor, { node: 'HairSprite', rest: backHair.rest[0] });
  assert.equal(rig.B.filter(node => node.node === 'HeadSprite').length, 1);
});

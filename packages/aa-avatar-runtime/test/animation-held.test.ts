import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AvatarActionState, heldDirection, heldEvents, heldItemState } from '../src/animation';
import { BLINK_SECONDS, faceExpressionAt, idleClipName } from '../src/faceExpressions';
import { PART_BIND_FIXES } from '../src/partBindFixes';
import { S_FACE_FIXES } from '../src/sFaceFixes';
import { IDENTITY } from '../src/math';
import { buildPartPlan, samplePartSkins } from '../src/skinning';
import type { RuntimeDataset, SkinRequest } from '../src/types';
import { makeActionDataset, makeDataset, makeHeldDataset, mesh } from './fixtures';

test('L/R action selection shares SideView clip data and retains local time', () => {
  const state = new AvatarActionState(makeActionDataset());
  state.setDirection('R');
  state.select('Wave', 'Start');
  state.setTime(0.4);
  assert.equal(state.snapshot.view, 'S');
  assert.equal(state.snapshot.clipName, 'WaveStart');
  state.setDirection('L');
  assert.equal(state.snapshot.view, 'S');
  assert.equal(state.snapshot.clipName, 'WaveStart');
  assert.equal(state.snapshot.time, 0.4);
});

test('missing actions and missing requested phases fall back to installed Idle, not another phase', () => {
  const dataset = makeActionDataset();
  dataset.animation.actions![0].clips = dataset.animation.actions![0].clips.filter(clip => clip.phase !== 'Start');
  const state = new AvatarActionState(dataset);
  state.select('Wave', 'Start');
  assert.equal(state.snapshot.action, 'Idle');
  assert.equal(state.snapshot.phase, 'Loop');
  assert.equal(state.snapshot.clipName, null);
  assert.equal(state.snapshot.usingIdleFallback, true);
  assert.deepEqual(state.pose('F', dataset.idle).TopSprite, [IDENTITY]);
  state.select('NotInstalled', 'End');
  assert.equal(state.snapshot.action, 'Idle');
  assert.equal(state.snapshot.usingIdleFallback, true);
});

test('Start -> Loop -> End is deterministic and End stops rather than restarting Loop', () => {
  const state = new AvatarActionState(makeActionDataset());
  state.setDirection('R');
  state.select('Wave', 'Start');
  assert.equal(state.update(1000), true);
  assert.equal(state.snapshot.phase, 'Loop');
  assert.equal(state.snapshot.time, 0);
  assert.equal(state.update(1000), true);
  assert.equal(state.snapshot.phase, 'End');
  assert.equal(state.snapshot.time, 0);
  assert.equal(state.update(1000), false);
  assert.equal(state.snapshot.phase, 'End');
  assert.equal(state.snapshot.time, 1);
  assert.equal(state.snapshot.playing, false);
  state.update(5000);
  assert.equal(state.snapshot.time, 1);
});

test('corrupt or partial clips are rejected atomically instead of silently playing', () => {
  const dataset = makeActionDataset();
  const state = new AvatarActionState(dataset);
  state.setDirection('R');
  state.select('Wave', 'Loop');
  dataset.animation.clips!.WaveEnd.f = [{ TopSprite: [] }];
  assert.throws(() => state.select('Wave', 'Start'), /Incomplete clip node/);
  assert.equal(state.snapshot.clipName, 'WaveLoop');

  const truncated = makeDataset();
  truncated.animation.actions = [{ name: 'Broken', clips: [{ name: 'BrokenLoop', phase: 'Loop', dir: 'F', duration: 1 }] }];
  truncated.animation.clips = { BrokenLoop: { v: 'F', d: 1, f: ['AA=='] } };
  assert.throws(() => new AvatarActionState(truncated).select('Broken', 'Loop'), /byte length/);
});

test('PhoneCall Back normalizes only exported R hand events to authored L', () => {
  const held = makeHeldDataset();
  assert.deepEqual(heldEvents(held, 'Anim_PhoneCallLoop-Back'), [[0.5, 'L', 1]]);
  assert.deepEqual(heldEvents(held, 'Anim_PhoneCallLoop-Front'), []);
  held.events['Anim_PhoneCallStart-Back'] = [[0.25, 'R', 1]];
  assert.deepEqual(heldItemState(held, 'Anim_PhoneCallStart-Back', 0.24, 'F'), { R: 0, L: 0 });
  assert.deepEqual(heldItemState(held, 'Anim_PhoneCallStart-Back', 0.25, 'F'), { R: 0, L: 1 });
  assert.equal(heldDirection({ ...makeDataset(), held }, 'F', 'L'), 'R');
  assert.equal(heldDirection({ ...makeDataset(), held }, 'F', 'R'), 'L');

  const cleared = makeHeldDataset();
  cleared.pre = { Target: ['Previous'] };
  cleared.events.Previous = [[0, 'L', 0]];
  cleared.seed = { Target: [['L', 1]] };
  assert.deepEqual(heldItemState(cleared, 'Target', 0, 'F'), { R: 0, L: 0 });
});

test('bind-pose corrections come from the generated per-node style table', () => {
  const dataset = makeDataset();
  dataset.rig.F.push({
    node: 'FacialHairSprite', sort: 11, slot: 'FacialHair', slots: ['FacialHair'], lib: ['FacialHair'], rest: [IDENTITY],
  });
  dataset.idle.frames.F[0].FacialHairSprite = [IDENTITY];
  for (const style of ['Garibaldi', 'Anchor']) dataset.library[`FacialHair|${style}|F`] = mesh(`FacialHair|${style}|F`);
  const request: SkinRequest = {
    dataset,
    look: { direction: 'F', slots: { FacialHair: 'Garibaldi' } },
    action: 'Idle',
    phase: 'Loop',
    time: 0,
  };
  const build = buildPartPlan(request);
  samplePartSkins(request, build, build.state.pose('F', dataset.idle));
  const part = build.parts.find(candidate => candidate.node === 'FacialHairSprite');
  const fix = PART_BIND_FIXES['F|FacialHairSprite|Garibaldi'];
  assert.ok(part);
  assert.ok(fix);
  assert.deepEqual(part.skin[0], fix[0]);
  assert.ok(fix[0][5] < -0.02 && fix[0][5] > -0.05);
  assert.equal(PART_BIND_FIXES['F|FacialHairSprite|Anchor'], undefined);
  assert.ok(PART_BIND_FIXES['F|HairSprite|Wavy_Twin']);
  assert.ok(PART_BIND_FIXES['S|HairSprite|Angular_Fringe']);
});

test('held items are gated by hand pose, item direction, and track visibility', () => {
  const dataset: RuntimeDataset = makeDataset(['A'], true);
  dataset.held = makeHeldDataset();
  dataset.animation.actions = [{
    name: 'PhoneCall',
    clips: [{ name: 'Anim_PhoneCallLoop-Back', phase: 'Loop', dir: 'F', duration: 1 }],
  }];
  dataset.animation.clips = {
    'Anim_PhoneCallLoop-Back': { v: 'F', d: 1, f: [{ TopSprite: [IDENTITY] }] },
  };
  const request: SkinRequest = {
    dataset, look: { direction: 'F', slots: { Top: 'A' } },
    action: 'PhoneCall', phase: 'Loop', time: 0,
  };
  const state = new AvatarActionState(dataset);
  state.select('PhoneCall', 'Loop');
  state.setDirection('F');

  state.setTime(0.25);
  let build = buildPartPlan(request, state);
  samplePartSkins(request, build, state.pose(build.view, dataset.idle));
  assert.equal(build.parts.find(part => part.node === 'HeldItem_L')?.heldOn, false);

  state.setTime(0.625);
  build = buildPartPlan(request, state);
  samplePartSkins(request, build, state.pose(build.view, dataset.idle));
  const left = build.parts.find(part => part.node === 'HeldItem_L');
  const right = build.parts.find(part => part.node === 'HeldItem_R');
  assert.equal(left?.heldId, 1);
  assert.equal(left?.heldOn, true);
  assert.equal(left?.key, 'phone-F');
  assert.equal(right?.heldOn, false);
});

test('forceVisible held items ignore a zero gate track', () => {
  const dataset: RuntimeDataset = makeDataset(['A'], true);
  const held = makeHeldDataset();
  held.items[1] = { ...held.items[1], forceVisible: true };
  held.events = {};
  held.tracks = { 'Anim_PhoneCallLoop-Back': { F: { R: { g: { c: 0 } } }, B: {}, S: {} } };
  held.seed = { 'Anim_PhoneCallLoop-Back': [['R', 1]] };
  dataset.held = held;
  dataset.animation.actions = [{
    name: 'PhoneCall',
    clips: [{ name: 'Anim_PhoneCallLoop-Back', phase: 'Loop', dir: 'F', duration: 1 }],
  }];
  dataset.animation.clips = {
    'Anim_PhoneCallLoop-Back': { v: 'F', d: 1, f: [{ TopSprite: [IDENTITY] }] },
  };
  const request: SkinRequest = {
    dataset, look: { direction: 'F', slots: { Top: 'A' } },
    action: 'PhoneCall', phase: 'Loop', time: 0,
  };
  const state = new AvatarActionState(dataset);
  state.select('PhoneCall', 'Loop');
  const build = buildPartPlan(request, state);
  samplePartSkins(request, build, state.pose(build.view, dataset.idle));
  assert.equal(build.parts.find(part => part.node === 'HeldItem_R')?.heldOn, true);
});

test('held quads convert texture pixels into world units', () => {
  const dataset: RuntimeDataset = makeDataset(['A'], true);
  const held = makeHeldDataset();
  held.ppu = 512;
  held.events = {};
  held.tracks = { 'Anim_PhoneCallLoop-Back': { F: { L: { g: { c: 1 } } }, B: {}, S: {} } };
  held.items[1].dirs.F = { ...held.items[1].dirs.F!, w: 64, h: 32, rw: 64, rh: 32 };
  held.seed = { 'Anim_PhoneCallLoop-Back': [['L', 1]] };
  dataset.held = held;
  dataset.animation.actions = [{
    name: 'PhoneCall',
    clips: [{ name: 'Anim_PhoneCallLoop-Back', phase: 'Loop', dir: 'F', duration: 1 }],
  }];
  dataset.animation.clips = {
    'Anim_PhoneCallLoop-Back': { v: 'F', d: 1, f: [{ TopSprite: [IDENTITY] }] },
  };
  const request: SkinRequest = {
    dataset, look: { direction: 'F', slots: { Top: 'A' } },
    action: 'PhoneCall', phase: 'Loop', time: 0,
  };
  const state = new AvatarActionState(dataset);
  state.select('PhoneCall', 'Loop');
  const build = buildPartPlan(request, state);
  samplePartSkins(request, build, state.pose(build.view, dataset.idle));
  const left = build.parts.find(part => part.node === 'HeldItem_L');
  assert.ok(left);
  const xs = left.verts.map(vertex => vertex[0]);
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - 64 / 512) < 1e-6);
});

test('authored face timelines blink once per idle loop and auto-reset', () => {
  assert.equal(faceExpressionAt('F', 'anim_Idle-Front', 2.8), null);
  assert.deepEqual(faceExpressionAt('F', 'anim_Idle-Front', 2.85), { eyes: 'Closed1' });
  assert.deepEqual(faceExpressionAt('F', 'anim_Idle-Front', 2.8333 + BLINK_SECONDS - 0.001), { eyes: 'Closed1' });
  assert.equal(faceExpressionAt('F', 'anim_Idle-Front', 2.8333 + BLINK_SECONDS + 0.001), null);
  assert.deepEqual(faceExpressionAt('S', 'anim_Idle-Side', 3.05), { eyes: 'Closed1' });
  assert.equal(faceExpressionAt('S', 'anim_Idle-Side', 3.2), null);
  assert.equal(faceExpressionAt('B', 'anim_Idle-Back', 2), null);
  assert.equal(faceExpressionAt('F', 'anim_Idle-Front', 0), null);
  assert.equal(idleClipName('F'), 'anim_Idle-Front');
  assert.equal(idleClipName('S'), 'anim_Idle-Side');
  assert.equal(idleClipName('B'), 'anim_Idle-Back');
});

function faceDataset(): RuntimeDataset {
  const dataset = makeDataset();
  for (const view of ['F', 'B', 'S'] as const) {
    dataset.rig[view].push({
      node: 'EyesSprite', sort: 9, slot: 'Eyes', slots: ['Eyes'], lib: ['Eyes'], rest: [IDENTITY],
    });
    dataset.idle.frames[view][0].EyesSprite = [IDENTITY];
    for (const direction of ['F', 'B', 'S', 'L', 'R'] as const) {
      dataset.library[`Eyes|Default|${direction}`] = mesh(`Eyes|Default|${direction}`);
    }
    for (const direction of ['F', 'B', 'S'] as const) {
      dataset.library[`Eyes|Closed1|${direction}`] = mesh(`Eyes|Closed1|${direction}`);
    }
  }
  dataset.defaults.sel.Eyes = 'Default';
  return dataset;
}

test('idle blink swaps the EyesSprite mesh and restores it when the blink ends', () => {
  const dataset = faceDataset();
  const request: SkinRequest = {
    dataset, look: { direction: 'F', slots: {} }, action: 'Idle', phase: 'Loop', time: 2.85,
  };
  const build = buildPartPlan(request);
  samplePartSkins(request, build, build.state.pose(build.view, dataset.idle));
  assert.equal(build.parts.find(part => part.node === 'EyesSprite')?.key, 'Eyes|Closed1|F');

  request.time = 3;
  const restored = buildPartPlan(request);
  samplePartSkins(request, restored, restored.state.pose(restored.view, dataset.idle));
  assert.equal(restored.parts.find(part => part.node === 'EyesSprite')?.key, 'Eyes|Default|F');
});

test('side-view blink uses the S expression mesh and the generated face socket fix', () => {
  const dataset = faceDataset();
  const request: SkinRequest = {
    dataset, look: { direction: 'L', slots: {} }, action: 'Idle', phase: 'Loop', time: 3.05,
  };
  const build = buildPartPlan(request);
  samplePartSkins(request, build, build.state.pose(build.view, dataset.idle));
  const eyes = build.parts.find(part => part.node === 'EyesSprite');
  assert.equal(eyes?.key, 'Eyes|Closed1|S');
  assert.deepEqual(eyes?.skin[0], S_FACE_FIXES.EyesSprite);
});

test('generated S face fixes target the authored side-view sockets', () => {
  assert.ok(S_FACE_FIXES.EyesSprite);
  assert.ok(S_FACE_FIXES.MouthSprite);
  assert.ok(S_FACE_FIXES.CheeksSprite);
  assert.ok(S_FACE_FIXES.FacialHairSprite);
  assert.ok(Math.abs(S_FACE_FIXES.EyesSprite![2] * 512) <= 0.5);
  assert.ok(Math.abs(S_FACE_FIXES.MouthSprite![2] * 512) <= 0.5);
  assert.ok(S_FACE_FIXES.FacialHairSprite![5] < -0.01);
});

test('HairBack renders behind the body in front/side views and in front in the back view', () => {
  const dataset = makeDataset();
  for (const view of ['F', 'B', 'S'] as const) {
    dataset.rig[view].push({
      node: 'HairBack', sort: 18, slot: 'HairBack', slots: ['HairBack'], lib: ['HairBack'], rest: [IDENTITY],
    });
    dataset.idle.frames[view][0].HairBack = [IDENTITY];
    for (const direction of ['F', 'B', 'S', 'L', 'R'] as const) {
      dataset.library[`HairBack|A|${direction}`] = mesh(`HairBack|A|${direction}`);
    }
  }
  dataset.defaults.sel.Hair = 'A';
  dataset.library['HairBack|Side|R'] = mesh('HairBack|Side|R');
  const sortFor = (direction: 'F' | 'B' | 'L', hair = 'A') => {
    const request: SkinRequest = { dataset, look: { direction, slots: { Hair: hair } }, action: 'Idle', phase: 'Loop', time: 0 };
    const build = buildPartPlan(request);
    samplePartSkins(request, build, build.state.pose(build.view, dataset.idle));
    return build.parts.find(part => part.node === 'HairBack')?.sort;
  };
  assert.equal(sortFor('F'), -9999);
  assert.equal(sortFor('L'), 9999);
  assert.equal(sortFor('B'), 9999);
  // SideBraid-style companions (one side only) hang behind the body.
  assert.equal(sortFor('L', 'Side'), -9999);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AvatarActionState, heldDirection, heldEvents, heldItemState } from '../src/animation';
import { IDENTITY } from '../src/math';
import { buildPartPlan, samplePartSkins } from '../src/skinning';
import type { RuntimeDataset, SkinRequest } from '../src/types';
import { makeActionDataset, makeDataset, makeHeldDataset } from './fixtures';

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

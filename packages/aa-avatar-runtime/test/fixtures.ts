import type { AssetRef } from 'aa-avatar-contracts';
import { IDENTITY } from '../src/math';
import type { AffineMatrix, AuthoredView, HeldDataset, MeshEntry, RuntimeDataset } from '../src/types';

export const VIEWS: AuthoredView[] = ['F', 'B', 'S'];

export function asset(assetId: string, pixelDigest = `pixel-${assetId}`, digest = `digest-${assetId}`): AssetRef {
  return {
    packageId: 'test-pack',
    version: '1.0.0',
    revision: '1',
    assetId,
    pixelDigest,
    variants: [{ mediaType: 'image/png', digest, bytes: 4 }],
  };
}

export function mesh(key: string, image = asset(key)): MeshEntry {
  return {
    key,
    asset: image,
    verts: [
      [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
      [1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0],
    ],
    tris: [0, 1, 2],
  };
}

export function makeDataset(styles = ['A', 'B'], withHands = false): RuntimeDataset {
  const library: Record<string, MeshEntry> = {};
  const rig: Record<AuthoredView, RuntimeDataset['rig'][AuthoredView]> = { F: [], B: [], S: [] };
  const frames: RuntimeDataset['idle']['frames'] = { F: [], B: [], S: [] };
  const topNode = {
    node: 'TopSprite', sort: 10, slot: 'Top', slots: ['Top'], lib: ['Top'], rest: [IDENTITY],
  };
  for (const view of VIEWS) {
    rig[view].push(topNode);
    frames[view].push({ TopSprite: [IDENTITY] });
    if (withHands) {
      for (const hand of ['L', 'R'] as const) {
        rig[view].push({
          node: `HandSprite_${hand}`, sort: 20, slot: 'Hands', slots: ['Hands'], lib: ['Hand'],
          rest: [IDENTITY],
        });
        frames[view][0][`HandSprite_${hand}`] = [IDENTITY];
      }
    }
  }
  for (const style of styles) {
    for (const view of ['F', 'B', 'S', 'L', 'R'] as const) library[`Top|${style}|${view}`] = mesh(`Top|${style}|${view}`);
  }
  if (withHands) {
    for (const view of ['F', 'B', 'S', 'L', 'R'] as const) library[`Hand|Default|${view}`] = mesh(`Hand|Default|${view}`);
  }
  return {
    rig,
    library,
    defaults: { sel: { Top: 'A', ...(withHands ? { Hands: 'Default' } : {}) }, fallback: {} },
    camera: { ppu: 1, originX: 0, originY: 0 },
    idle: { frames, duration: { F: 4, B: 4, S: 4 }, fps: 12 },
    animation: { views: { F: { n: ['TopSprite'], k: [1] }, B: { n: ['TopSprite'], k: [1] }, S: { n: ['TopSprite'], k: [1] } } },
  };
}

export function actionClip(name: string, phase: 'Start' | 'Loop' | 'End', direction: 'F' | 'B' | 'L' | 'R' = 'F', x = 0) {
  const matrix: AffineMatrix = [1, 0, x, 0, 1, 0];
  return { name, phase, dir: direction, duration: 1, baked: { v: direction === 'L' || direction === 'R' ? 'S' as const : direction, d: 1, f: [{ TopSprite: [matrix] }] } };
}

export function makeActionDataset(): RuntimeDataset {
  const dataset = makeDataset();
  const clips = [
    actionClip('WaveStart', 'Start', 'L', 0.1),
    actionClip('WaveLoop', 'Loop', 'L', 0.2),
    actionClip('WaveEnd', 'End', 'L', 0.3),
  ];
  dataset.animation.actions = [{ name: 'Wave', clips: clips.map(({ name, phase, dir, duration }) => ({ name, phase, dir, duration })) }];
  dataset.animation.clips = Object.fromEntries(clips.map(clip => [clip.name, { v: clip.baked.v, d: clip.baked.d, f: clip.baked.f }]));
  return dataset;
}

export function makeHeldDataset(): HeldDataset {
  const image = asset('phone');
  return {
    ppu: 1,
    viewmap: { F: 'F', B: 'B', S: 'S' },
    socket: { offset: [0, 0], sort: { F: { L: 30, R: 31 }, B: { L: 30, R: 31 }, S: { L: 30, R: 31 } } },
    items: {
      1: {
        name: 'Phone',
        dirs: {
          F: { img: 'phone-F', asset: image, offset: [0, 0], w: 1, h: 1, rw: 1, rh: 1, ox: 0, oy: 0, px: 0, py: 0 },
          L: { img: 'phone-L', asset: image, offset: [0, 0], w: 1, h: 1, rw: 1, rh: 1, ox: 0, oy: 0, px: 0, py: 0 },
        },
      },
    },
    events: { 'Anim_PhoneCallLoop-Back': [[0.5, 'R', 1]] },
    tracks: { 'Anim_PhoneCallLoop-Back': { F: { L: { g: { f: [0, 1] } } }, B: {}, S: {} } },
  };
}

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

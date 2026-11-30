import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BufferImageSource, Container, Texture } from 'pixi.js';
import { LayeredContainer } from '../src/layeredContainer';
import { IDENTITY } from '../src/math';
import { PixiAvatarRenderer } from '../src/renderer/PixiAvatarRenderer';
import { skinRequestFrame } from '../src/skinning';
import type { MeshEntry, RendererOptions, RuntimeDataset, TextureAssetLoader } from '../src/types';
import { asset, deferred, actionClip, makeActionDataset, makeDataset, mesh } from './fixtures';

function pixelTexture(): Texture {
  return new Texture({
    source: new BufferImageSource({ resource: new Uint8Array([255, 255, 255, 255]), width: 1, height: 1 }),
  });
}

class FakeCanvas {
  width = 0;
  height = 0;
  style = { width: '', height: '', imageRendering: '' };
  onBlob?: () => void;
  drawCalls: unknown[][] = [];
  handler: (callback: (blob: Blob | null) => void, type: string, quality?: number) => void =
    (callback, type) => callback(new Blob(['avatar'], { type }));

  toBlob(callback: (blob: Blob | null) => void, type?: string, quality?: number): void {
    this.onBlob?.();
    this.handler(callback, type ?? 'image/png', quality);
  }

  getContext(): CanvasRenderingContext2D {
    return {
      drawImage: (...args: unknown[]) => { this.drawCalls.push(args); },
    } as unknown as CanvasRenderingContext2D;
  }
}

class FakeApplication {
  readonly stage = new Container();
  readonly canvas = new FakeCanvas();
  readonly screen = { width: 64, height: 64 };
  readonly renderer = {
    resize: (width: number, height: number) => {
      this.screen.width = width;
      this.screen.height = height;
      this.canvas.width = width;
      this.canvas.height = height;
    },
  };
  initOptions?: { autoStart?: boolean; sharedTicker?: boolean; width?: number; height?: number; resolution?: number };
  destroyCalls = 0;
  onDestroy?: () => void;
  onRender?: () => void;

  async init(options: NonNullable<FakeApplication['initOptions']>): Promise<void> {
    this.initOptions = options;
    this.renderer.resize(options.width ?? 64, options.height ?? 64);
  }

  render(): void { this.onRender?.(); }
  destroy(): void {
    this.destroyCalls++;
    this.onDestroy?.();
  }
}

class TestRenderer extends PixiAvatarRenderer {
  readonly fake = new FakeApplication();

  constructor(dataset: RuntimeDataset, loader: TextureAssetLoader, options: Partial<RendererOptions> = {}) {
    super(dataset, { textureLoader: loader, ...options });
  }

  protected createApplication() {
    return this.fake as unknown as import('pixi.js').Application;
  }

  protected createSnapshotCanvas(width: number, height: number): HTMLCanvasElement {
    this.fake.canvas.width = width;
    this.fake.canvas.height = height;
    return this.fake.canvas as unknown as HTMLCanvasElement;
  }

  protected encodeSnapshotCanvas(
    canvas: HTMLCanvasElement,
    type: 'image/png' | 'image/webp',
    quality?: number,
  ): Promise<Blob> {
    return new Promise((resolve, reject) => {
      (canvas as unknown as FakeCanvas).toBlob(
        blob => blob ? resolve(blob) : reject(new Error('Canvas snapshot failed')),
        type,
        quality,
      );
    });
  }
}

function immediateLoader(): TextureAssetLoader {
  return async () => pixelTexture();
}

function makeHandActionDataset(): RuntimeDataset {
  const dataset = makeDataset(['A', 'B'], true);
  for (const view of ['F', 'B', 'S', 'L', 'R'] as const) {
    dataset.library[`Hand|Fist|${view}`] = mesh(`Hand|Fist|${view}`);
  }
  const clips = [
    actionClip('WaveStart', 'Start', 'L', 0.1),
    actionClip('WaveLoop', 'Loop', 'L', 0.2),
    actionClip('WaveEnd', 'End', 'L', 0.3),
  ];
  dataset.animation.actions = [{
    name: 'Wave',
    clips: clips.map(({ name, phase, dir, duration }) => ({ name, phase, dir, duration })),
  }];
  dataset.animation.clips = Object.fromEntries(clips.map(clip => [
    clip.name, { v: clip.baked.v, d: clip.baked.d, f: clip.baked.f },
  ]));
  dataset.animation.events = { WaveLoop: [[0, 'Hands_Fists']] };
  return dataset;
}

function visibleLayers(renderer: TestRenderer): LayeredContainer {
  const root = renderer.fake.stage.children[0] as Container;
  return root.children[0] as LayeredContainer;
}

test('renderer never starts a ticker and resolves fallback textures by canonical pixelDigest', async () => {
  const dataset = makeDataset();
  const image = dataset.library['Top|A|F'].asset!;
  image.variants = [
    { mediaType: 'image/png', digest: 'missing', bytes: 4 },
    { mediaType: 'image/webp', digest: 'loaded', bytes: 4 },
  ];
  const loaded = pixelTexture();
  const renderer = new TestRenderer(dataset, async descriptor => {
    if (descriptor.variants[0].digest === 'missing') throw new Error('missing');
    return loaded;
  });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  assert.equal(renderer.fake.initOptions?.autoStart, false);
  assert.equal(renderer.fake.initOptions?.sharedTicker, false);
  assert.equal(renderer.fake.initOptions?.width, 64);
  const root = renderer.fake.stage.children[0] as Container;
  const layers = root.children[0] as LayeredContainer;
  assert.equal(layers.layers[0].assetKey, image.pixelDigest);
  assert.equal(layers.layers[0].mesh.texture, loaded);
  assert.equal(loaded.source.scaleMode, 'nearest');
  assert.equal(layers.layers[0].mesh.roundPixels, true);
  renderer.destroy();
  assert.equal(loaded.destroyed, true);
});

test('renderer keeps a logical-sized backing canvas and enlarges it with pixelated CSS', async () => {
  const renderer = new TestRenderer(makeDataset(), immediateLoader(), { width: 64, height: 64, scale: 3 });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  assert.equal(renderer.fake.initOptions?.width, 64);
  assert.equal(renderer.fake.initOptions?.height, 64);
  assert.equal(renderer.fake.canvas.width, 64);
  assert.equal(renderer.fake.canvas.height, 64);
  assert.equal(renderer.fake.canvas.style.width, '192px');
  assert.equal(renderer.fake.canvas.style.height, '192px');
  assert.equal(renderer.fake.canvas.style.imageRendering, 'pixelated');
  renderer.destroy();
});

test('shared application owns the stage and clock while the renderer owns only its avatar root', async () => {
  const loaded = pixelTexture();
  const host = new FakeApplication();
  const renderer = new TestRenderer(makeDataset(), async () => loaded, {
    application: host as unknown as import('pixi.js').Application,
  });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  assert.equal(renderer.fake.initOptions, undefined, 'shared host must not be reinitialized');
  assert.equal(renderer.view?.parent, host.stage);
  assert.equal(renderer.canvas, undefined, 'shared canvas is not owned by the avatar');
  let renders = 0;
  host.onRender = () => { renders += 1; };
  renderer.update(16);
  assert.equal(renders, 0, 'per-frame avatar updates leave rendering to the host clock');
  await assert.rejects(renderer.snapshot(), /shared world application/);
  renderer.destroy();
  assert.equal(host.destroyCalls, 0);
  assert.equal(host.stage.children.length, 0);
  assert.equal(loaded.destroyed, true);
});

test('renderer preserves explicit source-linear sampling and unsnapped geometry for golden hosts', async () => {
  const dataset = makeDataset();
  const loaded = pixelTexture();
  const renderer = new TestRenderer(dataset, async () => loaded, { textureScaleMode: 'linear', roundPixels: false });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  const layers = visibleLayers(renderer);
  assert.equal(loaded.source.scaleMode, 'linear');
  assert.equal(layers.layers[0].mesh.roundPixels, false);
  renderer.destroy();
});

test('renderer maps a 700x1000 canvas through the matching logical viewport', async () => {
  const dataset = makeDataset();
  dataset.camera = { ppu: 512, originX: 350, originY: 780 };
  const renderer = new TestRenderer(dataset, immediateLoader(), { width: 700, height: 1000 });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  const positions = visibleLayers(renderer).layers[0].mesh.geometry.getBuffer('aPosition').data as Float32Array;
  assert.ok(Math.abs(positions[0] - 350) < 0.001, `expected source-camera x=350, received ${positions[0]}`);
  assert.ok(Math.abs(positions[1] - 780) < 0.001, `expected source-camera y=780, received ${positions[1]}`);
  renderer.destroy();
});

test('a stale rebuild cannot replace the newer committed look', async () => {
  const dataset = makeDataset();
  const aStarted = deferred<void>();
  const bStarted = deferred<void>();
  const aLoad = deferred<Texture>();
  const bLoad = deferred<Texture>();
  const renderer = new TestRenderer(dataset, descriptor => {
    if (descriptor.assetId === 'Top|A|F') { aStarted.resolve(); return aLoad.promise; }
    bStarted.resolve();
    return bLoad.promise;
  });
  const first = renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  const second = renderer.setLook({ direction: 'B', slots: { Top: 'B' } });
  await Promise.all([aStarted.promise, bStarted.promise]);
  bLoad.resolve(pixelTexture());
  await second;
  assert.equal(renderer.actionSnapshot?.view, 'B');
  aLoad.resolve(pixelTexture());
  await first;
  assert.equal(renderer.actionSnapshot?.view, 'B');
  renderer.destroy();
});

test('a failed new look preserves the last-good committed look', async () => {
  const dataset = makeDataset();
  const renderer = new TestRenderer(dataset, async descriptor => {
    if (descriptor.assetId === 'Top|B|B') throw new Error('new look unavailable');
    return pixelTexture();
  });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  await assert.rejects(renderer.setLook({ direction: 'B', slots: { Top: 'B' } }), /All variants failed/);
  assert.equal(renderer.actionSnapshot?.view, 'F');
  assert.doesNotThrow(() => renderer.setTime(0.5));
  renderer.destroy();
});

test('a failed phase-transition rebuild preserves the committed frame, then falls back to Idle', async () => {
  const dataset = makeHandActionDataset();
  const started = deferred<void>();
  const failedLoad = deferred<Texture>();
  let failLoopTexture = false;
  const renderer = new TestRenderer(dataset, async descriptor => {
    if (failLoopTexture && descriptor.assetId === 'Hand|Fist|R') {
      started.resolve();
      return failedLoad.promise;
    }
    return pixelTexture();
  });
  await renderer.setLook({ direction: 'R', slots: { Top: 'A' } }, 'Wave', 'Start');
  const layers = visibleLayers(renderer);
  const committedMeshes = layers.layers.map(layer => layer.mesh);
  failLoopTexture = true;
  renderer.update(1000);
  const pending = renderer.pendingUpdate;
  assert.ok(pending);
  await started.promise;
  assert.equal(renderer.actionSnapshot?.action, 'Wave');
  assert.equal(renderer.actionSnapshot?.phase, 'Start');
  assert.equal(renderer.actionSnapshot?.time, 0);
  assert.deepEqual(layers.layers.map(layer => layer.mesh), committedMeshes);

  failedLoad.reject(new Error('loop texture unavailable'));
  await pending;
  assert.equal(renderer.actionSnapshot?.action, 'Idle');
  assert.equal(renderer.actionSnapshot?.phase, 'Loop');
  assert.equal(renderer.actionSnapshot?.usingIdleFallback, true);
  assert.equal(renderer.lastRebuildDiagnostic?.operation, 'transition');
  assert.equal(renderer.lastRebuildDiagnostic?.requestedAction, 'Wave');
  assert.equal(renderer.lastRebuildDiagnostic?.requestedPhase, 'Loop');
  assert.equal(renderer.lastRebuildDiagnostic?.result, 'idle-fallback');
  assert.match(String(renderer.lastRebuildDiagnostic?.error), /All variants failed/);
  renderer.destroy();
});

test('a failed Idle fallback preserves the last-good transition frame and reports both errors', async () => {
  const dataset = makeHandActionDataset();
  const started = deferred<void>();
  const failedLoad = deferred<Texture>();
  const renderer = new TestRenderer(dataset, async descriptor => {
    if (descriptor.assetId === 'Hand|Fist|R') {
      dataset.animation.actions!.push({
        name: 'Idle',
        clips: [{ name: 'BrokenIdleLoop', phase: 'Loop', dir: 'L', duration: 1 }],
      });
      dataset.animation.clips!.BrokenIdleLoop = { v: 'S', d: 1, f: ['AA=='] };
      started.resolve();
      return failedLoad.promise;
    }
    return pixelTexture();
  });
  await renderer.setLook({ direction: 'R', slots: { Top: 'A' } }, 'Wave', 'Start');
  const layers = visibleLayers(renderer);
  const committedMeshes = layers.layers.map(layer => layer.mesh);

  renderer.update(1000);
  const pending = renderer.pendingUpdate;
  await started.promise;
  failedLoad.reject(new Error('loop texture unavailable'));
  await pending;
  assert.equal(renderer.actionSnapshot?.action, 'Wave');
  assert.equal(renderer.actionSnapshot?.phase, 'Start');
  assert.equal(renderer.actionSnapshot?.time, 0);
  assert.deepEqual(layers.layers.map(layer => layer.mesh), committedMeshes);
  assert.equal(renderer.lastRebuildDiagnostic?.result, 'last-good-preserved');
  assert.match(String(renderer.lastRebuildDiagnostic?.error), /All variants failed/);
  assert.match(String(renderer.lastRebuildDiagnostic?.fallbackError), /Clip frame byte length/);
  renderer.destroy();
});

test('setAction uses the same Idle fallback while retaining a diagnostic rejection', async () => {
  const dataset = makeHandActionDataset();
  const renderer = new TestRenderer(dataset, async descriptor => {
    if (descriptor.assetId === 'Hand|Fist|R') throw new Error('action texture unavailable');
    return pixelTexture();
  });
  await renderer.setLook({ direction: 'R', slots: { Top: 'A' } });
  await assert.rejects(renderer.setAction('Wave', 'Loop'), /All variants failed/);
  assert.equal(renderer.actionSnapshot?.action, 'Idle');
  assert.equal(renderer.actionSnapshot?.phase, 'Loop');
  assert.equal(renderer.lastRebuildDiagnostic?.operation, 'set-action');
  assert.equal(renderer.lastRebuildDiagnostic?.requestedAction, 'Wave');
  assert.equal(renderer.lastRebuildDiagnostic?.result, 'idle-fallback');
  renderer.destroy();
});

test('a look rebuild binds replacement textures before retiring the previous view', async () => {
  const renderer = new TestRenderer(makeDataset(), immediateLoader());
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  const previousSource = visibleLayers(renderer).layers[0]!.mesh.texture.source;
  let rendered = false;
  renderer.fake.onRender = () => {
    if (rendered) return;
    rendered = true;
    assert.equal(previousSource.destroyed, false, 'previous GPU bindings must be replaced before texture cleanup');
  };
  await renderer.setLook({ direction: 'B', slots: { Top: 'A' } });
  assert.equal(rendered, true);
  assert.notEqual(visibleLayers(renderer).layers[0]!.mesh.texture.source, previousSource);
  renderer.destroy();
});

test('destroy is idempotent and releases texture sources only after the GPU renderer is destroyed', async () => {
  const controller = new AbortController();
  const loaded = pixelTexture();
  const loadedSource = loaded.source;
  const renderer = new TestRenderer(makeDataset(), async () => loaded, { signal: controller.signal });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  let appDestroyed = false;
  renderer.fake.onDestroy = () => {
    appDestroyed = true;
    assert.equal(loadedSource.destroyed, false, 'GPU bindings must be released before texture sources');
  };
  controller.abort(new Error('host stopped'));
  assert.throws(() => renderer.render());
  assert.doesNotThrow(() => renderer.destroy());
  assert.doesNotThrow(() => renderer.destroy());
  assert.equal(renderer.fake.destroyCalls, 1);
  assert.equal(appDestroyed, true);
  assert.equal(loadedSource.destroyed, true);
  assert.equal(renderer.isDestroyed, true);
});

function makePortraitDataset(): RuntimeDataset {
  const dataset = makeDataset();
  for (const view of ['F', 'B', 'S'] as const) {
    dataset.rig[view].push({
      node: 'HeadSprite', sort: 5, slot: 'Head', slots: ['Head'], lib: ['Head'], rest: [IDENTITY],
    });
    dataset.idle.frames[view][0].HeadSprite = [IDENTITY];
    dataset.library[`Head|Default|${view}`] = mesh(`Head|Default|${view}`);
  }
  dataset.defaults.sel.Head = 'Default';
  return dataset;
}

test('portrait snapshot crops to head bounds and supersamples before downscaling', async () => {
  const renderer = new TestRenderer(makePortraitDataset(), immediateLoader());
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  renderer.fake.canvas.handler = callback => callback(new Blob(['avatar'], { type: 'image/webp' }));

  await assert.rejects(
    renderer.snapshot({ width: 100, height: 80, portrait: true }),
    /square dimensions/,
  );

  const blob = await renderer.snapshot({ width: 128, height: 128, portrait: true, type: 'image/webp' });
  assert.equal(blob.type, 'image/webp');
  const draw = renderer.fake.canvas.drawCalls.at(-1);
  assert.ok(draw, 'portrait snapshot must draw a cropped source region');
  assert.equal(draw.length, 9);
  const [, sx, sy, size, sizeY, dx, dy, dw, dh] = draw as number[];
  assert.equal(dx, 0);
  assert.equal(dy, 0);
  assert.equal(dw, 128);
  assert.equal(dh, 128);
  assert.ok(sx >= 0 && sy >= 0);
  assert.ok(size > 0 && size === sizeY);
  assert.ok(size < 512, 'crop must be a sub-rectangle of the 4x supersampled frame');
  assert.equal(renderer.fake.screen.width, 64);
  assert.equal(renderer.fake.screen.height, 64);
  renderer.destroy();
});

test('snapshot encodes lossless WebP/PNG at requested dimensions using deterministic Idle', async () => {
  const dataset = makeActionDataset();
  const renderer = new TestRenderer(dataset, immediateLoader());
  const look = { direction: 'R' as const, slots: { Top: 'A' } };
  await renderer.setLook(look, 'Wave', 'Loop');
  renderer.setTime(0.5);
  const expected = skinRequestFrame({ dataset, look, action: 'Idle', phase: 'Loop', time: 0 })[0].positions;
  const calls: Array<{ type: string; quality?: number; width: number; height: number }> = [];
  let previewPositions: number[] = [];
  let mainVisibleDuringEncode = true;
  renderer.fake.canvas.handler = (callback, type, quality) => {
    const root = renderer.fake.stage.children[0] as Container;
    const main = root.children[0] as LayeredContainer;
    const preview = root.children[root.children.length - 1] as LayeredContainer;
    previewPositions = Array.from(preview.layers[0].mesh.vertices);
    mainVisibleDuringEncode = main.visible;
    calls.push({ type, quality, width: renderer.fake.screen.width, height: renderer.fake.screen.height });
    callback(new Blob(['avatar'], { type }));
  };
  const webp = await renderer.snapshot({ width: 128, height: 32, scale: 2, type: 'image/webp', quality: 0.2 });
  assert.equal(webp.type, 'image/webp');
  assert.deepEqual(calls[0], { type: 'image/webp', quality: 0.2, width: 256, height: 64 });
  assert.deepEqual(previewPositions, Array.from(expected));
  assert.equal(mainVisibleDuringEncode, false);
  assert.equal(renderer.fake.screen.width, 64);
  assert.equal(renderer.fake.screen.height, 64);
  assert.equal((renderer.fake.stage.children[0] as Container).children[0].visible, true);
  assert.equal(renderer.actionSnapshot?.action, 'Wave');
  assert.equal(renderer.actionSnapshot?.time, 0.5);

  const png = await renderer.snapshot();
  assert.equal(png.type, 'image/png');
  assert.equal(calls[1].type, 'image/png');
  assert.equal(calls[1].quality, undefined);
  renderer.destroy();
});

test('snapshot restores canvas/root dimensions when encoding fails or WebP is unavailable', async () => {
  const renderer = new TestRenderer(makeDataset(), immediateLoader());
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  renderer.fake.canvas.handler = callback => callback(new Blob(['png'], { type: 'image/png' }));
  await assert.rejects(renderer.snapshot({ width: 100, height: 80, type: 'image/webp' }), /instead of image\/webp/);
  assert.equal(renderer.fake.screen.width, 64);
  assert.equal(renderer.fake.screen.height, 64);
  assert.equal((renderer.fake.stage.children[0] as Container).children[0].visible, true);

  renderer.fake.canvas.handler = () => { throw new Error('encoder failed'); };
  await assert.rejects(renderer.snapshot({ width: 120, height: 90 }), /encoder failed/);
  assert.equal(renderer.fake.screen.width, 64);
  assert.equal(renderer.fake.screen.height, 64);
  assert.equal(renderer.fake.canvas.width, 64);
  assert.equal(renderer.fake.canvas.height, 64);
  renderer.destroy();
});

test('host clock survives the gap between a dataset swap and its next look', async () => {
  const renderer = new TestRenderer(makeDataset(), immediateLoader());
  const look = { direction: 'F' as const, slots: { Top: 'A' } };
  await renderer.setLook(look);
  renderer.replaceDataset(makeDataset());
  assert.doesNotThrow(() => renderer.update(16));
  assert.doesNotThrow(() => renderer.render());
  await renderer.setLook(look);
  assert.doesNotThrow(() => renderer.update(16));
  assert.equal(renderer.actionSnapshot?.action, 'Idle');
  renderer.destroy();
});

test('a dataset swap keeps the previous look animating until the next look commits', async () => {
  const renderer = new TestRenderer(makeDataset(), immediateLoader());
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  renderer.update(100);
  const before = renderer.actionSnapshot!.time;
  renderer.replaceDataset(makeDataset());
  renderer.update(100);
  assert.ok(renderer.actionSnapshot!.time > before);
  renderer.destroy();
});

test('a failed look after a dataset swap leaves the prior animation running', async () => {
  const renderer = new TestRenderer(makeDataset(), async descriptor => {
    if (descriptor.assetId === 'Top|B|B') throw new Error('new look unavailable');
    return pixelTexture();
  });
  await renderer.setLook({ direction: 'F', slots: { Top: 'A' } });
  renderer.replaceDataset(makeDataset());
  await assert.rejects(renderer.setLook({ direction: 'B', slots: { Top: 'B' } }), /All variants failed/);
  const before = renderer.actionSnapshot!.time;
  renderer.update(100);
  assert.ok(renderer.actionSnapshot!.time > before);
  renderer.destroy();
});

function expressionMesh(key: string, count: number): MeshEntry {
  const verts = Array.from({ length: count }, (_, index) => [
    index, index * 0.5, index / 10, index / 20, 1, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const tris = Array.from({ length: count - 2 }, (_, index) => [0, index + 1, index + 2]).flat();
  return { key, asset: asset(key), verts, tris };
}

test('a blink mesh with a different vertex count rebuilds layer geometry instead of overflowing buffers', async () => {
  const dataset = makeDataset();
  const eyesNode = {
    node: 'EyesSprite', sort: 5, slot: 'Eyes', slots: ['Eyes'], lib: ['Eyes'], rest: [IDENTITY],
  };
  const base = mesh('Eyes|Default|F');
  const blink = expressionMesh('Eyes|Closed1|F', 6);
  dataset.library['Eyes|Default|F'] = base;
  dataset.library['Eyes|Closed1|F'] = blink;
  for (const view of ['F', 'B', 'S'] as const) {
    dataset.rig[view].push(eyesNode);
    dataset.idle.frames[view][0].EyesSprite = [IDENTITY];
  }
  const renderer = new TestRenderer(dataset, immediateLoader());
  await renderer.setLook({ direction: 'F', slots: { Top: 'A', Eyes: 'Default' } });
  const layers = visibleLayers(renderer);
  const eyesLayer = () => layers.layers.find(layer => layer.mesh.label === 'EyesSprite')!;
  assert.equal(eyesLayer().mesh.geometry.getBuffer('aPosition').data.length, base.verts.length * 2);

  // Idle-Front blinks at 2.8333s; the closed-eye mesh has a different topology.
  assert.doesNotThrow(() => renderer.setTime(2.9));
  assert.equal(eyesLayer().mesh.geometry.getBuffer('aPosition').data.length, blink.verts.length * 2);
  assert.deepEqual(
    [...eyesLayer().mesh.geometry.getBuffer('aUV').data],
    blink.verts.flatMap(vertex => [Math.fround(vertex[2]), Math.fround(vertex[3])]),
  );

  assert.doesNotThrow(() => renderer.setTime(3.2));
  assert.equal(eyesLayer().mesh.geometry.getBuffer('aPosition').data.length, base.verts.length * 2);
  renderer.destroy();
});

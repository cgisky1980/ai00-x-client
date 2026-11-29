import { Application, Container, Texture } from 'pixi.js';
import { AvatarActionState, actionClipView, heldDirection, heldEvents, heldItemState } from '../animation';
import { artDirOf, expressionMesh } from '../fix16';
import { FACE_STYLES } from '../faceExpressions';
import { LayeredContainer } from '../layeredContainer';
import { avatarColorNumber, createAvatarDyedTexture, dyedTextureKey } from '../coloring';
import { buildPartPlan, deformPart, samplePartSkins, type PartBuild } from '../skinning';
import { TextureCache, type TextureLease } from '../textureCache';
import { encodeLosslessWebp } from '../losslessWebp';
import type {
  ActionSnapshot,
  AssetRef,
  ClipPhase,
  DeformedPart,
  LookInput,
  RendererOptions,
  RendererSnapshotOptions,
  RuntimeDataset,
  SkinRequest,
} from '../types';

export interface RendererRebuildDiagnostic {
  operation: 'transition' | 'set-action';
  requestedAction: string;
  requestedPhase: ClipPhase;
  error: unknown;
  fallbackError?: unknown;
  result: 'idle-fallback' | 'last-good-preserved';
}

/** Nodes that define a portrait's head bounds. HairBack is excluded on purpose:
 * long braids hang past the body and would zoom the portrait out. */
const PORTRAIT_NODES = new Set(['HeadSprite', 'HairSprite', 'HatSprite']);
const PORTRAIT_SUPERSAMPLE = 4;
const PORTRAIT_MIN_FRACTION = 0.25;
const PORTRAIT_PADDING = 1.35;

interface PortraitCrop {
  x: number;
  y: number;
  size: number;
}

function portraitCrop(deformed: readonly DeformedPart[], width: number, height: number): PortraitCrop {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const part of deformed) {
    if (!part.visible || !PORTRAIT_NODES.has(part.part.node)) continue;
    const positions = part.positions;
    for (let index = 0; index < positions.length; index += 2) {
      const x = positions[index];
      const y = positions[index + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const viewport = Math.min(width, height);
  if (!Number.isFinite(minX)) return { x: 0, y: 0, size: viewport };
  const span = Math.max(maxX - minX, maxY - minY) * PORTRAIT_PADDING;
  const size = Math.min(Math.max(span, viewport * PORTRAIT_MIN_FRACTION), viewport);
  const centerX = (minX + maxX) / 2;
  // Sit the frame slightly below the head centre so a little neck line shows.
  const centerY = (minY + maxY) / 2 + size * 0.05;
  return {
    x: Math.min(Math.max(centerX - size / 2, 0), width - size),
    y: Math.min(Math.max(centerY - size / 2, 0), height - size),
    size,
  };
}

interface RebuildRecovery {
  status: 'rebuilt' | 'superseded' | 'idle-fallback' | 'last-good-preserved';
  error?: unknown;
  fallbackError?: unknown;
}

/** PixiJS 8 renderer with an explicitly driven clock; it never starts a ticker. */
export class PixiAvatarRenderer {
  private readonly options: RendererOptions;
  private dataset: RuntimeDataset;
  private app?: Application;
  private cache?: TextureCache;
  private root?: Container;
  private layers?: LayeredContainer;
  private build?: PartBuild;
  private look?: LookInput;
  private request?: SkinRequest;
  /** 动画播放速率（1 = 作者速度）；宿主可按移动速度调速 */
  private playbackSpeed = 1;
  private leases: TextureLease[] = [];
  private textures = new Map<string, Texture>();
  private dyedTextures = new Map<string, Texture>();
  private generation = 0;
  private controller?: AbortController;
  private initPromise?: Promise<void>;
  private pendingTransition?: Promise<void>;
  private rebuildDiagnostic?: RendererRebuildDiagnostic;
  private destroyed = false;
  private readonly logicalWidth: number;
  private readonly logicalHeight: number;
  private readonly displayScale: number;
  private readonly zoom: number;

  constructor(dataset: RuntimeDataset, options: RendererOptions) {
    this.dataset = dataset;
    this.options = options;
    this.logicalWidth = options.width ?? 64;
    this.logicalHeight = options.height ?? 64;
    this.displayScale = options.scale ?? 1;
    this.zoom = options.zoom ?? 1;
    if (!Number.isFinite(this.zoom) || this.zoom <= 0) {
      throw new Error('Avatar zoom must be positive');
    }
    if (!Number.isFinite(this.logicalWidth) || this.logicalWidth <= 0 ||
      !Number.isFinite(this.logicalHeight) || this.logicalHeight <= 0) {
      throw new Error('Avatar logical dimensions must be positive');
    }
    if (!Number.isInteger(this.displayScale) || this.displayScale < 1) {
      throw new Error('Avatar display scale must be a positive integer');
    }
    if (options.resolution !== undefined && (!Number.isFinite(options.resolution) || options.resolution <= 0)) {
      throw new Error('Avatar resolution must be positive');
    }
  }

  /** Test seam: production always creates a real Pixi Application. */
  protected createApplication(): Application {
    return new Application();
  }

  static async create(dataset: RuntimeDataset, options: RendererOptions): Promise<PixiAvatarRenderer> {
    const renderer = new PixiAvatarRenderer(dataset, options);
    await renderer.init();
    return renderer;
  }

  get canvas(): HTMLCanvasElement | undefined { return this.options.application ? undefined : this.app?.canvas; }
  /** Scene root. A shared host positions/scales this container; the runtime never owns the host stage. */
  get view(): Container | undefined { return this.root; }
  get isDestroyed(): boolean { return this.destroyed; }
  get actionSnapshot(): ActionSnapshot | undefined { return this.build?.state.snapshot; }
  get lastRebuildDiagnostic(): RendererRebuildDiagnostic | undefined { return this.rebuildDiagnostic; }
  /** Settles after an action-transition rebuild or its explicit Idle fallback; never rejects. */
  get pendingUpdate(): Promise<void> | undefined { return this.pendingTransition; }

  private async init(): Promise<void> {
    if (this.destroyed) throw new Error('Renderer is destroyed');
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.options.signal?.throwIfAborted();
      const shared = this.options.application;
      if (shared && this.options.canvas) {
        throw new Error('A shared avatar application cannot also own a canvas');
      }
      const app = shared ?? this.createApplication();
      if (!shared) {
        await app.init({
          canvas: this.options.canvas,
          width: this.logicalWidth,
          height: this.logicalHeight,
          // A transparent clear must also have black RGB. Clearing to transparent
          // white makes partially covered PMA edges composite into white halos.
          background: (this.options.backgroundAlpha ?? 0) === 0 ? 0 : this.options.background ?? 0,
          backgroundAlpha: this.options.backgroundAlpha ?? 0,
          antialias: this.options.antialias ?? false,
          autoDensity: false,
          resolution: this.options.resolution ?? 1,
          autoStart: false,
          sharedTicker: false,
          preference: 'webgl',
          preserveDrawingBuffer: true,
          powerPreference: 'high-performance',
        });
      } else if (!app.renderer || !app.stage) {
        throw new Error('Shared avatar application is not initialized');
      }
      if (this.destroyed || this.options.signal?.aborted) {
        if (!shared) app.destroy(false, false);
        throw new Error('Renderer initialization cancelled');
      }
      this.app = app;
      this.cache = new TextureCache(this.options.textureLoader, {
        budgetBytes: this.options.textureBudgetBytes,
        signal: this.options.signal,
      });
      this.root = new Container();
      this.root.label = 'aa-avatar';
      // Keep one rendered texel per logical pixel. Integer enlargement belongs
      // to CSS so geometry is not re-rasterized into a different silhouette.
      this.root.scale.set(1);
      const canvas = app.canvas;
      if (!shared && 'style' in canvas) {
        canvas.style.width = `${this.logicalWidth * this.displayScale}px`;
        canvas.style.height = `${this.logicalHeight * this.displayScale}px`;
        if ((this.options.textureScaleMode ?? 'nearest') === 'nearest') canvas.style.imageRendering = 'pixelated';
      }
      this.layers = new LayeredContainer(this.options.roundPixels ?? true);
      this.root.addChild(this.layers);
      app.stage.sortableChildren = true;
      app.stage.addChild(this.root);
    })();
    return this.initPromise;
  }

  private logicalViewport(): NonNullable<SkinRequest['logical']> {
    return {
      width: this.logicalWidth,
      height: this.logicalHeight,
      centerX: this.logicalWidth / 2,
      pivotY: this.logicalHeight / 2,
      scale: this.zoom,
    };
  }

  /** Atomically replaces the look after every required texture is ready. */
  async setLook(look: LookInput, action = 'Idle', phase: ClipPhase = 'Loop'): Promise<void> {
    await this.init();
    this.assertInitialized();
    const request: SkinRequest = {
      dataset: this.dataset,
      look,
      action,
      phase,
      time: 0,
      logical: this.logicalViewport(),
    };
    if (await this.rebuild(request)) {
      this.look = look;
      this.rebuildDiagnostic = undefined;
    }
  }

  /** Falls back to installed Idle on failure, then rejects so the caller can diagnose the request. */
  async setAction(action: string, phase: ClipPhase = 'Loop'): Promise<void> {
    if (!this.look) throw new Error('Set a look before an action');
    const request: SkinRequest = { ...this.request!, action, phase, time: 0 };
    const recovery = await this.rebuildWithIdleFallback(request, undefined, 'set-action');
    if (recovery.status === 'rebuilt' || recovery.status === 'superseded') return;
    throw recovery.error;
  }

  setTime(seconds: number): void {
    this.assertLive();
    this.build!.state.setTime(seconds);
    this.draw();
  }

  /**
   * 设置动画播放速率（1 = 作者速度）。宿主可用它让步态与移动速度匹配：
   * 例如没有 Run 动作族时，用加速的 Walk 表示跑步。
   */
  setSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed <= 0) return;
    this.playbackSpeed = speed;
    this.build?.state.setSpeed(speed);
  }

  private assertInitialized(): void {
    if (this.destroyed) throw new Error('Renderer is destroyed');
    this.options.signal?.throwIfAborted();
    if (!this.app || !this.cache || !this.layers) throw new Error('Renderer is not initialized');
  }

  private assertLive(): void {
    this.assertInitialized();
    if (!this.request || !this.build) throw new Error('Renderer is not initialized with a look');
  }

  /** Returns false only when a newer generation (or destroy) won the race. */
  /** Swaps the assembled dataset while keeping the Pixi application, canvas and texture cache.
   * The last committed build keeps animating until setLook() atomically commits the new look;
   * a failed rebuild therefore freezes nothing and leaves the previous frame alive. */
  replaceDataset(dataset: RuntimeDataset): void {
    if (this.destroyed) throw new Error('Renderer is destroyed');
    const current = this.dataset as RuntimeDataset & { graphRevision?: string };
    const next = dataset as RuntimeDataset & { graphRevision?: string };
    if (current.graphRevision !== next.graphRevision) {
      throw new Error('Renderer dataset graph revision mismatch');
    }
    this.dataset = dataset;
  }

  private async rebuild(request: SkinRequest, suppliedState?: AvatarActionState): Promise<boolean> {
    this.assertInitialized();
    const token = ++this.generation;
    this.controller?.abort(new Error('Superseded avatar rebuild'));
    const controller = new AbortController();
    this.controller = controller;
    const parentAbort = () => controller.abort(this.options.signal?.reason);
    this.options.signal?.addEventListener('abort', parentAbort, { once: true });
    const pendingLeases: TextureLease[] = [];
    let dyedTextures: Map<string, Texture> | undefined;
    try {
      this.options.signal?.throwIfAborted();
      const state = suppliedState;
      const build = buildPartPlan(request, state);
      build.state.setSpeed(this.playbackSpeed);
      if (!state) {
        build.state.setTime(request.time);
        build.state.setPlaying(true);
      }
      const assets = this.collectAssets(build, request);
      const unique = [...new Map(assets.map(asset => [asset.pixelDigest, asset])).values()];
      const results = await Promise.allSettled(unique.map(asset => this.cache!.acquire(asset, controller.signal)));
      const failure = results.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      const leases = results.map(result => {
        if (result.status !== 'fulfilled') throw new Error('Unreachable texture acquisition state');
        return result.value;
      });
      pendingLeases.push(...leases);
      controller.signal.throwIfAborted();
      if (token !== this.generation || this.destroyed) return false;

      const rawTextures = new Map<string, Texture>();
      for (const lease of leases) {
        // Golden comparisons explicitly request the source renderer's linear
        // sampling and unsnapped geometry. Production defaults to nearest.
        lease.texture.source.scaleMode = this.options.textureScaleMode ?? 'nearest';
        lease.texture.source.addressMode = 'clamp-to-edge';
        // Fallback variants retain the canonical pixelDigest key.
        rawTextures.set(lease.asset.pixelDigest, lease.texture);
      }
      dyedTextures = this.createDyedTextures(build, rawTextures);
      const scaleMode = this.options.textureScaleMode ?? 'nearest';
      dyedTextures.forEach(texture => {
        texture.source.scaleMode = scaleMode;
        texture.source.addressMode = 'clamp-to-edge';
      });
      const textures = new Map([...rawTextures, ...dyedTextures]);
      const deformed = this.deform(build, textures, request);
      const oldLeases = this.leases;
      const oldDyedTextures = this.dyedTextures;
      this.layers!.rebuild(deformed, textures);
      this.leases = pendingLeases.splice(0);
      this.dyedTextures = dyedTextures;
      this.build = build;
      this.request = request;
      this.textures = textures;
      // Bind the replacement textures before retiring the previous set. Otherwise
      // Pixi can still hold the old sources in a GPU bind group when they are
      // destroyed, producing warnings and a one-frame edge flash on view swaps.
      this.draw();
      oldLeases.forEach(lease => lease.release());
      oldDyedTextures.forEach(texture => texture.destroy(true));
      return true;
    } catch (error) {
      pendingLeases.forEach(lease => lease.release());
      dyedTextures?.forEach(texture => texture.destroy(true));
      if (token !== this.generation || this.destroyed) return false;
      this.options.signal?.throwIfAborted();
      throw error;
    } finally {
      this.options.signal?.removeEventListener('abort', parentAbort);
    }
  }

  private async rebuildWithIdleFallback(
    request: SkinRequest,
    state: AvatarActionState | undefined,
    operation: RendererRebuildDiagnostic['operation'],
  ): Promise<RebuildRecovery> {
    let error: unknown;
    try {
      if (await this.rebuild(request, state)) {
        this.rebuildDiagnostic = undefined;
        return { status: 'rebuilt' };
      }
      return { status: 'superseded' };
    } catch (caught) {
      error = caught;
    }

    if (this.destroyed || this.options.signal?.aborted || !this.request) return { status: 'superseded', error };
    const fallbackRequest: SkinRequest = { ...this.request, action: 'Idle', phase: 'Loop', time: 0 };
    try {
      if (await this.rebuild(fallbackRequest)) {
        this.rebuildDiagnostic = {
          operation,
          requestedAction: request.action ?? 'Idle',
          requestedPhase: request.phase ?? 'Loop',
          error,
          result: 'idle-fallback',
        };
        return { status: 'idle-fallback', error };
      }
      return { status: 'superseded', error };
    } catch (fallbackError) {
      if (this.destroyed || this.options.signal?.aborted) return { status: 'superseded', error, fallbackError };
      this.rebuildDiagnostic = {
        operation,
        requestedAction: request.action ?? 'Idle',
        requestedPhase: request.phase ?? 'Loop',
        error,
        fallbackError,
        result: 'last-good-preserved',
      };
      return { status: 'last-good-preserved', error, fallbackError };
    }
  }

  private createDyedTextures(build: PartBuild, raw: ReadonlyMap<string, Texture>): Map<string, Texture> {
    const output = new Map<string, Texture>();
    try {
      for (const part of build.parts) {
        if (!part.asset || !part.palette) continue;
        const key = dyedTextureKey(part.asset, part.maskAsset, part.slot, part.style, part.palette);
        if (output.has(key)) continue;
        const texture = createAvatarDyedTexture(
          raw.get(part.asset.pixelDigest)!,
          part.maskAsset ? raw.get(part.maskAsset.pixelDigest) : undefined,
          part.palette,
        );
        if (texture) output.set(key, texture);
      }
      return output;
    } catch (error) {
      output.forEach(texture => texture.destroy(true));
      throw error;
    }
  }

  private collectAssets(build: PartBuild, request: SkinRequest): AssetRef[] {
    const assets = build.parts.flatMap(part => [part.asset, part.maskAsset].filter((asset): asset is AssetRef => !!asset));
    const held = this.dataset.held;
    if (held) {
      const action = build.state.snapshot.action;
      const definition = this.dataset.animation.actions?.find(candidate =>
        candidate.name.toLowerCase() === action.toLowerCase());
      const clipNames = new Set<string>(['Idle']);
      for (const meta of definition?.clips ?? []) {
        if (actionClipView(meta) === build.view) clipNames.add(meta.name);
      }
      if (build.state.snapshot.clipName) clipNames.add(build.state.snapshot.clipName);
      const ids = new Set<number>();
      for (const clipName of clipNames) {
        const current = heldItemState(held, clipName, 0, build.view);
        ids.add(current.L);
        ids.add(current.R);
        for (const [, , id] of heldEvents(held, clipName)) ids.add(id);
      }
      const assetDirection = heldDirection(this.dataset, build.view, build.direction);
      for (const id of ids) {
        const asset = held.items[String(id)]?.dirs[assetDirection]?.asset;
        if (asset) assets.push(asset);
      }
    }

    // Face expressions are swapped per frame without rebuilding the plan, so
    // every style used by a face event must be resident up front.
    const expressionDirection = artDirOf(build.direction);
    const expressionStyles = new Set<string>();
    for (const style of Object.values(FACE_STYLES)) {
      if (style.eyes) expressionStyles.add(style.eyes);
      if (style.mouth) expressionStyles.add(style.mouth);
    }
    for (const style of expressionStyles) {
      const hit = expressionMesh(this.dataset, style, expressionDirection);
      if (hit?.entry.asset) assets.push(hit.entry.asset);
      if (hit?.entry.maskAsset) assets.push(hit.entry.maskAsset);
    }

    // Snapshot previews always use installed Idle at time zero, independently of playback.
    const idleRequest: SkinRequest = { ...request, action: 'Idle', phase: 'Loop', time: 0 };
    const idleBuild = buildPartPlan(idleRequest);
    for (const part of idleBuild.parts) {
      if (part.asset) assets.push(part.asset);
      if (part.maskAsset) assets.push(part.maskAsset);
    }
    return assets;
  }

  private deform(build: PartBuild, textures: ReadonlyMap<string, Texture>, request: SkinRequest): DeformedPart[] {
    const pose = build.state.pose(build.view, this.dataset.idle);
    samplePartSkins(request, build, pose);
    return build.parts.map((part, index) => {
      const deformed = deformPart(part, build.logical, build.direction, build.camera);
      deformed.zIndex = part.sort * 100 + index;
      if (part.asset && part.palette) {
        const key = dyedTextureKey(part.asset, part.maskAsset, part.slot, part.style, part.palette);
        if (textures.has(key)) {
          deformed.textureKey = key;
          deformed.tint = 0xffffff;
        } else {
          deformed.textureKey = part.asset.pixelDigest;
          deformed.tint = avatarColorNumber(part.palette.primary);
        }
      }
      if (part.asset && !textures.has(part.asset.pixelDigest)) deformed.visible = false;
      return deformed;
    });
  }

  /** The only animation clock. deltaMS is milliseconds supplied by the host. */
  update(deltaMS: number): void {
    this.options.signal?.throwIfAborted();
    if (this.destroyed) throw new Error('Renderer is destroyed');
    // A dataset swap briefly clears the build until its next look is ready;
    // host clocks keep ticking through that window and must not die.
    if (!this.build || !this.request) return;
    // Keep the committed mesh/state untouched until the transition rebuild succeeds.
    if (this.pendingTransition) return;
    const nextState = this.build!.state.clone();
    if (!nextState.update(deltaMS)) {
      this.build!.state.update(deltaMS);
      this.draw(!this.options.application);
      return;
    }
    const snapshot = nextState.snapshot;
    const request: SkinRequest = {
      ...this.request!,
      action: snapshot.action,
      phase: snapshot.phase,
      time: snapshot.time,
    };
    const pending = this.rebuildWithIdleFallback(request, nextState, 'transition')
      .then(() => undefined, () => undefined);
    this.pendingTransition = pending;
    void pending.then(() => {
      if (this.pendingTransition === pending) this.pendingTransition = undefined;
    });
    this.draw(!this.options.application);
  }

  private draw(render = true): void {
    if (!this.app || !this.build || !this.layers || this.destroyed || !this.request) return;
    this.layers.update(this.deform(this.build, this.textures, this.request), this.textures);
    if (render) this.app.render();
  }

  render(): void {
    this.options.signal?.throwIfAborted();
    if (this.destroyed) throw new Error('Renderer is destroyed');
    // No-op while no look is committed; the host clock schedules the next frame.
    if (!this.build || !this.request) return;
    this.draw();
  }

  protected createSnapshotCanvas(width: number, height: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Snapshot capture context is unavailable');
    return canvas;
  }

  /** Browser capture/codec boundary; hosts and tests can provide a platform canvas. */
  protected async encodeSnapshotCanvas(
    canvas: HTMLCanvasElement,
    type: 'image/png' | 'image/webp',
    quality?: number,
  ): Promise<Blob> {
    if (type === 'image/webp') {
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Snapshot capture context is unavailable');
      return encodeLosslessWebp(
        context.getImageData(0, 0, canvas.width, canvas.height),
        quality,
      );
    }
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        result => result ? resolve(result) : reject(new Error('Canvas snapshot failed')),
        'image/png',
      );
    });
  }

  async snapshot(options: RendererSnapshotOptions = {}): Promise<Blob> {
    this.assertLive();
    if (this.options.application) {
      throw new Error('Avatar snapshots require a renderer-owned canvas, not a shared world application');
    }
    const app = this.app!;
    const root = this.root!;
    const layers = this.layers!;
    const width = options.width ?? this.logicalWidth;
    const height = options.height ?? this.logicalHeight;
    const outputScale = options.scale ?? 1;
    const type = options.type ?? 'image/png';
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 ||
      !Number.isFinite(outputScale) || outputScale <= 0) {
      throw new Error('Invalid snapshot dimensions');
    }
    const pixelWidth = width * outputScale;
    const pixelHeight = height * outputScale;
    if (!Number.isSafeInteger(pixelWidth) || !Number.isSafeInteger(pixelHeight) ||
        pixelWidth < 1 || pixelHeight < 1 || pixelWidth > 8192 || pixelHeight > 8192 ||
        pixelWidth * pixelHeight > 4_000_000) {
      throw new Error('Invalid snapshot pixel dimensions');
    }
    if (type !== 'image/png' && type !== 'image/webp') throw new Error(`Unsupported snapshot type ${String(type)}`);
    if (options.quality !== undefined && (!Number.isFinite(options.quality) || options.quality < 0 || options.quality > 1)) {
      throw new Error('Snapshot quality must be between zero and one');
    }

    const portrait = options.portrait === true;
    if (portrait && width !== height) {
      throw new Error('Portrait snapshots require square dimensions');
    }
    const supersample = portrait ? PORTRAIT_SUPERSAMPLE : 1;
    const renderWidth = pixelWidth * supersample;
    const renderHeight = pixelHeight * supersample;
    if (renderWidth * renderHeight > 16_000_000) {
      throw new Error('Invalid portrait snapshot dimensions');
    }

    const oldScaleX = root.scale.x;
    const oldScaleY = root.scale.y;
    const oldWidth = app.screen.width;
    const oldHeight = app.screen.height;
    const oldVisible = layers.visible;
    const previewState = new AvatarActionState(this.dataset);
    previewState.setDirection(this.request!.look.direction);
    previewState.select('Idle', 'Loop');
    previewState.setTime(0);
    const previewRequest: SkinRequest = { ...this.request!, action: 'Idle', phase: 'Loop', time: 0 };
    const previewBuild = buildPartPlan(previewRequest, previewState);
    const deformed = this.deform(previewBuild, this.textures, previewRequest);
    const preview = new LayeredContainer(this.options.roundPixels ?? true);
    preview.rebuild(deformed, this.textures);

    try {
      layers.visible = false;
      root.addChild(preview);
      root.scale.set(
        width / this.logicalWidth * outputScale * supersample,
        height / this.logicalHeight * outputScale * supersample,
      );
      app.renderer.resize(renderWidth, renderHeight);
      app.render();
      const capture = this.createSnapshotCanvas(pixelWidth, pixelHeight);
      const context = capture.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Snapshot capture context is unavailable');
      if (portrait) {
        const crop = portraitCrop(deformed, width, height);
        const factor = renderWidth / width;
        context.drawImage(
          app.canvas,
          crop.x * factor,
          crop.y * factor,
          crop.size * factor,
          crop.size * factor,
          0,
          0,
          pixelWidth,
          pixelHeight,
        );
      } else {
        context.drawImage(app.canvas, 0, 0, renderWidth, renderHeight, 0, 0, pixelWidth, pixelHeight);
      }
      const blob = await this.encodeSnapshotCanvas(capture, type, options.quality);
      if (blob.type.toLowerCase() !== type) {
        throw new Error(`Snapshot encoder returned ${blob.type || 'an unknown type'} instead of ${type}`);
      }
      return blob;
    } finally {
      if (preview.parent) preview.parent.removeChild(preview);
      preview.destroy();
      layers.visible = oldVisible;
      root.scale.set(oldScaleX, oldScaleY);
      app.renderer.resize(oldWidth, oldHeight);
      app.render();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    this.controller?.abort(new Error('Renderer destroyed'));
    const root = this.root;
    this.root = undefined;
    this.layers = undefined;
    if (root?.parent) root.parent.removeChild(root);
    root?.destroy({ children: true });
    // Tear down GPU bindings before releasing texture sources. Destroying a
    // still-bound WebP source first makes Pixi warn and can transiently break
    // the next preview frame during rapid direction/look changes.
    const app = this.app;
    this.app = undefined;
    if (!this.options.application) app?.destroy(false, false);
    this.leases.forEach(lease => lease.release());
    this.leases = [];
    this.textures.clear();
    this.dyedTextures.forEach(texture => texture.destroy(true));
    this.dyedTextures.clear();
    this.cache?.destroy();
    this.build = undefined;
    this.look = undefined;
    this.request = undefined;
    this.pendingTransition = undefined;
    this.rebuildDiagnostic = undefined;
  }
}

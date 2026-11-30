import {
  IDENTITY,
  authoredView,
  lerpMatrices,
  matInv,
  matMul,
  matT,
  sampleMatrix,
  sampleNumeric,
  sampleTrack,
} from './math';
import { faceExpressionAt, idleClipName, type FaceExpression } from './faceExpressions';
import { sampleDeformTracks } from './deform';
import type {
  ActionClipMeta,
  ActionSnapshot,
  AffineMatrix,
  AnimationSpec,
  ArtDirection,
  AuthoredView,
  BakedClip,
  ClipPhase,
  Direction,
  Hand,
  HeldDataset,
  HeldItemDirection,
  PartPlan,
  RuntimeDataset,
  SkinRequest,
} from './types';

const HAND_EVENTS: Record<string, string> = {
  HandsDefault: 'Default',
  AnimEvent_Reset_BothHands: 'Default',
  Hands_SideFists: 'SideFist',
  Hands_Fists: 'Fist',
  Hands_ItemHeld: 'ItemHeld',
  AnimEvent_Hands_ItemHeld: 'ItemHeld',
};
const HOLD_WORDS = /eat|drink|hold|carry|use|work|clean|paint|write|read|fish|garden|craft|cook|phone|book/i;
const FIGHT_WORDS = /angry|fist|fight|punch|gym|dumbell/i;

function decodeBase64(input: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input)) {
    throw new Error('Invalid base64 clip frame');
  }
  if (typeof atob !== 'function') throw new Error('Browser base64 decoding is unavailable');
  const binary = atob(input);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function descriptorFor(spec: AnimationSpec, view: AuthoredView): { n: string[]; k: number[] } {
  const descriptor = spec.views[view];
  if (!descriptor || descriptor.n.length !== descriptor.k.length || descriptor.n.length === 0) {
    throw new Error(`Invalid animation descriptor for ${view}`);
  }
  if (descriptor.k.some(count => !Number.isInteger(count) || count < 0)) {
    throw new Error(`Invalid animation node counts for ${view}`);
  }
  if (new Set(descriptor.n).size !== descriptor.n.length) throw new Error(`Duplicate animation node for ${view}`);
  return descriptor;
}

/** Strict i16 LE decode; truncation is a content error, never a partially usable pose. */
export function decodeClipFrame(encoded: string, view: AuthoredView, spec: AnimationSpec): Record<string, AffineMatrix[]> {
  const bytes = decodeBase64(encoded);
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const descriptor = descriptorFor(spec, view);
  const count = descriptor.k.reduce((total, value) => total + value, 0) * 6;
  if (bytes.byteLength !== count * 2) {
    throw new Error(`Clip frame byte length ${bytes.byteLength}, expected ${count * 2}`);
  }
  let position = 0;
  const output: Record<string, AffineMatrix[]> = {};
  descriptor.n.forEach((node, index) => {
    const matrices: AffineMatrix[] = [];
    for (let matrixIndex = 0; matrixIndex < descriptor.k[index]; matrixIndex++) {
      const values = Array.from({ length: 6 }, () => {
        const value = data.getInt16(position, true) / 10000;
        position += 2;
        return value;
      });
      matrices.push([values[0], values[1], values[2], values[3], values[4], values[5]]);
    }
    output[node] = matrices;
  });
  return output;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  if (typeof btoa !== 'function') throw new Error('Browser base64 encoding is unavailable');
  return btoa(binary);
}

/** Strict i16 LE encode; inverse of decodeClipFrame for authored/edited poses. */
export function encodeClipFrame(pose: Record<string, AffineMatrix[]>, view: AuthoredView, spec: AnimationSpec): string {
  const descriptor = descriptorFor(spec, view);
  const matrixCount = descriptor.k.reduce((total, value) => total + value, 0);
  const bytes = new Uint8Array(matrixCount * 6 * 2);
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let position = 0;
  descriptor.n.forEach((node, index) => {
    const matrices = pose[node];
    if (!Array.isArray(matrices) || matrices.length !== descriptor.k[index]) {
      throw new Error(`Clip node ${node} must contain ${descriptor.k[index]} matrices`);
    }
    for (const matrix of matrices) {
      if (!saneMatrix(matrix)) throw new Error(`Invalid clip pose for ${node}`);
      for (const value of matrix) {
        const scaled = Math.round(value * 10000);
        if (scaled < -32768 || scaled > 32767) throw new Error(`Clip value out of range for ${node}`);
        data.setInt16(position, scaled, true);
        position += 2;
      }
    }
  });
  return encodeBase64(bytes);
}

function saneMatrix(matrix: AffineMatrix): boolean {
  return matrix.length === 6 && matrix.every(Number.isFinite) &&
    Math.abs(matrix[0]) <= 1.35 && Math.abs(matrix[1]) <= 1.35 &&
    Math.abs(matrix[3]) <= 1.35 && Math.abs(matrix[4]) <= 1.35 &&
    Math.abs(matrix[2]) <= 1.15 && Math.abs(matrix[5]) <= 1.15;
}

function validateFrame(frame: Record<string, AffineMatrix[]>, spec: AnimationSpec, view: AuthoredView, key: string): void {
  const descriptor = descriptorFor(spec, view);
  for (const [node, matrices] of Object.entries(frame)) {
    const index = descriptor.n.indexOf(node);
    if (index < 0) throw new Error(`Unknown clip node ${node} in ${key}`);
    if (!Array.isArray(matrices) || matrices.length !== descriptor.k[index]) {
      throw new Error(`Incomplete clip node ${node} in ${key}`);
    }
    if (!matrices.every(saneMatrix)) throw new Error(`Invalid clip pose ${key}`);
  }
}

function phaseOf(meta: ActionClipMeta): ClipPhase {
  if (meta.phase === 'Start' || meta.phase === 'Loop' || meta.phase === 'End') return meta.phase;
  if (/start/i.test(meta.name)) return 'Start';
  if (/loop/i.test(meta.name)) return 'Loop';
  if (/end/i.test(meta.name)) return 'End';
  return 'End';
}

export function actionClipView(meta: ActionClipMeta): AuthoredView {
  return meta.dir === 'L' || meta.dir === 'R' ? 'S' : meta.dir ?? 'F';
}

function clipDuration(meta: ActionClipMeta, baked: BakedClip): number {
  if (!Number.isFinite(baked.d) || baked.d <= 0) throw new Error(`Invalid duration for clip ${meta.name}`);
  if (meta.duration !== undefined && (!Number.isFinite(meta.duration) || meta.duration <= 0)) {
    throw new Error(`Invalid duration for clip ${meta.name}`);
  }
  if (meta.duration !== undefined && Math.abs(meta.duration - baked.d) > 1e-6) {
    throw new Error(`Conflicting durations for clip ${meta.name}`);
  }
  return meta.duration ?? baked.d;
}

export class AvatarActionState {
  private actionName = 'Idle';
  private phase: ClipPhase = 'Loop';
  private clip: ActionClipMeta | null = null;
  private baked: BakedClip | null = null;
  private time = 0;
  private playing = true;
  private speed = 1;
  private fallback = true;
  private handStyle: string | null = null;
  private currentDirection: Direction = 'F';
  private readonly decoded = new Map<string, Record<string, AffineMatrix[]>>();
  private readonly spec: AnimationSpec;
  private readonly idle: RuntimeDataset['idle'];
  private readonly dataset: RuntimeDataset;

  constructor(dataset: RuntimeDataset) {
    this.dataset = dataset;
    this.spec = dataset.animation;
    this.idle = dataset.idle;
    this.select('Idle');
  }

  /** Copy playback state without mutating the committed state during an async rebuild. */
  clone(): AvatarActionState {
    const copy = new AvatarActionState(this.dataset);
    copy.actionName = this.actionName;
    copy.phase = this.phase;
    copy.clip = this.clip;
    copy.baked = this.baked;
    copy.time = this.time;
    copy.playing = this.playing;
    copy.speed = this.speed;
    copy.fallback = this.fallback;
    copy.handStyle = this.handStyle;
    copy.currentDirection = this.currentDirection;
    copy.decoded.clear();
    for (const [key, frame] of this.decoded) copy.decoded.set(key, frame);
    return copy;
  }

  get snapshot(): ActionSnapshot {
    return {
      action: this.actionName,
      phase: this.phase,
      clipName: this.clip?.name ?? null,
      view: authoredView(this.currentDirection),
      time: this.time,
      duration: this.duration,
      playing: this.playing,
      usingIdleFallback: this.fallback,
      handStyle: this.handStyle,
    };
  }

  /** Expression sprites active at the current clip/time, rebuilt every sample. */
  faceExpression(): FaceExpression | null {
    const view = authoredView(this.currentDirection);
    const clipName = this.clip?.name ?? (this.fallback ? idleClipName(view) : null);
    return faceExpressionAt(view, clipName, this.time);
  }

  get phaseDuration(): number {
    if (this.clip && this.baked) return clipDuration(this.clip, this.baked);
    const duration = this.idle.duration?.[authoredView(this.currentDirection)];
    return duration !== undefined && Number.isFinite(duration) && duration > 0 ? duration : 4;
  }

  get duration(): number { return this.phaseDuration; }

  select(action: string, phase: ClipPhase = 'Loop'): void {
    if (phase !== 'Start' && phase !== 'Loop' && phase !== 'End') throw new Error(`Invalid action phase ${String(phase)}`);
    const requested = action || 'Idle';
    const definition = this.spec.actions?.find(candidate => candidate.name.toLowerCase() === requested.toLowerCase());
    const view = authoredView(this.currentDirection);
    const decoded = new Map<string, Record<string, AffineMatrix[]>>();
    const validated = new Map<ActionClipMeta, BakedClip>();

    if (definition) {
      // Validate every installed phase for this view before accepting the action. A broken End
      // clip must not be discovered halfway through playback.
      for (const meta of definition.clips) {
        if (actionClipView(meta) !== view) continue;
        const baked = this.spec.clips?.[meta.name];
        if (!baked) continue; // missing optional phase; deterministic fallback/transition skips it
        if (baked.v !== view) throw new Error(`Clip ${meta.name} view ${baked.v} does not match ${view}`);
        if (baked.f.length === 0) throw new Error(`Clip ${meta.name} has no frames`);
        clipDuration(meta, baked);
        baked.f.forEach((frame, index) => {
          const key = `${meta.name}#${view}#${index}`;
          const pose = typeof frame === 'string' ? decodeClipFrame(frame, view, this.spec) : frame;
          validateFrame(pose, this.spec, view, key);
          decoded.set(key, pose);
        });
        validated.set(meta, baked);
      }
    }

    const selected = definition?.clips.find(meta => actionClipView(meta) === view && phaseOf(meta) === phase);
    const selectedBaked = selected ? validated.get(selected) : undefined;
    this.actionName = definition?.name ?? requested;
    this.phase = phase;
    this.time = 0;
    this.playing = true;
    this.clip = selectedBaked ? selected ?? null : null;
    this.baked = selectedBaked ?? null;
    this.fallback = !selectedBaked;
    this.handStyle = null;
    this.decoded.clear();
    if (selectedBaked) {
      for (const [key, frame] of decoded) this.decoded.set(key, frame);
    } else {
      // Only the installed Idle dataset is a fallback. Never substitute another action phase.
      this.actionName = 'Idle';
      this.phase = 'Loop';
    }
    this.updateHandStyle();
  }

  setDirection(direction: Direction): void {
    if (direction === this.currentDirection) return;
    const previousView = authoredView(this.currentDirection);
    this.currentDirection = direction;
    // L and R share SideView clip data and retain local playback time.
    if (authoredView(direction) !== previousView) this.select(this.actionName, this.phase);
  }

  setTime(seconds: number): void {
    const time = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    this.time = Math.min(time, this.phaseDuration);
    this.playing = false;
    this.updateHandStyle();
  }

  setSpeed(speed: number): void {
    if (Number.isFinite(speed) && speed > 0) this.speed = speed;
  }

  setPlaying(playing: boolean): void { this.playing = playing; }

  /** Returns true on any deterministic Start -> Loop -> End phase transition. */
  update(deltaMS: number): boolean {
    let transitioned = false;
    if (this.playing && Number.isFinite(deltaMS)) {
      this.time += Math.max(0, deltaMS) / 1000 * this.speed;
      for (let guard = 0; guard < 4 && this.playing; guard++) {
        const duration = this.phaseDuration;
        if (this.time < duration) break;
        const overflow = this.time - duration;
        if (this.phase === 'Start') {
          const next: ClipPhase | null = this.hasPhase('Loop') ? 'Loop' : this.hasPhase('End') ? 'End' : null;
          if (!next) { this.time = duration; this.playing = false; break; }
          this.select(this.actionName, next);
          this.time = overflow;
          transitioned = true;
        } else if (this.phase === 'Loop') {
          if (this.hasPhase('End')) {
            this.select(this.actionName, 'End');
            this.time = overflow;
            transitioned = true;
          } else if (this.clip?.loop === false) {
            this.time = duration;
            this.playing = false;
          } else {
            this.time %= duration;
          }
        } else {
          this.time = duration;
          this.playing = false;
        }
      }
    }
    this.updateHandStyle();
    return transitioned;
  }

  private hasPhase(phase: ClipPhase): boolean {
    const definition = this.spec.actions?.find(candidate => candidate.name.toLowerCase() === this.actionName.toLowerCase());
    const view = authoredView(this.currentDirection);
    return !!definition?.clips.some(meta => actionClipView(meta) === view && phaseOf(meta) === phase && this.spec.clips?.[meta.name]);
  }

  private updateHandStyle(): void {
    if (!this.clip) {
      this.handStyle = null;
      return;
    }
    let style: string | null = null;
    const name = this.actionName.toLowerCase();
    const events = [...(this.spec.events?.[this.clip.name] ?? [])].sort((a, b) => a[0] - b[0]);
    for (const [at, event] of events) {
      if (at > this.time + 1e-6) break;
      if (HAND_EVENTS[event]) style = HAND_EVENTS[event];
      else if (/sidefist/i.test(event)) style = 'SideFist';
      else if (/fist/i.test(event)) style = 'Fist';
      else if (/itemheld|grab|hold/i.test(event)) style = 'ItemHeld';
      else if (/reset.*hand|handsdefault/i.test(event)) style = 'Default';
      else if (/ChangeHands/i.test(event)) style = HOLD_WORDS.test(name) ? 'ItemHeld' : FIGHT_WORDS.test(name) ? 'Fist' : 'SideFist';
    }
    this.handStyle = style;
  }

  private frame(encoded: string | Record<string, AffineMatrix[]>, index: number): Record<string, AffineMatrix[]> {
    if (typeof encoded !== 'string') return encoded;
    const key = `${this.clip?.name}#${authoredView(this.currentDirection)}#${index}`;
    const cached = this.decoded.get(key);
    if (!cached) throw new Error(`Missing validated clip pose ${key}`);
    return cached;
  }

  /** Sparse action matrices overlay Idle frame zero. No procedural bob or rotation. */
  pose(view: AuthoredView, idle: RuntimeDataset['idle']): Record<string, AffineMatrix[]> {
    const base = idle.frames[view]?.[0] ?? {};
    const output: Record<string, AffineMatrix[]> = { ...base };
    if (this.baked?.v === view && this.baked.f.length > 0) {
      const sample = sampleTrack(this.baked.f, this.time, this.phaseDuration);
      const first = this.frame(this.baked.f[sample.index], sample.index);
      const second = this.frame(this.baked.f[sample.next], sample.next);
      for (const [node, matrices] of Object.entries(first)) {
        output[node] = first === second ? matrices : lerpMatrices(matrices, second[node] ?? matrices, sample.fraction);
      }
      return output;
    }

    const frames = idle.frames[view] ?? [];
    if (frames.length > 0) {
      const duration = idle.duration?.[view] ?? 4;
      const sample = sampleTrack(frames, this.time, duration);
      for (const [node, first] of Object.entries(frames[sample.index])) {
        const second = frames[sample.next][node];
        if (second) output[node] = lerpMatrices(first, second, sample.fraction);
      }
    }
    return output;
  }

  /** Per-mesh vertex offsets for the active clip; null when the clip has none. */
  deformSample(): Map<string, Float32Array> | null {
    const baked = this.baked;
    if (this.fallback || !baked?.dt || baked.dt.tracks.length === 0) return null;
    return sampleDeformTracks(baked.dt, this.time, this.phaseDuration, this.clip?.loop ?? false);
  }
}

export function heldDirection(dataset: RuntimeDataset, view: AuthoredView, direction: Direction): ArtDirection {
  if (direction === 'L') return 'R';
  if (direction === 'R') return 'L';
  return dataset.held?.viewmap[view] ?? view;
}

/**
 * PhoneCall Back's authored ItemSprite and gate tracks are on L, while its exported
 * event says R. Normalize only that known family; all times and IDs remain verbatim.
 */
export function heldEvents(held: HeldDataset | undefined, clipName: string | null): Array<[number, Hand, number]> {
  if (!held || !clipName) return [];
  return (held.events[clipName] ?? []).map(([at, hand, id]) =>
    /^_?anim_PhoneCall(?:Start|Loop|End)-Back$/i.test(clipName) && hand === 'R' ? [at, 'L', id] : [at, hand, id]);
}

export function heldItemState(held: HeldDataset | undefined, clipName: string | null, time: number, view: AuthoredView): Record<Hand, number> {
  const current: Record<Hand, number> = { R: 0, L: 0 };
  if (!held || !clipName) return current;
  const assigned: Record<Hand, boolean> = { R: false, L: false };

  const applyPrevious = (name: string, visited: Set<string>): void => {
    if (visited.has(name)) return;
    visited.add(name);
    for (const previous of held.pre?.[name] ?? []) applyPrevious(previous, visited);
    for (const [, hand, id] of heldEvents(held, name)) {
      current[hand] = id;
      assigned[hand] = true;
    }
  };
  // A previous phase contributes its final held state; current-phase events remain time-gated.
  const visited = new Set<string>([clipName]);
  for (const previous of held.pre?.[clipName] ?? []) applyPrevious(previous, visited);

  let seed = held.seed?.[clipName];
  if (seed && !Array.isArray(seed)) seed = seed[view];
  for (const [hand, id] of seed ?? []) if (!assigned[hand]) current[hand] = id;
  const events = heldEvents(held, clipName).slice().sort((a, b) => a[0] - b[0]);
  for (const [at, hand, id] of events) if (at <= time + 1e-6) current[hand] = id;
  return current;
}

export function heldQuad(direction: HeldItemDirection, ppu = 1): number[][] {
  // Held item geometry is authored in texture pixels; skin matrices are in world
  // units, so convert with the held palette's pixels-per-unit.
  const scale = 1 / ppu;
  const x0 = (direction.ox - direction.px * direction.rw) * scale;
  const y0 = (direction.oy - direction.py * direction.rh) * scale;
  const w = direction.w * scale;
  const h = direction.h * scale;
  return [
    [x0, -y0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0],
    [x0 + w, -y0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0],
    [x0, -(y0 + h), 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
    [x0 + w, -(y0 + h), 1, 0, 1, 0, 0, 0, 0, 0, 0, 0],
  ];
}

export interface HeldSample {
  id: number;
  gate: number;
  sort: number;
  flipX: boolean;
  flipY: boolean;
  direction: HeldItemDirection | undefined;
  skin: AffineMatrix[];
}

export function sampleHeld(request: SkinRequest, part: PartPlan, pose: Record<string, AffineMatrix[]>): HeldSample | null {
  const held = request.dataset.held;
  if (!held || !part.held || !part.hand) return null;
  const state = new AvatarActionState(request.dataset);
  state.setDirection(request.look.direction);
  state.select(request.action ?? 'Idle', request.phase ?? 'Loop');
  state.setTime(request.time);
  const ids = heldItemState(held, state.snapshot.clipName, state.snapshot.time, authoredView(request.look.direction));
  return sampleHeldWithState(request, part, pose, state, ids);
}

export function sampleHeldWithState(
  request: SkinRequest,
  part: PartPlan,
  pose: Record<string, AffineMatrix[]>,
  state: AvatarActionState,
  ids: Record<Hand, number>,
): HeldSample | null {
  const held = request.dataset.held;
  if (!held || !part.held || !part.hand) return null;
  const hand = part.hand;
  const view = authoredView(request.look.direction);
  const snapshot = state.snapshot;
  const clipName = snapshot.clipName ?? (snapshot.usingIdleFallback ? 'Idle' : null);
  const tracks = held.tracks?.[clipName ?? '']?.[view]?.[hand];
  const id = ids[hand];
  const item = id ? held.items[String(id)] : undefined;
  // Authored props may carry their own gate; the frozen Cardboard clip gates both
  // hands to 0 because the box was a world object, not a held item.
  const gate = item?.forceVisible ? 1 : sampleNumeric(tracks?.g, snapshot.time, snapshot.duration) ?? 1;
  const sort = item?.sort ?? Math.round(sampleNumeric(tracks?.s, snapshot.time, snapshot.duration) ?? held.socket.sort[view][hand]);
  const assetDirection = heldDirection(request.dataset, view, request.look.direction);
  const direction = item?.dirs[assetDirection];
  const flipX = sampleNumeric(tracks?.fx, snapshot.time, snapshot.duration);
  const flipY = sampleNumeric(tracks?.fy, snapshot.time, snapshot.duration);
  const handMatrix = pose[`HandSprite_${hand}`]?.[0];
  let skin: AffineMatrix[] = [IDENTITY];
  if (handMatrix && direction) {
    if (held.hand && held.socketTracks) {
      const bone = matMul(handMatrix, matInv(held.hand[view][hand]));
      const socket = sampleMatrix(held.socketTracks[clipName ?? '']?.[view]?.[hand], snapshot.time, snapshot.duration) ??
        held.socketRest?.[view]?.[hand] ?? matT(...held.socket.offset);
      skin = [matMul(matMul(matMul(bone, socket), matT(...direction.offset)), held.item ?? IDENTITY)];
    } else {
      skin = [matMul(handMatrix, matT(held.socket.offset[0] + direction.offset[0], held.socket.offset[1] + direction.offset[1]))];
    }
  }
  return {
    id: direction ? id : 0,
    gate,
    sort,
    flipX: flipX === null ? !!direction?.flipX : flipX > 0.5,
    flipY: flipY === null ? !!direction?.flipY : flipY > 0.5,
    direction,
    skin,
  };
}

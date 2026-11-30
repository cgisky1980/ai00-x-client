import type { AssetRef, AvatarSelection, PackRef } from 'aa-avatar-contracts';

export type { AssetRef, AvatarSelection, PackRef };
/** Public avatar orientations. S is only an internal authored rig view, never a user direction. */
export type Direction = 'F' | 'B' | 'L' | 'R';
/** Internal authored rig/animation view. Never a public orientation. */
export type AuthoredView = 'F' | 'B' | 'S';
/** Source asset suffixes; S remains a valid SideView fallback asset key. */
export type ArtDirection = AuthoredView | 'L' | 'R';
export type Hand = 'L' | 'R';
export type ClipPhase = 'Start' | 'Loop' | 'End';
/** Canvas2D-compatible affine: [a,b,c,d,e,f], x'=a*x+b*y+c, y'=d*x+e*y+f. */
export type AffineMatrix = readonly [number, number, number, number, number, number];
export type Vertex = readonly number[];

export interface RigNode {
  node: string;
  sort: number;
  slot: string;
  slots: string[];
  lib: string[];
  rest: AffineMatrix[];
  anchor?: { node: string; rest: AffineMatrix };
  flipX?: boolean;
  flipY?: boolean;
  rot?: number;
  pair?: boolean;
}

export interface MeshEntry {
  key: string;
  name?: string;
  file?: string;
  asset?: AssetRef;
  mask?: string;
  maskAsset?: AssetRef;
  verts: Vertex[];
  tris: number[];
  nb?: number[];
}

export interface CameraDataset {
  ppu: number;
  originX: number;
  originY: number;
}

export interface LookInput {
  direction: Direction;
  slots: Record<string, string>;
  colors?: Record<string, string>;
  secondaryColors?: Record<string, string>;
  /** Resolved immutable selection, when supplied by the application. */
  selection?: AvatarSelection;
}

export interface RuntimeColorSet {
  p: string;
  s: string;
  t: number;
}

export interface AvatarPalette {
  primary: string;
  secondary: string;
  tertiary: string;
  quaternary: string;
  quinary: string;
  skin: string;
  base: string;
}

export interface RigDataset {
  rig: Record<AuthoredView, RigNode[]>;
  library: Record<string, MeshEntry>;
  defaults: { sel: Record<string, string>; fallback: Record<string, string> };
  catalog?: Record<string, Record<string, Partial<Record<ArtDirection, string>>>>;
  camera: CameraDataset;
  viewSprites?: Record<string, Partial<Record<ArtDirection, string>>>;
  topArms?: Record<string, { sleeve?: { slot: string; style: string }; forearm?: { slot: string; style: string }; limbColor?: string }>;
  colorSets?: Record<string, RuntimeColorSet>;
  idle: {
    frames: Record<AuthoredView, Record<string, AffineMatrix[]>[]>;
    duration?: Record<AuthoredView, number>;
    fps?: number;
  };
}

export interface ActionClipMeta {
  name: string;
  phase?: ClipPhase;
  dir?: ArtDirection;
  clip?: PackRef;
  duration?: number;
  loop?: boolean;
}
export interface ActionDefinition {
  name: string;
  clips: ActionClipMeta[];
}
export interface DeformTrack {
  /** Resolved mesh key (`PartPlan.key`, e.g. `Bottom|Shorts_Baggy|F`). */
  mesh: string;
  /** Authored vertex count; applied only when it matches the rendered mesh exactly. */
  v: number;
  /** Optional topology signature for cross-style retarget validation. */
  sig?: string;
  /** Sparse samples in seconds; `o` is a flat [dx, dy, ...] array with v*2 entries. */
  k: Array<{ t: number; o: number[] }>;
}

export interface DeformTracksDocument {
  version: 1;
  tracks: DeformTrack[];
}
export interface BakedClip {
  /** Authored view. */
  v: AuthoredView;
  /** Seconds. */
  d: number;
  /** Sparse int16 little-endian base64 frames, or already decoded JSON frames. */
  f: Array<string | Record<string, AffineMatrix[]>>;
  /** Optional per-mesh vertex deformation sharing the clip clock. */
  dt?: DeformTracksDocument;
}
export interface AnimationSpec {
  views: Record<AuthoredView, { n: string[]; k: number[] }>;
  clips?: Record<string, BakedClip>;
  events?: Record<string, Array<[number, string]>>;
  actions?: ActionDefinition[];
  fps?: number;
}
export type NumericTrack = number[] | { c: number } | { f: number[] };
export type MatrixTrack = AffineMatrix[] | { c: AffineMatrix };
export interface ItemTracks { g?: NumericTrack; s?: NumericTrack; fx?: NumericTrack; fy?: NumericTrack }
export interface HeldItemDirection {
  img: string;
  asset?: AssetRef;
  offset: readonly [number, number];
  flipX?: number;
  flipY?: number;
  w: number; h: number; rw: number; rh: number; ox: number; oy: number; px: number; py: number;
}
export interface HeldDataset {
  ppu: number;
  viewmap: Record<AuthoredView, ArtDirection>;
  socket: { offset: readonly [number, number]; sort: Record<AuthoredView, Record<Hand, number>> };
  items: Record<string, { name: string; dirs: Partial<Record<ArtDirection, HeldItemDirection>>; forceVisible?: boolean; sort?: number }>;
  events: Record<string, Array<[number, Hand, number]>>;
  pre?: Record<string, string[]>;
  seed?: Record<string, Array<[Hand, number]> | Partial<Record<AuthoredView, Array<[Hand, number]>>>>;
  tracks?: Record<string, Record<AuthoredView, Partial<Record<Hand, ItemTracks>>>>;
  bodySorts?: Record<string, Record<AuthoredView, Record<string, NumericTrack>>>;
  hand?: Record<AuthoredView, Record<Hand, AffineMatrix>>;
  item?: AffineMatrix;
  socketRest?: Record<AuthoredView, Record<Hand, AffineMatrix>>;
  socketTracks?: Record<string, Record<AuthoredView, Partial<Record<Hand, MatrixTrack>>>>;
}
export interface RuntimeDataset extends RigDataset {
  animation: AnimationSpec;
  held?: HeldDataset;
}

export interface PartPlan {
  node: string;
  sort: number;
  baseSort: number;
  slot: string | null;
  style: string;
  key: string;
  mesh?: MeshEntry;
  asset?: AssetRef;
  maskAsset?: AssetRef;
  palette?: AvatarPalette;
  verts: Vertex[];
  tris: number[];
  rest: AffineMatrix[];
  skin: AffineMatrix[];
  /** Local-space per-vertex offsets sampled from the active clip, if any. */
  deform?: Float32Array;
  anchor?: { node: string; rest: AffineMatrix };
  flipX: boolean; flipY: boolean; rot: number;
  held?: boolean;
  hand?: Hand;
  heldId?: number;
  heldOn?: boolean;
}
export interface LogicalViewport {
  /** Authored logical width/height, normally 64x64. */
  width: number; height: number;
  centerX: number; pivotY: number;
  scale: number;
}
export interface SkinRequest {
  dataset: RuntimeDataset;
  look: LookInput;
  action?: string;
  phase?: ClipPhase;
  time: number;
  logical?: Partial<LogicalViewport>;
}
export interface DeformedPart {
  part: PartPlan;
  positions: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  zIndex: number;
  visible: boolean;
  /** Canonical raw pixel digest or a renderer-owned dyed texture key. */
  textureKey?: string;
  tint?: number;
}
export interface ActionSnapshot {
  action: string;
  phase: ClipPhase;
  clipName: string | null;
  view: AuthoredView;
  time: number;
  duration: number;
  playing: boolean;
  usingIdleFallback: boolean;
  handStyle: string | null;
}

/** Loader receives only verified content descriptors, never arbitrary URLs. */
export type TextureAssetLoader = (asset: AssetRef, signal: AbortSignal) => Promise<import('pixi.js').Texture>;
export interface RendererOptions {
  width?: number;
  height?: number;
  /** Integer CSS display scale. The backing canvas stays logical-sized for crisp nearest-neighbour enlargement. */
  scale?: number;
  /** Scene zoom inside the logical viewport (1 = authored camera scale). Preview-only; snapshots keep 1. */
  zoom?: number;
  resolution?: number;
  background?: number;
  backgroundAlpha?: number;
  antialias?: boolean;
  /** Defaults to nearest-neighbour for crisp 64x64 pixel art; golden hosts can request source linear sampling. */
  textureScaleMode?: 'linear' | 'nearest';
  /** Snap mesh geometry to logical pixels before integer display scaling. Defaults to true. */
  roundPixels?: boolean;
  canvas?: HTMLCanvasElement;
  /** Reuse an initialized host application (desktop/world). The host retains ownership and its render clock. */
  application?: import('pixi.js').Application;
  textureLoader: TextureAssetLoader;
  signal?: AbortSignal;
  textureBudgetBytes?: number;
}
export interface RendererSnapshotOptions {
  width?: number;
  height?: number;
  scale?: number;
  type?: 'image/png' | 'image/webp';
  quality?: number;
  /** Crop to the head (HeadSprite/HairSprite/HatSprite bounds) with 4x supersampling. Requires square dimensions. */
  portrait?: boolean;
}

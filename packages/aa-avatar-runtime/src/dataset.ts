import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  canonicalJson,
  isSemverRange,
  stableAssetKey,
  stablePackKey,
  validateClipIndexEntry,
  isPackRef,
} from 'aa-avatar-contracts';
import type {
  AssetRef,
  AvatarSelection,
  ClipIndexEntry,
  ClipRef,
  DependencyNode,
  PackRef,
} from 'aa-avatar-contracts';
import { decodeClipFrame } from './animation';
import type {
  ActionDefinition,
  AffineMatrix,
  AnimationSpec,
  ArtDirection,
  AuthoredView,
  BakedClip,
  CameraDataset,
  DeformTrack,
  DeformTracksDocument,
  Hand,
  HeldDataset,
  HeldItemDirection,
  ItemTracks,
  MatrixTrack,
  MeshEntry,
  NumericTrack,
  RigDataset,
  RigNode,
  RuntimeColorSet,
  RuntimeDataset,
} from './types';

const VIEWS: readonly AuthoredView[] = ['F', 'B', 'S'];
const ART_DIRECTIONS: readonly ArtDirection[] = ['F', 'B', 'S', 'L', 'R'];
const HANDS: readonly Hand[] = ['L', 'R'];

/** Decoded JSON returned by the host's verified, content-addressed clip store. */
export interface AvatarClipDocument {
  schemaVersion: 1;
  name: string;
  /** Authored source view; L/R source aliases are normalized to internal S. */
  sourceView: ArtDirection;
  /** Seconds. Must equal animation.d and the action index ClipRef duration. */
  duration: number;
  fps: number;
  loop: boolean;
  /** Source baked shape, isolated here; d is seconds and f contains sparse poses. */
  animation: BakedClip;
  /** Optional per-mesh vertex deformation driven by the same clip clock. */
  deformTracks?: DeformTracksDocument;
  heldTracks?: Record<string, Record<AuthoredView, Partial<Record<Hand, ItemTracks>>>>;
  bodySort?: Record<string, Record<AuthoredView, Record<string, NumericTrack>>>;
}

export type ClipBlobLoader = (digest: string) => Promise<unknown>;

export interface AssembleRuntimeDatasetOptions {
  /** Verified resolver/installer snapshot. Every node must be reachable from selection.root. */
  nodes: readonly DependencyNode[];
  selection: AvatarSelection;
  /** Active installation revision. It must exactly match selection.graphRevision. */
  graphRevision: string;
  /** Verified metadata.json documents keyed by stablePackKey(node.ref). */
  metadata: ReadonlyMap<string, unknown>;
  loadClip: ClipBlobLoader;
}

export interface AssembledRuntimeDataset extends RuntimeDataset {
  readonly graphRevision: string;
  readonly colorSets: Record<string, RuntimeColorSet>;
}

interface Graph {
  byId: Map<string, DependencyNode>;
  byKey: Map<string, DependencyNode>;
  root: DependencyNode;
}

interface RigAnimationMetadata {
  views: AnimationSpec['views'];
  idle: RigDataset['idle'];
}

interface HeldConfig {
  ppu: number;
  viewmap: Record<AuthoredView, ArtDirection>;
  socket: HeldDataset['socket'];
  events: HeldDataset['events'];
  seed?: NonNullable<HeldDataset['seed']>;
  pre?: NonNullable<HeldDataset['pre']>;
}

interface ParsedRig {
  rig: RigDataset['rig'];
  camera: CameraDataset;
  defaults: RigDataset['defaults'];
  colorSets: Record<string, RuntimeColorSet>;
  animation: RigAnimationMetadata;
  held?: HeldConfig;
  heldSockets?: Record<string, unknown>;
}

interface OutfitView {
  direction: ArtDirection;
  mesh: MeshEntry;
}

interface ParsedOutfit {
  slot: string;
  style: string;
  views: OutfitView[];
  companionViews: OutfitView[];
  viewSprites: Record<string, Partial<Record<ArtDirection, string>>>;
  topArms: NonNullable<RigDataset['topArms']>[string];
  meshAssetKeys: Set<string>;
}

function fail(code: ConstructorParameters<typeof AvatarContractError>[0], message: string, details: Record<string, unknown> = {}): never {
  throw new AvatarContractError(code, message, details);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must be an object`);
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must be plain JSON`);
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string, maximum = 100_000): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must be an array of at most ${maximum} items`);
  return value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must be a non-empty string`);
  return value;
}

function finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label} must be finite`);
  return value;
}

function positive(value: unknown, label: string): number {
  const result = finite(value, label);
  if (result <= 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label} must be positive`);
  return result;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must be boolean`);
  return value;
}

function stringRecord(value: unknown, label: string): Record<string, string> {
  const source = record(value, label);
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(source)) output[key] = text(entry, `${label}.${key}`);
  return output;
}

function sameRef(left: PackRef, right: PackRef): boolean {
  return left.packageId === right.packageId && left.version === right.version && left.revision === right.revision;
}

function authoredView(value: unknown, label: string): AuthoredView {
  if (value !== 'F' && value !== 'B' && value !== 'S') fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `${label} must be F, B, or S`);
  return value;
}

function artDirection(value: unknown, label: string): ArtDirection {
  if (!ART_DIRECTIONS.some(direction => direction === value)) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `${label} must be F, B, S, L, or R`);
  return value as ArtDirection;
}

function normalizedAuthoredView(value: ArtDirection): AuthoredView {
  return value === 'L' || value === 'R' ? 'S' : value;
}

function hand(value: unknown, label: string): Hand {
  if (value !== 'L' && value !== 'R') fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `${label} must be L or R`);
  return value;
}

function matrix(value: unknown, label: string): AffineMatrix {
  const values = array(value, label, 6);
  if (values.length !== 6) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must contain six numbers`);
  return [finite(values[0], label), finite(values[1], label), finite(values[2], label), finite(values[3], label), finite(values[4], label), finite(values[5], label)];
}

function matrices(value: unknown, label: string): AffineMatrix[] {
  return array(value, label, 10_000).map((entry, index) => matrix(entry, `${label}[${index}]`));
}

function pair(value: unknown, label: string): readonly [number, number] {
  const values = array(value, label, 2);
  if (values.length !== 2) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must contain two numbers`);
  return [finite(values[0], label), finite(values[1], label)];
}

function metadataFor(options: AssembleRuntimeDatasetOptions, node: DependencyNode): Record<string, unknown> {
  const value = options.metadata.get(stablePackKey(node.ref));
  if (value === undefined) fail(AVATAR_ERROR_CODES.NOT_FOUND, `Missing verified metadata for ${stablePackKey(node.ref)}`);
  const metadata = record(value, `metadata ${stablePackKey(node.ref)}`);
  if (metadata.schemaVersion !== 1) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `Unsupported metadata schema for ${node.ref.packageId}`);
  return metadata;
}

function validateGraph(options: AssembleRuntimeDatasetOptions): Graph {
  const { selection } = options;
  if (options.graphRevision !== selection.graphRevision) {
    fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Selection graphRevision does not match the active installation', {
      expected: options.graphRevision,
      actual: selection.graphRevision,
    });
  }
  const byId = new Map<string, DependencyNode>();
  const byKey = new Map<string, DependencyNode>();
  for (const node of options.nodes) {
    if (!Number.isInteger(node.depth) || node.depth < 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `Invalid dependency depth for ${node.ref.packageId}`);
    if (byId.has(node.ref.packageId)) fail(AVATAR_ERROR_CODES.DUPLICATE_ID, `Duplicate dependency package ${node.ref.packageId}`);
    if (!sameRef(node.ref, node.manifest.package)) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Node ref/manifest mismatch for ${node.ref.packageId}`);
    byId.set(node.ref.packageId, node);
    byKey.set(stablePackKey(node.ref), node);
  }
  const root = byId.get(selection.root.packageId);
  if (!root || !sameRef(root.ref, selection.root) || root.depth !== 0) {
    fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Selection root is absent or is not the depth-zero node');
  }
  if (options.nodes.filter(node => node.depth === 0).length !== 1) {
    fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Dependency graph must contain exactly one depth-zero node');
  }
  const edges = new Map<string, string[]>();
  for (const node of options.nodes) {
    const targets: string[] = [];
    for (const dependency of node.manifest.dependencies) {
      if (!byId.has(dependency.packageId)) {
        if (dependency.optional === true) continue;
        fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Missing dependency ${dependency.packageId} required by ${node.ref.packageId}`);
      }
      if (!isSemverRange(dependency.range)) fail(AVATAR_ERROR_CODES.INVALID_VERSION, `Invalid dependency range for ${node.ref.packageId}`);
      targets.push(dependency.packageId);
    }
    for (const link of node.manifest.links ?? []) {
      if (!byId.has(link.packageId)) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Missing linked package ${link.packageId} required by ${node.ref.packageId}`);
      if (!isSemverRange(link.range)) fail(AVATAR_ERROR_CODES.INVALID_VERSION, `Invalid link range for ${node.ref.packageId}`);
      targets.push(link.packageId);
    }
    edges.set(node.ref.packageId, targets);
  }
  // The resolver connects an explicitly selected action to the root synthetically;
  // DependencyNode does not carry that edge, so reconstruct it from the selection.
  if (selection.action && byId.has(selection.action.packageId)) edges.get(root.ref.packageId)!.push(selection.action.packageId);
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (packageId: string): void => {
    if (state.get(packageId) === 'visiting') fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Dependency cycle at ${packageId}`);
    if (state.get(packageId) === 'done') return;
    state.set(packageId, 'visiting');
    for (const target of edges.get(packageId) ?? []) visit(target);
    state.set(packageId, 'done');
  };
  visit(root.ref.packageId);
  if (state.size !== options.nodes.length) {
    const foreign = options.nodes.find(node => !state.has(node.ref.packageId));
    fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Dependency graph contains an unreachable foreign revision${foreign ? `: ${stablePackKey(foreign.ref)}` : ''}`);
  }
  return { byId, byKey, root };
}

function selectedAssetNode(graph: Graph, asset: AssetRef, type: DependencyNode['manifest']['type'], label: string): DependencyNode {
  const node = graph.byId.get(asset.packageId);
  if (!node || node.manifest.type !== type || asset.version !== node.ref.version || asset.revision !== node.ref.revision) {
    fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `${label} references a missing or foreign ${type} revision`);
  }
  if (!node.manifest.assets.some(candidate => stableAssetKey(candidate) === stableAssetKey(asset))) {
    fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `${label} asset is absent from its verified manifest`);
  }
  return node;
}

function parseRigNode(value: unknown, label: string): RigNode {
  const source = record(value, label);
  const rest = matrices(source.rest, `${label}.rest`);
  if (rest.length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.rest must not be empty`);
  const node: RigNode = {
    node: text(source.node, `${label}.node`),
    sort: finite(source.sort, `${label}.sort`),
    slot: typeof source.slot === 'string' ? source.slot : text(source.slot, `${label}.slot`),
    slots: array(source.slots, `${label}.slots`, 128).map((entry, index) => text(entry, `${label}.slots[${index}]`)),
    lib: array(source.lib, `${label}.lib`, 128).map((entry, index) => text(entry, `${label}.lib[${index}]`)),
    rest,
  };
  if (source.anchor !== undefined) {
    const anchor = record(source.anchor, `${label}.anchor`);
    node.anchor = { node: text(anchor.node, `${label}.anchor.node`), rest: matrix(anchor.rest, `${label}.anchor.rest`) };
  }
  if (source.flipX !== undefined) node.flipX = bool(source.flipX, `${label}.flipX`);
  if (source.flipY !== undefined) node.flipY = bool(source.flipY, `${label}.flipY`);
  if (source.rot !== undefined) node.rot = finite(source.rot, `${label}.rot`);
  if (source.pair !== undefined) node.pair = bool(source.pair, `${label}.pair`);
  return node;
}

function parseDescriptor(value: unknown, label: string, rig: RigNode[]): { n: string[]; k: number[] } {
  const source = record(value, label);
  const names = new Map(rig.map(node => [node.node, node]));
  const n = array(source.n, `${label}.n`, 10_000).map((entry, index) => text(entry, `${label}.n[${index}]`));
  const k = array(source.k, `${label}.k`, 10_000).map((entry, index) => {
    const count = finite(entry, `${label}.k[${index}]`);
    if (!Number.isInteger(count) || count < 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.k[${index}] must be a non-negative integer`);
    return count;
  });
  if (n.length === 0 || n.length !== k.length || new Set(n).size !== n.length) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} has invalid node names/counts`);
  n.forEach((name, index) => {
    const node = names.get(name);
    if (!node || node.rest.length !== k[index]) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} node ${name} does not match the rig rest matrices`);
  });
  return { n, k };
}

function validatePose(value: unknown, descriptor: { n: string[]; k: number[] }, label: string): Record<string, AffineMatrix[]> {
  const source = record(value, label);
  const output: Record<string, AffineMatrix[]> = {};
  for (const [name, tracks] of Object.entries(source)) {
    const index = descriptor.n.indexOf(name);
    if (index < 0) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `${label} contains unknown node ${name}`);
    const parsed = matrices(tracks, `${label}.${name}`);
    if (parsed.length !== descriptor.k[index]) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.${name} has an incomplete matrix track`);
    output[name] = parsed;
  }
  return output;
}

function parseIdle(value: unknown, descriptors: AnimationSpec['views'], label: string): RigDataset['idle'] {
  const source = record(value, label);
  const frames: RigDataset['idle']['frames'] = { F: [], B: [], S: [] };
  for (const view of VIEWS) {
    const viewFrames = array(source.frames && record(source.frames, `${label}.frames`)[view], `${label}.frames.${view}`, 10_000);
    if (viewFrames.length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.frames.${view} must not be empty`);
    frames[view] = viewFrames.map((frame, index) => {
      const parsed = validatePose(frame, descriptors[view], `${label}.frames.${view}[${index}]`);
      if (Object.keys(parsed).length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.frames.${view}[${index}] must not be empty`);
      return parsed;
    });
  }
  const idle: RigDataset['idle'] = { frames };
  if (source.duration !== undefined) {
    const durations = record(source.duration, `${label}.duration`);
    idle.duration = {
      F: positive(durations.F, `${label}.duration.F`),
      B: positive(durations.B, `${label}.duration.B`),
      S: positive(durations.S, `${label}.duration.S`),
    };
  }
  if (source.fps !== undefined) idle.fps = positive(source.fps, `${label}.fps`);
  return idle;
}

function parseHeldConfig(value: unknown): HeldConfig {
  const source = record(value, 'rig.metadata.held');
  const viewmap = record(source.viewmap, 'rig.metadata.held.viewmap');
  const sort = record(record(source.socket, 'rig.metadata.held.socket').sort, 'rig.metadata.held.socket.sort');
  const normalizedViewmap: Record<AuthoredView, ArtDirection> = { F: 'F', B: 'B', S: 'S' };
  const normalizedSort: Record<AuthoredView, Record<Hand, number>> = { F: { L: 0, R: 0 }, B: { L: 0, R: 0 }, S: { L: 0, R: 0 } };
  for (const view of VIEWS) {
    normalizedViewmap[view] = artDirection(viewmap[view], `rig.metadata.held.viewmap.${view}`);
    const hands = record(sort[view], `rig.metadata.held.socket.sort.${view}`);
    for (const side of HANDS) normalizedSort[view][side] = finite(hands[side], `rig.metadata.held.socket.sort.${view}.${side}`);
  }
  return {
    ppu: positive(source.ppu, 'rig.metadata.held.ppu'),
    viewmap: normalizedViewmap,
    socket: { offset: pair(record(source.socket, 'rig.metadata.held.socket').offset, 'rig.metadata.held.socket.offset'), sort: normalizedSort },
    events: parseHeldEventMap(source.events, 'rig.metadata.held.events'),
    ...(source.seed !== undefined ? { seed: parseHeldSeedMap(source.seed, 'rig.metadata.held.seed') } : {}),
    ...(source.pre !== undefined ? { pre: parseHeldPreMap(source.pre, 'rig.metadata.held.pre') } : {}),
  };
}

function parseRigMetadata(metadata: Record<string, unknown>): ParsedRig {
  const camera = record(metadata.camera, 'rig.metadata.camera');
  const parsedCamera: CameraDataset = {
    ppu: positive(camera.ppu, 'rig.metadata.camera.ppu'),
    originX: finite(camera.originX, 'rig.metadata.camera.originX'),
    originY: finite(camera.originY, 'rig.metadata.camera.originY'),
  };
  const views = record(metadata.views, 'rig.metadata.views');
  const rig: RigDataset['rig'] = { F: [], B: [], S: [] };
  for (const view of VIEWS) {
    const source = record(views[view], `rig.metadata.views.${view}`);
    rig[view] = array(source.nodes, `rig.metadata.views.${view}.nodes`, 10_000)
      .map((node, index) => parseRigNode(node, `rig.metadata.views.${view}.nodes[${index}]`));
    if (rig[view].length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `rig.metadata.views.${view}.nodes must not be empty`);
    if (new Set(rig[view].map(node => node.node)).size !== rig[view].length) fail(AVATAR_ERROR_CODES.DUPLICATE_ID, `Duplicate rig node in ${view}`);
  }
  const defaults = record(metadata.defaults, 'rig.metadata.defaults');
  const animation = record(metadata.animation, 'rig.metadata.animation');
  const animationViews = record(animation.views, 'rig.metadata.animation.views');
  const descriptors: AnimationSpec['views'] = {
    F: parseDescriptor(animationViews.F, 'rig.metadata.animation.views.F', rig.F),
    B: parseDescriptor(animationViews.B, 'rig.metadata.animation.views.B', rig.B),
    S: parseDescriptor(animationViews.S, 'rig.metadata.animation.views.S', rig.S),
  };
  const colorSetsSource = record(metadata.colorSets, 'rig.metadata.colorSets');
  const colorSets: Record<string, RuntimeColorSet> = {};
  for (const [key, value] of Object.entries(colorSetsSource)) {
    const color = record(value, `rig.metadata.colorSets.${key}`);
    colorSets[key] = { p: text(color.p, `rig.metadata.colorSets.${key}.p`), s: text(color.s, `rig.metadata.colorSets.${key}.s`), t: finite(color.t, `rig.metadata.colorSets.${key}.t`) };
  }
  return {
    rig,
    camera: parsedCamera,
    defaults: { sel: stringRecord(defaults.sel, 'rig.metadata.defaults.sel'), fallback: stringRecord(defaults.fallback, 'rig.metadata.defaults.fallback') },
    colorSets,
    animation: { views: descriptors, idle: parseIdle(animation.idle, descriptors, 'rig.metadata.animation.idle') },
    ...(metadata.held !== undefined ? { held: parseHeldConfig(metadata.held) } : {}),
    ...(metadata.heldSockets !== undefined ? { heldSockets: record(metadata.heldSockets, 'rig.metadata.heldSockets') } : {}),
  };
}

function assetById(node: DependencyNode, assetId: string, label: string): AssetRef {
  const asset = node.manifest.assets.find(candidate => candidate.assetId === assetId);
  if (!asset) fail(AVATAR_ERROR_CODES.NOT_FOUND, `${label} is absent from ${stablePackKey(node.ref)}`);
  return asset;
}

function parseMesh(
  value: unknown,
  node: DependencyNode,
  key: string,
  label: string,
): MeshEntry {
  const source = record(value, label);
  const verts = array(source.verts, `${label}.verts`, 1_000_000).map((vertex, index) => {
    const values = array(vertex, `${label}.verts[${index}]`, 64);
    if (values.length < 10) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.verts[${index}] must be a weighted mesh vertex`);
    return values.map((entry, component) => finite(entry, `${label}.verts[${index}][${component}]`));
  });
  if (verts.length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.verts must not be empty`);
  const tris = array(source.tris, `${label}.tris`, 3_000_000).map((entry, index) => {
    const value = finite(entry, `${label}.tris[${index}]`);
    if (!Number.isInteger(value) || value < 0 || value >= verts.length) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.tris[${index}] is out of range`);
    return value;
  });
  if (tris.length === 0 || tris.length % 3 !== 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.tris must contain triangles`);
  const mesh: MeshEntry = { key, verts, tris };
  if (source.file !== undefined) mesh.file = text(source.file, `${label}.file`);
  if (source.name !== undefined) mesh.name = text(source.name, `${label}.name`);
  mesh.asset = assetById(node, text(source.meshAssetId, `${label}.meshAssetId`), `${label} mesh`);
  if (source.mask !== undefined) mesh.mask = text(source.mask, `${label}.mask`);
  if (mesh.mask !== undefined) mesh.maskAsset = assetById(node, text(source.maskAssetId, `${label}.maskAssetId`), `${label} mask`);
  else if (source.maskAssetId !== undefined) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} has a mask asset without mask geometry`);
  return mesh;
}

function parseTopArms(value: unknown, label: string): NonNullable<RigDataset['topArms']>[string] {
  const source = record(value, label);
  const output: NonNullable<RigDataset['topArms']>[string] = {};
  for (const key of ['sleeve', 'forearm'] as const) {
    if (source[key] === undefined) continue;
    const part = record(source[key], `${label}.${key}`);
    output[key] = { slot: text(part.slot, `${label}.${key}.slot`), style: text(part.style, `${label}.${key}.style`) };
  }
  if (source.limbColor !== undefined) output.limbColor = text(source.limbColor, `${label}.limbColor`);
  return output;
}

function parseOutfit(node: DependencyNode, metadata: Record<string, unknown>, expectedSlot: string, expectedStyle: string): ParsedOutfit {
  const slot = text(metadata.slot, 'outfit.metadata.slot');
  const style = text(metadata.style, 'outfit.metadata.style');
  if (slot !== expectedSlot || style !== expectedStyle) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Outfit metadata identity does not match ${expectedSlot}/${expectedStyle}`);
  const sourceViews = record(metadata.views, 'outfit.metadata.views');
  const views: OutfitView[] = [];
  const companionViews: OutfitView[] = [];
  const meshAssetKeys = new Set<string>();
  const meshKeys = new Set<string>();
  const parseView = (value: unknown, label: string, meshSlot: string): OutfitView => {
    const direction = artDirection(label.slice(label.lastIndexOf('.') + 1), `${label} direction`);
    const source = record(value, label);
    const key = text(source.meshKey, `${label}.meshKey`);
    if (key !== `${meshSlot}|${style}|${direction}`) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Outfit mesh key mismatch for ${meshSlot}/${style}/${direction}`);
    if (meshKeys.has(key)) fail(AVATAR_ERROR_CODES.CONFLICT, `Duplicate outfit mesh key ${key}`);
    meshKeys.add(key);
    const mesh = parseMesh(source.mesh, node, key, `${label}.mesh`);
    meshAssetKeys.add(stableAssetKey(mesh.asset!));
    return { direction, mesh };
  };
  for (const [directionValue, value] of Object.entries(sourceViews)) {
    const direction = artDirection(directionValue, 'outfit.metadata.views direction');
    views.push(parseView(value, `outfit.metadata.views.${direction}`, slot));
  }
  if (metadata.companionViews !== undefined) {
    const companions = record(metadata.companionViews, 'outfit.metadata.companionViews');
    for (const [companionSlot, directionsValue] of Object.entries(companions)) {
      const expected = slot === 'Bottom' ? 'BottomBack' : slot === 'Hair' ? 'HairBack' : undefined;
      if (companionSlot !== expected) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `Outfit ${slot}/${style} cannot own companion slot ${companionSlot}`);
      const directions = record(directionsValue, `outfit.metadata.companionViews.${companionSlot}`);
      for (const [directionValue, value] of Object.entries(directions)) {
        const direction = artDirection(directionValue, `outfit.metadata.companionViews.${companionSlot} direction`);
        companionViews.push(parseView(value, `outfit.metadata.companionViews.${companionSlot}.${direction}`, companionSlot));
      }
    }
  }
  if (views.length === 0) fail(AVATAR_ERROR_CODES.NOT_FOUND, `Selected outfit ${slot}/${style} has no mesh views`);
  const spritesSource = record(metadata.viewSprites, 'outfit.metadata.viewSprites');
  const viewSprites: ParsedOutfit['viewSprites'] = {};
  for (const [key, value] of Object.entries(spritesSource)) {
    const source = record(value, `outfit.metadata.viewSprites.${key}`);
    const mapping: Partial<Record<ArtDirection, string>> = {};
    for (const [directionValue, meshKey] of Object.entries(source)) mapping[artDirection(directionValue, 'viewSprite direction')] = text(meshKey, `viewSprite ${key}`);
    viewSprites[key] = mapping;
  }
  return { slot, style, views, companionViews, viewSprites, topArms: parseTopArms(metadata.topArms, 'outfit.metadata.topArms'), meshAssetKeys };
}

function exactNode(graph: Graph, ref: PackRef, label: string): DependencyNode {
  const node = graph.byKey.get(stablePackKey(ref));
  if (!node) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `${label} references missing revision ${stablePackKey(ref)}`);
  return node;
}

function numericTrack(value: unknown, label: string): NumericTrack {
  if (Array.isArray(value)) return array(value, label, 100_000).map(entry => finite(entry, label));
  const source = record(value, label);
  if (source.c !== undefined) return { c: finite(source.c, `${label}.c`) };
  return { f: array(source.f, `${label}.f`, 100_000).map(entry => finite(entry, `${label}.f`)) };
}

function itemTracks(value: unknown, label: string): ItemTracks {
  const source = record(value, label);
  const output: ItemTracks = {};
  for (const key of ['g', 's', 'fx', 'fy'] as const) if (source[key] !== undefined) output[key] = numericTrack(source[key], `${label}.${key}`);
  return output;
}

function heldTracks(value: unknown, label: string): HeldDataset['tracks'] {
  const source = record(value, label);
  const output: NonNullable<HeldDataset['tracks']> = {};
  for (const [clip, viewsValue] of Object.entries(source)) {
    const views = record(viewsValue, `${label}.${clip}`);
    const parsedViews: Record<string, Partial<Record<Hand, ItemTracks>>> = {};
    for (const [viewValue, handsValue] of Object.entries(views)) {
      const view = authoredView(viewValue, `${label}.${clip} view`);
      const hands = record(handsValue, `${label}.${clip}.${view}`);
      const parsedHands: Partial<Record<Hand, ItemTracks>> = {};
      for (const [handValue, tracks] of Object.entries(hands)) parsedHands[hand(handValue, `${label}.${clip}.${view} hand`)] = itemTracks(tracks, `${label}.${clip}.${view}.${handValue}`);
      parsedViews[view] = parsedHands;
    }
    output[clip] = parsedViews;
  }
  return output;
}

function bodySorts(value: unknown, label: string): HeldDataset['bodySorts'] {
  const source = record(value, label);
  const output: NonNullable<HeldDataset['bodySorts']> = {};
  for (const [clip, viewsValue] of Object.entries(source)) {
    const views = record(viewsValue, `${label}.${clip}`);
    const parsedViews: Record<string, Record<string, NumericTrack>> = {};
    for (const [viewValue, nodesValue] of Object.entries(views)) {
      const view = authoredView(viewValue, `${label}.${clip} view`);
      const nodes = record(nodesValue, `${label}.${clip}.${view}`);
      const parsedNodes: Record<string, NumericTrack> = {};
      for (const [node, track] of Object.entries(nodes)) parsedNodes[node] = numericTrack(track, `${label}.${clip}.${view}.${node}`);
      parsedViews[view] = parsedNodes;
    }
    output[clip] = parsedViews;
  }
  return output;
}

function matrixTrack(value: unknown, label: string): MatrixTrack {
  if (Array.isArray(value)) return matrices(value, label);
  const source = record(value, label);
  if (source.c !== undefined) return { c: matrix(source.c, `${label}.c`) };
  return matrices(source.f, `${label}.f`);
}

function socketTracks(value: unknown, clipNames: Set<string>, label: string): HeldDataset['socketTracks'] {
  const source = record(value, label);
  const output: NonNullable<HeldDataset['socketTracks']> = {};
  for (const [clip, viewsValue] of Object.entries(source)) {
    if (!clipNames.has(clip)) continue;
    const views = record(viewsValue, `${label}.${clip}`);
    const parsedViews: Record<string, Partial<Record<Hand, MatrixTrack>>> = {};
    for (const [viewValue, handsValue] of Object.entries(views)) {
      const view = authoredView(viewValue, `${label}.${clip} view`);
      const hands = record(handsValue, `${label}.${clip}.${view}`);
      const parsedHands: Partial<Record<Hand, MatrixTrack>> = {};
      for (const [handValue, track] of Object.entries(hands)) parsedHands[hand(handValue, `${label}.${clip}.${view} hand`)] = matrixTrack(track, `${label}.${clip}.${view}.${handValue}`);
      parsedViews[view] = parsedHands;
    }
    output[clip] = parsedViews;
  }
  return output;
}

function handMatrices(value: unknown, label: string): Record<AuthoredView, Record<Hand, AffineMatrix>> {
  const source = record(value, label);
  const output: Record<AuthoredView, Record<Hand, AffineMatrix>> = { F: { L: [1, 0, 0, 0, 1, 0], R: [1, 0, 0, 0, 1, 0] }, B: { L: [1, 0, 0, 0, 1, 0], R: [1, 0, 0, 0, 1, 0] }, S: { L: [1, 0, 0, 0, 1, 0], R: [1, 0, 0, 0, 1, 0] } };
  for (const view of VIEWS) {
    const hands = record(source[view], `${label}.${view}`);
    for (const side of HANDS) output[view][side] = matrix(hands[side], `${label}.${view}.${side}`);
  }
  return output;
}

function mergeUnique<T>(target: Record<string, T>, source: Record<string, T>, label: string): void {
  for (const [key, value] of Object.entries(source)) {
    if (Object.hasOwn(target, key) && canonicalJson(target[key]) !== canonicalJson(value)) fail(AVATAR_ERROR_CODES.CONFLICT, `Conflicting ${label} for ${key}`);
    target[key] = value;
  }
}

function parseHeldItem(node: DependencyNode, metadata: Record<string, unknown>): { id: string; item: HeldDataset['items'][string] } {
  const id = text(metadata.sourceId, 'held-item.metadata.sourceId');
  const name = text(metadata.name, 'held-item.metadata.name');
  const views = record(metadata.views, 'held-item.metadata.views');
  const dirs: Partial<Record<ArtDirection, HeldItemDirection>> = {};
  for (const [directionValue, value] of Object.entries(views)) {
    const direction = artDirection(directionValue, 'held-item view direction');
    const source = record(value, `held-item.metadata.views.${direction}`);
    const numeric: HeldItemDirection = {
      img: text(source.img, `held-item.metadata.views.${direction}.img`),
      asset: assetById(node, text(source.assetId, `held-item.metadata.views.${direction}.assetId`), `held direction ${id}/${direction}`),
      offset: pair(source.offset, `held direction ${id}/${direction} offset`),
      w: positive(source.w, `held direction ${id}/${direction} w`),
      h: positive(source.h, `held direction ${id}/${direction} h`),
      rw: positive(source.rw, `held direction ${id}/${direction} rw`),
      rh: positive(source.rh, `held direction ${id}/${direction} rh`),
      ox: finite(source.ox, `held direction ${id}/${direction} ox`),
      oy: finite(source.oy, `held direction ${id}/${direction} oy`),
      px: finite(source.px, `held direction ${id}/${direction} px`),
      py: finite(source.py, `held direction ${id}/${direction} py`),
    };
    if (source.flipX !== undefined) numeric.flipX = finite(source.flipX, `held direction ${id}/${direction} flipX`);
    if (source.flipY !== undefined) numeric.flipY = finite(source.flipY, `held direction ${id}/${direction} flipY`);
    dirs[direction] = numeric;
  }
  if (Object.keys(dirs).length === 0) fail(AVATAR_ERROR_CODES.NOT_FOUND, `Held item ${id} has no directions`);
  const forceVisible = metadata.forceVisible;
  if (forceVisible !== undefined && typeof forceVisible !== 'boolean') {
    fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'held-item.metadata.forceVisible must be a boolean');
  }
  const sort = metadata.sort === undefined ? undefined : finite(metadata.sort, 'held-item.metadata.sort');
  return { id, item: { name, dirs, ...(forceVisible === true ? { forceVisible } : {}), ...(sort === undefined ? {} : { sort }) } };
}

function parseHeldEvents(value: unknown, label: string): Array<[number, Hand, number]> {
  return array(value, label, 100_000).map((entry, index) => {
    const values = array(entry, `${label}[${index}]`, 3);
    if (values.length !== 3) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}[${index}] must contain time, hand, and item id`);
    const item = finite(values[2], `${label}[${index}].item`);
    if (!Number.isInteger(item) || item < 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}[${index}].item must be a non-negative integer`);
    return [finite(values[0], `${label}[${index}].at`), hand(values[1], `${label}[${index}].hand`), item];
  });
}

function parseHeldEventMap(value: unknown, label: string): HeldDataset['events'] {
  const source = record(value, label);
  const output: HeldDataset['events'] = {};
  for (const [clip, events] of Object.entries(source)) output[clip] = parseHeldEvents(events, `${label}.${clip}`);
  return output;
}

function parseHeldSeed(value: unknown, label: string): NonNullable<HeldDataset['seed']>[string] {
  if (Array.isArray(value)) return array(value, label, 1000).map(entry => {
    const values = array(entry, label, 2);
    if (values.length !== 2) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must contain hand and item id`);
    const item = finite(values[1], `${label}.item`);
    if (!Number.isInteger(item) || item < 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.item must be a non-negative integer`);
    return [hand(values[0], `${label}.hand`), item];
  });
  const source = record(value, label);
  const output: Partial<Record<AuthoredView, Array<[Hand, number]>>> = {};
  for (const [viewValue, entries] of Object.entries(source)) {
    const view = authoredView(viewValue, `${label} view`);
    output[view] = array(entries, `${label}.${view}`, 1000).map(entry => {
      const values = array(entry, `${label}.${view}`, 2);
      if (values.length !== 2) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.${view} must contain hand and item id`);
      const item = finite(values[1], `${label}.${view}.item`);
      if (!Number.isInteger(item) || item < 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.${view}.item must be a non-negative integer`);
      return [hand(values[0], `${label}.${view}.hand`), item];
    });
  }
  return output;
}

function parseHeldSeedMap(value: unknown, label: string): NonNullable<HeldDataset['seed']> {
  const source = record(value, label);
  const output: NonNullable<HeldDataset['seed']> = {};
  for (const [clip, seed] of Object.entries(source)) output[clip] = parseHeldSeed(seed, `${label}.${clip}`);
  return output;
}

function parseHeldPreMap(value: unknown, label: string): NonNullable<HeldDataset['pre']> {
  const source = record(value, label);
  const output: NonNullable<HeldDataset['pre']> = {};
  for (const [clip, predecessors] of Object.entries(source)) {
    output[clip] = array(predecessors, `${label}.${clip}`, 1000).map((entry, index) => text(entry, `${label}.${clip}[${index}]`));
  }
  return output;
}

function assembleHeld(options: AssembleRuntimeDatasetOptions, rig: ParsedRig, clipNames: Set<string>, tracks: HeldDataset['tracks'], sorts: HeldDataset['bodySorts'], required: boolean): HeldDataset | undefined {
  const nodes = options.nodes.filter(node => node.manifest.type === 'held-item');
  if (!rig.held && (required || nodes.length > 0)) fail(AVATAR_ERROR_CODES.NOT_FOUND, 'Core rig is missing held socket/view metadata');
  if (!rig.held) return undefined;
  const items: HeldDataset['items'] = {};
  const events: HeldDataset['events'] = { ...rig.held.events };
  const seed: NonNullable<HeldDataset['seed']> = { ...rig.held.seed };
  const pre: NonNullable<HeldDataset['pre']> = { ...rig.held.pre };
  for (const node of nodes) {
    const metadata = metadataFor(options, node);
    const parsed = parseHeldItem(node, metadata);
    if (Object.hasOwn(items, parsed.id)) fail(AVATAR_ERROR_CODES.DUPLICATE_ID, `Duplicate held item id ${parsed.id}`);
    items[parsed.id] = parsed.item;
    if (metadata.events !== undefined) {
      mergeUnique(events, parseHeldEventMap(metadata.events, 'held-item.metadata.events'), 'held events');
    }
    if (metadata.seed !== undefined) {
      mergeUnique(seed, parseHeldSeedMap(metadata.seed, 'held-item.metadata.seed'), 'held seed');
    }
    if (metadata.pre !== undefined) {
      mergeUnique(pre, parseHeldPreMap(metadata.pre, 'held-item.metadata.pre'), 'held pre');
    }
  }
  for (const [, , id] of Object.values(events).flat()) if (id !== 0 && !Object.hasOwn(items, String(id))) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `Held event references missing item ${id}`);
  for (const value of Object.values(seed)) {
    const entries = Array.isArray(value) ? value : VIEWS.flatMap(view => value[view] ?? []);
    for (const [, id] of entries) if (id !== 0 && !Object.hasOwn(items, String(id))) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `Held seed references missing item ${id}`);
  }
  const sockets = rig.heldSockets;
  if (!sockets) fail(AVATAR_ERROR_CODES.NOT_FOUND, 'Core rig is missing heldSockets');
  return {
    ppu: rig.held.ppu,
    viewmap: rig.held.viewmap,
    socket: rig.held.socket,
    items,
    events,
    ...(Object.keys(seed).length > 0 ? { seed } : {}),
    ...(Object.keys(pre).length > 0 ? { pre } : {}),
    ...(tracks && Object.keys(tracks).length > 0 ? { tracks } : {}),
    ...(sorts && Object.keys(sorts).length > 0 ? { bodySorts: sorts } : {}),
    hand: handMatrices(sockets.hand, 'rig.metadata.heldSockets.hand'),
    item: matrix(sockets.item, 'rig.metadata.heldSockets.item'),
    socketRest: handMatrices(sockets.rest, 'rig.metadata.heldSockets.rest'),
    socketTracks: socketTracks(sockets.tracks, clipNames, 'rig.metadata.heldSockets.tracks'),
  };
}

function parseDeformTracks(value: unknown, duration: number, label: string): DeformTracksDocument {
  const source = record(value, label);
  if (source.version !== 1) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.version must be 1`);
  const entries = array(source.tracks, `${label}.tracks`, 64);
  const seen = new Set<string>();
  const tracks: DeformTrack[] = entries.map((entry, index) => {
    const track = record(entry, `${label}.tracks[${index}]`);
    const mesh = text(track.mesh, `${label}.tracks[${index}].mesh`);
    if (seen.has(mesh)) fail(AVATAR_ERROR_CODES.CONFLICT, `Duplicate deform track for ${mesh}`);
    seen.add(mesh);
    const v = finite(track.v, `${label}.tracks[${index}].v`);
    if (!Number.isInteger(v) || v <= 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.tracks[${index}].v must be a positive integer`);
    const keys = array(track.k, `${label}.tracks[${index}].k`, 10_000);
    if (keys.length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.tracks[${index}].k must not be empty`);
    let previous = -Infinity;
    const k = keys.map((keyValue, keyIndex) => {
      const key = record(keyValue, `${label}.tracks[${index}].k[${keyIndex}]`);
      const t = finite(key.t, `${label}.tracks[${index}].k[${keyIndex}].t`);
      if (t < 0 || t > duration + 1e-6) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.tracks[${index}].k[${keyIndex}].t is outside the clip`);
      if (t <= previous) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.tracks[${index}].k must be strictly ordered`);
      previous = t;
      const values = array(key.o, `${label}.tracks[${index}].k[${keyIndex}].o`, Math.max(v * 2, 1));
      if (values.length !== v * 2) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.tracks[${index}].k[${keyIndex}].o must contain ${v * 2} numbers`);
      const o = values.map((offset, offsetIndex) => {
        const result = finite(offset, `${label}.tracks[${index}].k[${keyIndex}].o[${offsetIndex}]`);
        if (Math.abs(result) > 32767) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.tracks[${index}] offset exceeds the int16 range`);
        return result;
      });
      return { t, o };
    });
    const parsed: DeformTrack = { mesh, v, k };
    if (track.sig !== undefined) {
      const sig = text(track.sig, `${label}.tracks[${index}].sig`);
      if (!/^sha256:[0-9a-f]{64}$/.test(sig)) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `${label}.tracks[${index}].sig is invalid`);
      parsed.sig = sig;
    }
    return parsed;
  });
  return { version: 1, tracks };
}

function parseClipDocument(value: unknown, ref: ClipRef, descriptor: { n: string[]; k: number[] }, view: AuthoredView, label: string): AvatarClipDocument {
  const source = record(value, label);
  if (source.schemaVersion !== 1) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.schemaVersion must be 1`);
  const name = text(source.name, `${label}.name`);
  if (name !== ref.name) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} name does not match its action index`);
  const sourceView = normalizedAuthoredView(artDirection(source.sourceView, `${label}.sourceView`));
  if (sourceView !== view) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} source view ${sourceView} does not match ${view}`);
  const duration = positive(source.duration, `${label}.duration`);
  if (Math.abs(duration - ref.duration) > 1e-6) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} duration does not match its action index`);
  const fps = positive(source.fps, `${label}.fps`);
  if (Math.abs(fps - ref.fps) > 1e-6) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} fps does not match its action index`);
  const loop = bool(source.loop, `${label}.loop`);
  if (loop !== ref.loop) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} loop does not match its action index`);
  const animationSource = record(source.animation, `${label}.animation`);
  if (authoredView(animationSource.v, `${label}.animation.v`) !== view) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} animation view does not match ${view}`);
  const d = positive(animationSource.d, `${label}.animation.d`);
  if (Math.abs(d - duration) > 1e-6) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `${label} animation duration does not match its document`);
  const frames = array(animationSource.f, `${label}.animation.f`, 100_000);
  if (frames.length === 0) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.animation.f must not be empty`);
  const validatedFrames: BakedClip['f'] = frames.map((frame, index) => {
    if (typeof frame === 'string') {
      try {
        decodeClipFrame(frame, view, { views: { F: descriptor, B: descriptor, S: descriptor } });
      } catch (error) {
        fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}.animation.f[${index}] is invalid: ${error instanceof Error ? error.message : String(error)}`);
      }
      return frame;
    }
    return validatePose(frame, descriptor, `${label}.animation.f[${index}]`);
  });
  return {
    schemaVersion: 1,
    name,
    sourceView,
    duration,
    fps,
    loop,
    animation: { v: view, d, f: validatedFrames },
    ...(source.deformTracks !== undefined ? { deformTracks: parseDeformTracks(source.deformTracks, duration, `${label}.deformTracks`) } : {}),
    ...(source.heldTracks !== undefined ? { heldTracks: heldTracks(source.heldTracks, `${label}.heldTracks`) } : {}),
    ...(source.bodySort !== undefined ? { bodySort: bodySorts(source.bodySort, `${label}.bodySort`) } : {}),
  };
}

async function assembleActions(options: AssembleRuntimeDatasetOptions, graph: Graph, descriptors: AnimationSpec['views']): Promise<{
  actions?: ActionDefinition[];
  clips?: Record<string, BakedClip>;
  events?: AnimationSpec['events'];
  fps?: number;
  tracks?: HeldDataset['tracks'];
  sorts?: HeldDataset['bodySorts'];
  clipNames: Set<string>;
  requiresHeld: boolean;
}> {
  const empty = { clipNames: new Set<string>(), requiresHeld: false };
  if (!options.selection.action) return empty;
  const selectedNode = exactNode(graph, options.selection.action, 'selection.action');
  if (selectedNode.manifest.type !== 'action-family') fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, 'selection.action does not reference an action-family');
  // The immutable installation graph owns every available action family. The
  // selected action is only the initial pose; switching actions must not rebuild
  // or redecode the character's textures.
  const actionNodes = options.nodes.filter(node => node.manifest.type === 'action-family');
  if (!actionNodes.some(node => node.ref.packageId === selectedNode.ref.packageId)) {
    fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph is missing the selected action family');
  }
  if (actionNodes.length === 0) return empty;

  const actions: ActionDefinition[] = [];
  const actionNames = new Set<string>();
  const clips: Record<string, BakedClip> = {};
  const events: NonNullable<AnimationSpec['events']> = {};
  const tracks: NonNullable<HeldDataset['tracks']> = {};
  const sorts: NonNullable<HeldDataset['bodySorts']> = {};
  const clipRefs = new Map<string, ClipRef>();
  const digestRefs = new Map<string, ClipRef>();
  const loaded = new Map<string, Promise<AvatarClipDocument>>();
  let fps: number | undefined;
  let requiresHeld = false;

  for (const node of actionNodes) {
    const metadata = metadataFor(options, node);
    const actionName = text(metadata.name, 'action.metadata.name');
    const compatibilityAction = node.manifest.compatibility.action;
    if (compatibilityAction && compatibilityAction !== actionName) {
      fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Action metadata name does not match ${node.ref.packageId}`);
    }
    if (actionNames.has(actionName)) fail(AVATAR_ERROR_CODES.CONFLICT, `Installed graph contains duplicate action: ${actionName}`);
    actionNames.add(actionName);
    const entriesSource = array(metadata.entries, 'action.metadata.entries', 100_000);
    if (entriesSource.length === 0) fail(AVATAR_ERROR_CODES.NOT_FOUND, `Action family ${actionName} has no clip entries`);
    const unique = new Map<string, { entry: ClipIndexEntry; view: AuthoredView }>();
    for (const value of entriesSource) {
      const validation = validateClipIndexEntry(value);
      if (!validation.ok) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `Invalid action clip entry: ${validation.errors.join('; ')}`);
      const entry = validation.value;
      if (entry.familyId !== metadata.familyId) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Action entry familyId does not match ${node.ref.packageId}`);
      if (entry.clip.duration <= 0) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `Selected clip ${entry.clip.name} has no baked duration`);
      const blobPath = `shared-clips/${entry.clip.digest.slice('sha256:'.length)}.clip.json`;
      if (node.manifest.externalBlobs[blobPath] !== entry.clip.digest) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `Clip ${entry.clip.name} is not declared by its action manifest`);
      const view = normalizedAuthoredView(entry.direction);
      const key = `${entry.phase}:${view}`;
      const previous = unique.get(key);
      if (previous && (previous.entry.clip.name !== entry.clip.name || previous.entry.clip.digest !== entry.clip.digest)) {
        fail(AVATAR_ERROR_CODES.CONFLICT, `Conflicting ${entry.phase}/${view} clips in ${node.ref.packageId}`);
      }
      unique.set(key, { entry, view });
      const previousRef = clipRefs.get(entry.clip.name);
      if (previousRef && canonicalJson(previousRef) !== canonicalJson(entry.clip)) fail(AVATAR_ERROR_CODES.CONFLICT, `Conflicting references for clip ${entry.clip.name}`);
      const previousDigestRef = digestRefs.get(entry.clip.digest);
      if (previousDigestRef && canonicalJson(previousDigestRef) !== canonicalJson(entry.clip)) fail(AVATAR_ERROR_CODES.CONFLICT, `Clip digest ${entry.clip.digest} has conflicting index references`);
      clipRefs.set(entry.clip.name, entry.clip);
      digestRefs.set(entry.clip.digest, entry.clip);
      for (const held of entry.held ?? []) {
        if (held.item) selectedAssetNode(graph, held.item, 'held-item', `clip ${entry.clip.name} held item`);
      }
    }

    for (const { entry, view } of unique.values()) {
      const ref = entry.clip;
      let pending = loaded.get(ref.digest);
      if (!pending) {
        pending = options.loadClip(ref.digest).then(value => parseClipDocument(value, ref, descriptors[view], view, `clip ${ref.digest}`))
          .catch((error: unknown) => {
            if (error instanceof AvatarContractError) throw error;
            fail(AVATAR_ERROR_CODES.NOT_FOUND, `Unable to load selected clip ${ref.name} (${ref.digest}): ${error instanceof Error ? error.message : String(error)}`);
          });
        loaded.set(ref.digest, pending);
      }
      const document = await pending;
      const baked: BakedClip = document.deformTracks ? { ...document.animation, dt: document.deformTracks } : document.animation;
      if (Object.hasOwn(clips, document.name) && canonicalJson(document.animation) !== canonicalJson({
        v: clips[document.name].v,
        d: clips[document.name].d,
        f: clips[document.name].f,
      })) {
        fail(AVATAR_ERROR_CODES.CONFLICT, `Clip name ${document.name} maps to different baked content`);
      }
      clips[document.name] = baked;
      if (entry.events?.length) {
        const parsed = entry.events.map(event => {
          if (event.at > document.duration + 1e-6) fail(AVATAR_ERROR_CODES.INVALID_VALUE, `Clip ${document.name} event occurs after its duration`);
          return [event.at, event.name] as [number, string];
        });
        mergeUnique(events, { [document.name]: parsed }, 'clip events');
      }
      if (document.heldTracks) mergeUnique(tracks, document.heldTracks, 'held tracks');
      if (document.bodySort) mergeUnique(sorts, document.bodySort, 'body sort tracks');
      if (fps !== undefined && fps !== document.fps) fail(AVATAR_ERROR_CODES.CONFLICT, 'Selected action clips use conflicting fps values');
      fps = document.fps;
      requiresHeld ||= (entry.held?.length ?? 0) > 0 || Object.keys(tracks).length > 0;
    }
    actions.push({
      name: actionName,
      clips: [...unique.values()].map(({ entry, view }) => ({
        name: entry.clip.name,
        phase: entry.phase,
        dir: view,
        clip: node.ref,
        duration: entry.clip.duration,
        loop: entry.clip.loop,
      })),
    });
  }
  return {
    actions,
    clips,
    ...(Object.keys(events).length > 0 ? { events } : {}),
    ...(fps !== undefined ? { fps } : {}),
    ...(Object.keys(tracks).length > 0 ? { tracks } : {}),
    ...(Object.keys(sorts).length > 0 ? { sorts } : {}),
    clipNames: new Set(Object.keys(clips)),
    requiresHeld,
  };
}

/**
 * Pure metadata assembler. It performs no installation, texture creation, rendering, or I/O;
 * the only asynchronous operation is the injected digest-keyed clip loader.
 */
export async function assembleRuntimeDataset(options: AssembleRuntimeDatasetOptions): Promise<AssembledRuntimeDataset> {
  const graph = validateGraph(options);
  const selected = new Map<string, { node: DependencyNode; asset: AssetRef; metadata: Record<string, unknown> }>();
  for (const [slot, asset] of Object.entries(options.selection.slots)) {
    const node = selectedAssetNode(graph, asset, 'outfit', `selection.slots.${slot}`);
    if ([...selected.values()].some(value => value.node === node)) fail(AVATAR_ERROR_CODES.CONFLICT, `Outfit ${stablePackKey(node.ref)} is selected for multiple slots`);
    const metadata = metadataFor(options, node);
    const style = text(metadata.style, `selection.slots.${slot}.style`);
    const outfit = parseOutfit(node, metadata, slot, style);
    if (!outfit.meshAssetKeys.has(stableAssetKey(asset))) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `selection.slots.${slot} does not identify a mesh in ${slot}/${style}`);
    selected.set(slot, { node, asset, metadata });
  }
  const rigs = options.nodes.filter(node => node.manifest.type === 'core-rig');
  if (rigs.length !== 1) fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Expected exactly one core-rig, found ${rigs.length}`);
  const rigNode = rigs[0];
  for (const { node } of selected.values()) {
    if (!node.manifest.dependencies.some(dependency => dependency.packageId === rigNode.ref.packageId)) {
      fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, `Selected outfit ${node.ref.packageId} does not depend on the core rig`);
    }
  }
  const rig = parseRigMetadata(metadataFor(options, rigNode));
  const library: Record<string, MeshEntry> = {};
  const catalog: NonNullable<RigDataset['catalog']> = {};
  const loadedOutfits = new Map<string, ParsedOutfit>();
  const queue: Array<{ node: DependencyNode; metadata: Record<string, unknown>; slot: string; style: string; selected: boolean }> = [];
  for (const [slot, value] of selected) {
    const style = text(value.metadata.style, `${slot}.style`);
    queue.push({ node: value.node, metadata: value.metadata, slot, style, selected: true });
  }
  // Expression outfits are never part of the player's selection, but the face
  // layer needs their meshes. The blink styles live in the Eyes slot, so load
  // those two as well. Both go into the mesh library, not the style catalog.
  const FACE_SIDECAR_STYLES = new Set(['Closed1', 'Closed2']);
  // Editor slots whose "restore default" card clears the override; the rig
  // default must stay resident or clearing the slot would erase the feature.
  // Other clearable slots (Hair, FacialHair...) intentionally keep no default,
  // because their "none" card means the part is absent, not reset.
  const RESTORE_DEFAULT_SLOTS = new Set(['Head', 'Eyes', 'Mouth']);
  const selectedSlots = new Set(selected.keys());
  const restoreDefaults = new Map<string, string>();
  for (const [slot, style] of Object.entries(rig.defaults.sel)) {
    if (RESTORE_DEFAULT_SLOTS.has(slot) && !selectedSlots.has(slot)) restoreDefaults.set(slot, style);
  }
  for (const node of options.nodes) {
    if (node.manifest.type !== 'outfit') continue;
    if ([...selected.values()].some(value => value.node === node)) continue;
    let metadata: Record<string, unknown>;
    try {
      metadata = metadataFor(options, node);
    } catch {
      continue;
    }
    if (typeof metadata.style !== 'string' || !metadata.style) continue;
    const expression = metadata.slot === 'Expression';
    const blink = metadata.slot === 'Eyes' && FACE_SIDECAR_STYLES.has(metadata.style);
    const restoresDefault = typeof metadata.slot === 'string' &&
      restoreDefaults.get(metadata.slot) === metadata.style;
    if (!expression && !blink && !restoresDefault) continue;
    queue.push({ node, metadata, slot: expression ? 'Expression' : metadata.slot as string, style: metadata.style, selected: false });
  }
  const topArms: NonNullable<RigDataset['topArms']> = {};
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    const key = stablePackKey(current.node.ref);
    if (loadedOutfits.has(key)) {
      if (current.selected) fail(AVATAR_ERROR_CODES.CONFLICT, `Duplicate selected outfit ${key}`);
      continue;
    }
    const outfit = parseOutfit(current.node, current.metadata, current.slot, current.style);
    loadedOutfits.set(key, outfit);
    for (const view of [...outfit.views, ...outfit.companionViews]) {
      if (Object.hasOwn(library, view.mesh.key)) fail(AVATAR_ERROR_CODES.CONFLICT, `Conflicting mesh key ${view.mesh.key}`);
      library[view.mesh.key] = view.mesh;
    }
    if (current.selected) {
      const directions: Partial<Record<ArtDirection, string>> = {};
      for (const view of outfit.views) directions[view.direction] = view.mesh.key;
      catalog[current.slot] ??= {};
      catalog[current.slot][current.style] = directions;
      mergeUnique(topArms, { [current.style]: outfit.topArms }, 'topArms');
    }
    if (current.selected) {
      for (const value of Object.values(outfit.topArms)) {
        if (typeof value !== 'object' || value === null || !('slot' in value) || !('style' in value)) continue;
        const linked = Array.isArray(current.metadata.linkedParts)
          ? current.metadata.linkedParts.map(entry => record(entry, 'outfit.metadata.linkedParts'))
            .find(entry => entry.slot === value.slot && entry.style === value.style)
          : undefined;
        if (!linked || !isPackRef(linked.ref)) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `Invalid linked part reference for ${value.slot}/${value.style}`);
        const linkedNode = exactNode(graph, linked.ref, `linked part ${value.slot}/${value.style}`);
        if (linkedNode.manifest.type !== 'outfit') fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, `Linked part ${value.slot}/${value.style} is not an outfit`);
        queue.push({ node: linkedNode, metadata: metadataFor(options, linkedNode), slot: value.slot, style: value.style, selected: false });
      }
    }
  }
  const viewSprites: NonNullable<RigDataset['viewSprites']> = {};
  for (const outfit of loadedOutfits.values()) {
    for (const [key, mapping] of Object.entries(outfit.viewSprites)) {
      for (const meshKey of Object.values(mapping)) if (meshKey && !Object.hasOwn(library, meshKey)) fail(AVATAR_ERROR_CODES.NOT_FOUND, `ViewSprite ${key} references missing selected mesh ${meshKey}`);
      if (Object.hasOwn(viewSprites, key) && canonicalJson(viewSprites[key]) !== canonicalJson(mapping)) fail(AVATAR_ERROR_CODES.CONFLICT, `Conflicting ViewSprite mapping ${key}`);
      viewSprites[key] = mapping;
    }
  }
  const action = await assembleActions(options, graph, rig.animation.views);
  const held = assembleHeld(options, rig, action.clipNames, action.tracks, action.sorts, action.requiresHeld);
  const animation: AnimationSpec = {
    views: rig.animation.views,
    ...(action.clips ? { clips: action.clips } : {}),
    ...(action.events ? { events: action.events } : {}),
    ...(action.actions ? { actions: action.actions } : {}),
    ...(action.fps !== undefined ? { fps: action.fps } : {}),
  };
  // Dev-only preview hook: the action studio swaps in an alpha-triangulated hair mesh.
  const meshOverride = (globalThis as {
    __AA_AVATAR_MESH_OVERRIDE__?: Record<string, { verts: number[][]; tris: number[] }>;
  }).__AA_AVATAR_MESH_OVERRIDE__;
  if (meshOverride) {
    for (const [key, value] of Object.entries(meshOverride)) {
      const entry = library[key];
      if (!entry) continue;
      entry.verts = value.verts;
      entry.tris = value.tris;
    }
  }
  return {
    rig: rig.rig,
    library,
    defaults: rig.defaults,
    catalog,
    camera: rig.camera,
    viewSprites,
    ...(Object.keys(topArms).length > 0 ? { topArms } : {}),
    idle: rig.animation.idle,
    animation,
    ...(held ? { held } : {}),
    graphRevision: options.selection.graphRevision,
    colorSets: rig.colorSets,
  };
}

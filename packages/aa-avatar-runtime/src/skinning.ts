import { AvatarActionState, heldItemState, heldQuad, sampleHeldWithState } from './animation';
import { completeRig, hatCenterFix, resolveNode } from './fix16';
import { avatarPalette } from './coloring';
import { applyMat, authoredView, matInv, matMul, sampleNumeric } from './math';
import type {
  AffineMatrix,
  AuthoredView,
  DeformedPart,
  Direction,
  Hand,
  LogicalViewport,
  PartPlan,
  RigNode,
  RuntimeDataset,
  SkinRequest,
} from './types';

export const DEFAULT_LOGICAL: LogicalViewport = { width: 64, height: 64, centerX: 32, pivotY: 32, scale: 1 };

export function logicalViewport(input?: Partial<LogicalViewport>): LogicalViewport {
  const width = input?.width ?? 64;
  const height = input?.height ?? 64;
  return {
    width,
    height,
    centerX: input?.centerX ?? width / 2,
    pivotY: input?.pivotY ?? height / 2,
    scale: input?.scale ?? 1,
  };
}

function planNode(request: SkinRequest, node: RigNode, state: AvatarActionState, rig: RigNode[]): PartPlan | null {
  const resolved = resolveNode(request.dataset, node, request.look, {
    handStyle: state.snapshot.handStyle,
    poseDrive: true,
    playing: state.snapshot.playing,
  });
  if (!resolved) return null;
  let rest = node.rest;
  if (node.anchor && node.node === 'HatSprite') {
    const artDirection = request.look.direction === 'L' ? 'R' : request.look.direction === 'R' ? 'L' : request.look.direction;
    const hairNode = rig.find(candidate => candidate.node === 'HairSprite');
    const hairKey = hairNode ? resolveNode(request.dataset, hairNode, request.look)?.key : undefined;
    const fix = hatCenterFix(request.dataset, resolved.style, artDirection, resolved.key, hairKey, request.look.slots.Hair);
    if (fix) rest = rest.map(matrix => [matrix[0], matrix[1], matrix[2] + fix, matrix[3], matrix[4], matrix[5]]);
  }
  const view = authoredView(request.look.direction);
  const baseSort = node.node === 'HairBack' ? (view === 'F' ? -9999 : 9999) : node.sort;
  return {
    node: node.node,
    sort: baseSort,
    baseSort,
    slot: resolved.slot,
    style: resolved.style,
    key: resolved.key,
    mesh: resolved.entry,
    asset: resolved.entry.asset,
    maskAsset: resolved.entry.maskAsset,
    palette: avatarPalette(request.dataset, request.look, resolved.slot, resolved.style),
    verts: resolved.entry.verts,
    tris: resolved.entry.tris,
    rest,
    skin: rest.map(matrix => [...matrix]),
    anchor: node.anchor,
    flipX: !!node.flipX,
    flipY: !!node.flipY,
    rot: node.rot ?? 0,
  };
}

function heldPart(hand: Hand, sort: number): PartPlan {
  const empty = heldQuad({ img: '', offset: [0, 0], w: 1, h: 1, rw: 0, rh: 0, ox: 0, oy: 0, px: 0, py: 0 });
  return {
    node: `HeldItem_${hand}`,
    hand,
    held: true,
    sort,
    baseSort: sort,
    slot: null,
    style: '',
    key: '',
    verts: empty,
    tris: [0, 2, 1, 1, 2, 3],
    rest: [[1, 0, 0, 0, 1, 0]],
    skin: [[1, 0, 0, 0, 1, 0]],
    flipX: false,
    flipY: false,
    rot: 0,
    heldId: 0,
    heldOn: false,
  };
}

export interface PartBuild {
  parts: PartPlan[];
  view: AuthoredView;
  direction: Direction;
  state: AvatarActionState;
  logical: LogicalViewport;
  camera: RuntimeDataset['camera'];
  held?: RuntimeDataset['held'];
}

export function buildPartPlan(request: SkinRequest, suppliedState?: AvatarActionState): PartBuild {
  const state = suppliedState ?? new AvatarActionState(request.dataset);
  if (suppliedState) state.setDirection(request.look.direction);
  else {
    state.setDirection(request.look.direction);
    state.select(request.action ?? 'Idle', request.phase ?? 'Loop');
    state.setTime(request.time);
    state.setPlaying(true);
  }
  const view = authoredView(request.look.direction);
  const completedRig = completeRig(request.dataset);
  const rig = completedRig[view];
  const parts: PartPlan[] = [];
  for (const node of rig) {
    const part = planNode(request, node, state, rig);
    if (part) parts.push(part);
  }
  if (request.dataset.held) {
    for (const hand of ['R', 'L'] as const) parts.push(heldPart(hand, request.dataset.held.socket.sort[view][hand]));
  }
  parts.sort((a, b) => a.sort - b.sort || (a.node < b.node ? -1 : a.node > b.node ? 1 : 0));
  return {
    parts,
    view,
    direction: request.look.direction,
    state,
    logical: logicalViewport(request.logical),
    camera: request.dataset.camera,
    held: request.dataset.held,
  };
}

/** Sample tracks and anchored matrices in place. Hand event changes require a new part plan. */
export function samplePartSkins(
  request: SkinRequest,
  build: PartBuild,
  pose: Record<string, AffineMatrix[]>,
): Record<Hand, number> {
  const held = request.dataset.held;
  const snapshot = build.state.snapshot;
  const clipName = snapshot.clipName ?? (snapshot.usingIdleFallback ? 'Idle' : null);
  const ids = heldItemState(held, clipName, snapshot.time, build.view);
  for (const part of build.parts) {
    if (part.held) {
      const sample = sampleHeldWithState(request, part, pose, build.state, ids);
      if (!sample) continue;
      part.heldId = sample.id;
      part.sort = sample.sort;
      part.flipX = sample.flipX;
      part.flipY = sample.flipY;
      part.heldOn = !!sample.id && !!pose[`HandSprite_${part.hand}`]?.length && sample.gate > 0.5;
      if (sample.direction) {
        part.verts = heldQuad(sample.direction);
        part.asset = sample.direction.asset;
        part.key = sample.direction.img;
      }
      if (part.heldOn) part.skin = sample.skin;
      continue;
    }
    const matrices = pose[part.node];
    if (!matrices && part.anchor) {
      const animated = pose[part.anchor.node]?.[0];
      if (animated) {
        part.skin = [matMul(matMul(animated, matInv(part.anchor.rest)), part.rest[0])];
        continue;
      }
    }
    part.skin = matrices ?? part.rest;
    // The authored back-view barefoot texture sits 0.01 world units below the leg.
    // Match the source renderer's explicit seam correction; never move other shoes/views.
    if (build.view === 'B' && part.slot === 'Shoes' && part.style === 'Barefoot' && /^Shoe/.test(part.node)) {
      part.skin = part.skin.map(matrix => [matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5] + 0.01]);
    }
    const value = sampleNumeric(held?.bodySorts?.[clipName ?? '']?.[build.view]?.[part.node], snapshot.time, snapshot.duration);
    part.sort = value === null ? part.baseSort : Math.round(value);
  }
  applyRaisedArmSort(request, build);
  return ids;
}

function boundsY(positions: Float32Array): { cy: number; h: number } | null {
  if (positions.length < 2) return null;
  let low = Infinity;
  let high = -Infinity;
  let sum = 0;
  for (let index = 1; index < positions.length; index += 2) {
    low = Math.min(low, positions[index]);
    high = Math.max(high, positions[index]);
    sum += positions[index];
  }
  return { cy: sum / (positions.length / 2), h: high - low };
}

function applyRaisedArmSort(request: SkinRequest, build: PartBuild): void {
  if (build.state.snapshot.usingIdleFallback || (build.view !== 'F' && build.view !== 'S')) return;
  const clipName = build.state.snapshot.clipName;
  if (clipName && request.dataset.held?.bodySorts?.[clipName]?.[build.view]?.HairSprite) return;
  const head = build.parts.find(part => part.node === 'HeadSprite');
  const hair = build.parts.find(part => part.node === 'HairSprite');
  if (!head || !hair) return;
  const headBounds = boundsY(deformUnchecked(head, build));
  if (!headBounds) return;
  for (const hand of build.view === 'F' ? ['L', 'R'] as const : ['R'] as const) {
    const handPart = build.parts.find(part => part.node === `HandSprite_${hand}`);
    if (!handPart) continue;
    const handBounds = boundsY(deformUnchecked(handPart, build));
    if (!handBounds || handBounds.cy >= headBounds.cy + headBounds.h * 0.75) continue;
    for (const part of build.parts) {
      if (part.held && part.hand === hand) part.sort = hair.sort + 1;
      else if (part.node === `HandSprite_${hand}`) part.sort = hair.sort + 2;
      else if (part.node === `ForeArmSprite_${hand}`) part.sort = hair.sort + 3;
    }
  }
}

function project(worldX: number, worldY: number, viewport: LogicalViewport, camera: RuntimeDataset['camera']): [number, number] {
  // The source camera is 700x1000. A square preview/snapshot must letterbox it
  // with one uniform scale; scaling each axis independently flattens the avatar.
  const projectionScale = Math.min(viewport.width / 700, viewport.height / 1000) * viewport.scale;
  const sourceX = camera.originX + worldX * camera.ppu;
  const sourceY = camera.originY - worldY * camera.ppu;
  return [
    (sourceX - 350) * projectionScale + viewport.centerX,
    (sourceY - 500) * projectionScale + viewport.pivotY,
  ];
}

export function mirrorAroundCenter(x: number, centerX: number): number {
  return 2 * centerX - x;
}

interface DeformContext {
  logical: LogicalViewport;
  camera: RuntimeDataset['camera'];
  direction: Direction;
}

function deformUnchecked(part: PartPlan, build: DeformContext): Float32Array {
  const { logical: viewport, camera, direction } = build;
  const output = new Float32Array(part.verts.length * 2);
  const radians = part.rot * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  if (part.skin.length === 0) throw new Error(`Part ${part.node} has no skin matrices`);
  part.verts.forEach((vertex, index) => {
    if (vertex.length < 10) throw new Error(`Part ${part.node} has an invalid weighted vertex`);
    let x = part.flipX ? -vertex[0] : vertex[0];
    let y = part.flipY ? -vertex[1] : vertex[1];
    if (radians) {
      const rotatedX = x * cosine - y * sine;
      y = x * sine + y * cosine;
      x = rotatedX;
    }
    let worldX = 0;
    let worldY = 0;
    for (let influence = 0; influence < 4; influence++) {
      const weight = vertex[4 + influence];
      if (!weight) continue;
      const rawIndex = vertex[8 + influence];
      if (!Number.isFinite(rawIndex)) throw new Error(`Part ${part.node} has an invalid bone index`);
      const boneIndex = Math.max(0, Math.min(Math.round(rawIndex), part.skin.length - 1));
      const point = applyMat(part.skin[boneIndex], x, y);
      worldX += point[0] * weight;
      worldY += point[1] * weight;
    }
    let [pixelX, pixelY] = project(worldX, worldY, viewport, camera);
    if (direction === 'R') pixelX = mirrorAroundCenter(pixelX, viewport.centerX);
    output[index * 2] = pixelX;
    output[index * 2 + 1] = pixelY;
  });
  return output;
}

export function deformPart(
  part: PartPlan,
  viewport: LogicalViewport,
  direction: Direction,
  camera: RuntimeDataset['camera'],
): DeformedPart {
  const positions = deformUnchecked(part, { logical: viewport, camera, direction });
  const uvs = new Float32Array(part.verts.length * 2);
  part.verts.forEach((vertex, index) => {
    uvs[index * 2] = vertex[2];
    uvs[index * 2 + 1] = vertex[3];
  });
  return {
    part,
    positions,
    uvs,
    indices: new Uint32Array(part.tris),
    zIndex: part.sort * 100,
    visible: !part.held || !!part.heldOn,
  };
}

export function skinRequestFrame(request: SkinRequest, state?: AvatarActionState): DeformedPart[] {
  const build = buildPartPlan(request, state);
  const pose = build.state.pose(build.view, request.dataset.idle);
  samplePartSkins(request, build, pose);
  return build.parts.map((part, index) => ({
    ...deformPart(part, build.logical, build.direction, build.camera),
    zIndex: part.sort * 100 + index,
  }));
}

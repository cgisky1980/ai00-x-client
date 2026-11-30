import { matInv, matMul } from './math';
import type { ArtDirection, Direction, LookInput, MeshEntry, RigDataset, RigNode } from './types';

export const NODE_SOCKET: Readonly<Record<string, number>> = {
  HairSprite: 1, HairBack: 27, HeadSprite: 2, HatSprite: 3, EyesSprite: 4,
  MouthSprite: 5, CheeksSprite: 6, FacialHairSprite: 7, GlassesSprite: 8,
  TopSprite: 9, BottomSprite: 10, BottomSprite_Back: 11, BeltSprite: 12,
  SkirtSprite: 13, ShoeFrontSprite_L: 14, ShoeBackSprite_L: 15,
  ShoeFrontSprite_R: 16, ShoeBackSprite_R: 17, SleeveSprite_L: 18,
  SleeveSprite_R: 19, ForeArmSprite_L: 20, ForeArmSprite_R: 21,
  HandSprite_L: 22, HandSprite_R: 23,
};
export const CHAINS: Readonly<Record<ArtDirection, readonly ArtDirection[]>> = {
  F: ['F', 'S', 'L', 'R', 'B'], B: ['B', 'L', 'R', 'S', 'F'],
  S: ['S', 'L', 'R', 'F', 'B'], L: ['L', 'R', 'S', 'F', 'B'], R: ['R', 'S', 'L', 'F', 'B'],
};
export const HAIRBACK_CHAIN: Readonly<Record<ArtDirection, readonly ArtDirection[]>> = {
  F: ['F'], B: ['B'], S: ['S', 'L', 'R'], L: ['L'], R: ['R'],
};
/** ViewSprite exporter could not choose one universal truth for these key/direction pairs. */
export const ARM_LEG_CONFLICTS = [
  'Arm|BZ|18:R', 'Arm|BZ|19:L', 'Arm|CC|18:R', 'Arm|R|18:R',
  'Arm|R|19:L', 'Leg|17|20:R', 'Leg|17|21:L',
] as const;
// The exporter reports eight conflicting directions across these records; only seven distinct
// semantic key/direction pairs occur after collapsing duplicate votes.
export function artDirOf(direction: Direction): ArtDirection {
  return direction === 'L' ? 'R' : direction === 'R' ? 'L' : direction;
}
function legacyDir(dir: ArtDirection): ArtDirection { return dir === 'L' || dir === 'R' ? 'S' : dir; }
export type ResolutionSource = 'view-sprite' | 'hairback' | 'shoes' | 'top-arms' | 'strict-side' | 'hands' | 'chains' | 'fallback' | 'hidden' | 'expression';
export interface NodeResolution {
  entry: MeshEntry; key: string; slot: string; style: string; source: ResolutionSource;
  fallbackReason?: 'missing-map' | 'conflicting-map' | 'missing-bottomback-map' | 'missing-hands-map' | 'missing-mesh';
}
interface Result { entry: MeshEntry; key: string; slot: string; style: string; source: ResolutionSource; fallbackReason?: NodeResolution['fallbackReason'] }
interface ResolveOptions { handStyle?: string | null; poseDrive?: boolean; playing?: boolean; expression?: { eyes?: string; mouth?: string } | null }

function make(library: Record<string, MeshEntry>, key: string, slot: string, style: string, source: ResolutionSource, fallbackReason?: NodeResolution['fallbackReason']): Result | null {
  const entry = library[key];
  return entry ? { entry, key, slot, style, source, fallbackReason } : null;
}
function mapped(dataset: RigDataset, prefix: string, style: string, socket: number, dir: ArtDirection, slot: string): Result | null {
  if (dir !== 'L' && dir !== 'R') return null;
  const recKey = `${prefix}|${style}|${socket}`;
  const rec = dataset.viewSprites?.[recKey];
  if (!rec) return null;
  const key = rec[dir];
  if (key && dataset.library[key]) return make(dataset.library, key, slot, style, 'view-sprite');
  return null;
}
function mappedNode(dataset: RigDataset, node: RigNode, prefix: string, style: string, dir: ArtDirection, slot: string): Result | null {
  const socket = NODE_SOCKET[node.node];
  if (socket === undefined) return null;
  return mapped(dataset, prefix, style, socket, dir, slot) ??
    node.lib.map(lib => mapped(dataset, lib, style, socket, dir, slot)).find(Boolean) as Result | null ?? null;
}
function findMesh(dataset: RigDataset, prefix: string, style: string, dir: ArtDirection, slot: string, source: ResolutionSource = 'chains', fallbackReason?: NodeResolution['fallbackReason']): Result | null {
  for (const d of CHAINS[dir]) {
    const r = make(dataset.library, `${prefix}|${style}|${d}`, slot, style, source, fallbackReason);
    if (r) return r;
  }
  return null;
}
function strict(dataset: RigDataset, prefix: string, style: string, dir: ArtDirection, slot: string): Result | null {
  return make(dataset.library, `${prefix}|${style}|${dir}`, slot, style, 'strict-side');
}
/** Expression sprites live under Expression|<style>|<dir>, but face events may
 * reference base Eyes/Mouth styles (e.g. blink -> Eyes Closed1). Try all three. */
export function expressionMesh(dataset: RigDataset, style: string, dir: ArtDirection): { entry: MeshEntry; key: string } | null {
  for (const candidate of CHAINS[dir]) {
    for (const prefix of ['Expression', 'Eyes', 'Mouth']) {
      const key = `${prefix}|${style}|${candidate}`;
      const entry = dataset.library[key];
      if (entry) return { entry, key };
    }
  }
  return null;
}
function tryStyle(dataset: RigDataset, node: RigNode, slot: string, style: string, dir: ArtDirection): Result | null {
  const first = dataset.catalog?.[slot]?.[style]?.[dir] ?? dir;
  const dirs = [first, ...CHAINS[dir].filter(d => d !== first)];
  for (const lib of node.lib) for (const d of dirs) {
    const r = make(dataset.library, `${lib}|${style}|${d}`, slot, style, 'chains');
    if (r) return r;
  }
  return null;
}
function conflictFor(prefix: string, style: string, socket: number, dir: ArtDirection): boolean {
  return (ARM_LEG_CONFLICTS as readonly string[]).includes(`${prefix}|${style}|${socket}:${dir}`);
}
function fallbackReason(dataset: RigDataset, node: RigNode, prefix: string, style: string, dir: ArtDirection): NodeResolution['fallbackReason'] {
  const socket = NODE_SOCKET[node.node];
  if (socket !== undefined && conflictFor(prefix, style, socket, dir)) return 'conflicting-map';
  if (node.node === 'BottomSprite_Back') return 'missing-bottomback-map';
  if (node.slot === 'Hands') return 'missing-hands-map';
  return dataset.viewSprites?.[`${prefix}|${style}|${socket}`] ? 'missing-mesh' : 'missing-map';
}
/** ViewSprite -> special rules -> CHAINS. Never infer side semantics from filename suffixes. */
export function resolveNode(dataset: RigDataset, node: RigNode, look: LookInput, options: ResolveOptions = {}): NodeResolution | null {
  const dir = artDirOf(look.direction);
  const fallback = legacyDir(dir);
  const expressionStyle = node.node === 'EyesSprite' ? options.expression?.eyes : node.node === 'MouthSprite' ? options.expression?.mouth : undefined;
  if (expressionStyle) {
    const hit = expressionMesh(dataset, expressionStyle, dir);
    if (hit) return { entry: hit.entry, key: hit.key, slot: 'Expression', style: expressionStyle, source: 'expression' };
  }
  const sel = look.slots;
  const defaults = dataset.defaults.sel;
  const conflictReason = fallbackReason(dataset, node, node.lib[0] ?? node.slot, sel[node.slot] ?? '', dir);
  if (node.slot === 'HairBack' || node.node === 'HairBack') {
    const style = sel.Hair || defaults.Hair;
    if (!style) return null;
    const hit = mappedNode(dataset, node, 'HairBack', style, dir, 'HairBack');
    if (hit) return hit;
    const exact = make(dataset.library, `HairBack|${style}|${dir}`, 'HairBack', style, 'hairback', 'missing-map');
    if (exact) return exact;
    // HairBack companions can be authored for one side only (SideBraid ships
    // just R). If the opposite side exists, this is a side-specific layer and
    // must never be mirrored onto the other view; otherwise fall back to S.
    if (dir === 'L' || dir === 'R') {
      const opposite = dir === 'L' ? 'R' : 'L';
      if (dataset.library[`HairBack|${style}|${opposite}`]) return null;
      return make(dataset.library, `HairBack|${style}|S`, 'HairBack', style, 'hairback', 'missing-map');
    }
    return null;
  }
  if (node.node === 'BottomSprite_Back') {
    const style = sel.Bottom || defaults.Bottom;
    if (!style) return null;
    const hit = mappedNode(dataset, node, 'BottomBack', style, dir, 'BottomBack');
    if (hit) return hit;
    let r = make(dataset.library, `BottomBack|${style}|${fallback}`, 'BottomBack', style, 'chains', conflictReason);
    if (!r && fallback === 'S') r = make(dataset.library, 'BottomBack|None|S', 'BottomBack', style, 'fallback', conflictReason);
    return r;
  }
  if (/^ShoeBackSprite_[LR]$/.test(node.node)) {
    const socket = NODE_SOCKET[node.node];
    const hit = mapped(dataset, 'Shoes', 'Barefoot', socket, dir, 'Shoes');
    if (hit) return hit;
    const d = fallback === 'S' ? (node.node.endsWith('_L') ? 'L' : 'R') : fallback;
    return findMesh(dataset, 'Shoes', 'Barefoot', d, 'Shoes', 'shoes', conflictReason);
  }
  if (/^ShoeFrontSprite_[LR]$/.test(node.node)) {
    const slipper = sel.Slippers;
    if (slipper) {
      const hit = mappedNode(dataset, node, 'Slippers', slipper, dir, 'Slippers') ?? findMesh(dataset, 'Slippers', slipper, fallback, 'Slippers', 'shoes', conflictReason);
      if (hit) return hit;
    }
    const style = sel.Shoes || defaults.Shoes;
    if (!style || style === 'Barefoot') return null;
    return mappedNode(dataset, node, 'Shoes', style, dir, 'Shoes') ?? findMesh(dataset, 'Shoes', style, fallback, 'Shoes', 'shoes', conflictReason);
  }
  if (/^(SleeveSprite|ForeArmSprite)_[LR]$/.test(node.node)) {
    const sleeve = node.node.startsWith('Sleeve');
    const top = sel.Dress || sel.Top || defaults.Top;
    const bound = top ? dataset.topArms?.[top] : undefined;
    const part = bound?.[sleeve ? 'sleeve' : 'forearm'];
    const prefix = part?.slot ?? (sleeve ? 'Arm' : 'Leg');
    const style = part?.style ?? defaults[sleeve ? 'Sleeve' : 'ForeArm'] ?? 'TShirt_Secondary';
    const slot = sleeve ? 'Sleeve' : 'ForeArm';
    const socket = NODE_SOCKET[node.node];
    // Explicitly bypass known conflicting Arm/Leg records and record the compatibility fallback.
    if (!conflictFor(prefix, style, socket, dir)) {
      const hit = mappedNode(dataset, node, prefix, style, dir, slot);
      if (hit) return hit;
    }
    return findMesh(dataset, prefix, style, fallback, slot, 'top-arms', conflictReason) ??
      findMesh(dataset, sleeve ? 'Arm' : 'Leg', 'TShirt_Secondary', fallback, slot, 'fallback', conflictReason);
  }
  if (node.node === 'GlassesSprite' && dir !== 'F') {
    const style = sel.Glasses || sel.Glassess;
    if (!style) return null;
    return mappedNode(dataset, node, 'Glasses', style, dir, 'Glasses') ??
      mappedNode(dataset, node, 'Glassess', style, dir, 'Glasses') ??
      strict(dataset, 'Glasses', style, 'S', 'Glasses') ?? strict(dataset, 'Glassess', style, 'S', 'Glasses');
  }
  if (node.node === 'FacialHairSprite' && dir !== 'F') {
    const style = sel.FacialHair;
    if (!style) return null;
    return mappedNode(dataset, node, 'FacialHair', style, dir, 'FacialHair') ?? strict(dataset, 'FacialHair', style, 'S', 'FacialHair');
  }
  let selectedStyle: string | undefined;
  let selectedSlot: string | undefined;
  for (const candidate of node.slots) {
    if (sel[candidate]) { selectedSlot = candidate; selectedStyle = sel[candidate]; break; }
  }
  if (!selectedStyle) {
    if (defaults[node.slot]) { selectedSlot = node.slot; selectedStyle = defaults[node.slot]; }
    else if (node.slots[0] && defaults[node.slots[0]]) { selectedSlot = node.slots[0]; selectedStyle = defaults[node.slots[0]]; }
  }
  const slot = selectedSlot;
  const style = selectedStyle;
  if (!slot || !style) return null;
  const handNode = /HandSprite_[LR]$/.test(node.node);
  const effective = slot === 'Hands' && handNode ? 'R' : dir;
  if (slot !== 'Hands') {
    const hit = mappedNode(dataset, node, slot, style, dir, slot);
    if (hit) return hit;
  }
  if (slot === 'Hands' && options.poseDrive !== false && options.playing !== false && options.handStyle) {
    const hit = tryStyle(dataset, node, slot, options.handStyle, effective);
    if (hit) return { ...hit, source: 'hands' };
  }
  const hit = tryStyle(dataset, node, slot, style, effective);
  if (hit) return { ...hit, source: handNode ? 'hands' : 'chains', fallbackReason: handNode || (dir !== 'L' && dir !== 'R') ? undefined : conflictReason };
  const fb = defaults[slot] || dataset.defaults.fallback[slot] || dataset.defaults.fallback[node.slot];
  if (fb && fb !== style) {
    const r = tryStyle(dataset, node, slot, fb, effective);
    if (r) return { ...r, source: 'fallback', fallbackReason: 'missing-mesh' };
  }
  for (const lib of node.lib) {
    const lf = dataset.defaults.fallback[lib];
    if (!lf) continue;
    const r = tryStyle(dataset, node, lib, lf, effective);
    if (r) return { ...r, slot: lib, source: 'fallback', fallbackReason: 'missing-mesh' };
  }
  return null;
}
export function meshCenterX(entry: MeshEntry | undefined): number | null {
  if (!entry?.verts.length) return null;
  let lo = Infinity, hi = -Infinity;
  for (const v of entry.verts) { lo = Math.min(lo, v[0]); hi = Math.max(hi, v[0]); }
  return (lo + hi) / 2;
}
/** Compensate using the actual selected art-direction hat AND hair keys, not the S rig. */
export function hatCenterFix(dataset: RigDataset, style: string, dir: ArtDirection, hatKey: string, hairKey?: string, hairStyle?: string): number {
  const hs = hairStyle || dataset.defaults.sel.Hair;
  if (!hs) return 0;
  const f = meshCenterX(dataset.library[`Hat|${style}|F`]);
  const t = meshCenterX(dataset.library[hatKey]);
  const hf = meshCenterX(dataset.library[`Hair|${hs}|F`]);
  const ht = meshCenterX(dataset.library[hairKey ?? `Hair|${hs}|${dir}`]);
  return f === null || t === null || hf === null || ht === null ? 0 : (f - t) - (hf - ht);
}
/** Add authored accessory nodes missing from exported B/S rigs, preserving their local offset. */
export function completeRig(dataset: RigDataset): Record<'F' | 'B' | 'S', RigNode[]> {
  const out = { F: dataset.rig.F, B: dataset.rig.B, S: dataset.rig.S };
  const template = new Map(out.F.map(n => [n.node, n]));
  for (const view of ['B', 'S'] as const) {
    const byName = new Map(out[view].map(n => [n.node, n]));
    const result = out[view].slice();
    const add = (name: string, sort: number, anchor: string) => {
      const tpl = template.get(name), target = byName.get(anchor);
      if (!tpl || !target?.rest.length || byName.has(name)) return;
      const sourceAnchor = template.get(anchor);
      if (!sourceAnchor?.rest.length) return;
      const offset = matMul(matInv(sourceAnchor.rest[0]), tpl.rest[0]);
      const rest = matMul(target.rest[0], offset);
      result.push({ ...tpl, sort, rest: [rest], anchor: { node: anchor, rest: target.rest[0] } });
    };
    // The exported back rig has no head node; the hair normally covers the
    // skull, but short/partial styles would leave a transparent hole. Draw the
    // authored head B sprite under the hair and follow the hair's head bone.
    add('HeadSprite', 10, 'HairSprite');
    add('HatSprite', 10002, 'HairSprite');
    if (view === 'S') { add('GlassesSprite', 10000, 'EyesSprite'); add('FacialHairSprite', 11, 'MouthSprite'); }
    out[view] = result;
  }
  return out;
}

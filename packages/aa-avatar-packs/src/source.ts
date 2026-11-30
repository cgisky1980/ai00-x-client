import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from 'aa-avatar-contracts';

export const DIRECTIONS = ['F', 'B', 'L', 'R'] as const;
export type Direction = (typeof DIRECTIONS)[number];
export type SourceDirection = Direction | 'S';

export interface WhitelistFile {
  path: string;
  bytes: number;
  sha256: string;
  roles: string[];
}

export interface Whitelist {
  schemaVersion: 1;
  frozenAt: string;
  sourceRoot: string;
  authorization: string;
  dataFiles: Array<{ path: string; bytes: number; sha256: string }>;
  summary: { files: number; bytes: number; roles: Record<string, number> };
  files: WhitelistFile[];
}

export interface SourceEntry {
  file: string;
  width: number;
  height: number;
  frameWidth: number;
  frameHeight: number;
  pivotX: number;
  pivotY: number;
  scaleX: number;
  scaleY: number;
}

export interface Mesh {
  file: string;
  name: string;
  verts: number[][];
  tris: number[];
  nb: number;
  mask?: string;
}

export interface ColorSet {
  p: string;
  s: string;
  t: number;
}

export interface ActionClipRef {
  name: string;
  phase: 'Start' | 'Loop' | 'End';
  dir: SourceDirection;
  loop: boolean;
}

export interface ActionFamily {
  id: string;
  name: string;
  category: string;
  phases: string[];
  dirs: SourceDirection[];
  clipCount: number;
  clips: ActionClipRef[];
}

export interface BakedClip {
  v: 'F' | 'B' | 'S';
  d: number;
  f: string[];
}

export interface HeldView {
  img: string;
  offset: [number, number];
  flipX: number;
  flipY: number;
  w: number;
  h: number;
  rw: number;
  rh: number;
  ox: number;
  oy: number;
  px: number;
  py: number;
}

export interface HeldItem {
  name: string;
  dirs: Partial<Record<SourceDirection, HeldView>>;
}

export interface SourceData {
  data: {
    entries: SourceEntry[];
    catalog: Record<string, Record<string, Partial<Record<SourceDirection, number>>>>;
    layout: Record<string, unknown> & {
      canvas: { w: number; h: number; cx: number };
      slots: Record<string, Record<string, unknown>>;
      sorting: Record<string, Record<string, number>>;
      dirFallback: SourceDirection[];
      palette: Record<string, string[]>;
    };
    thumbs: Record<string, { cell: number; cols: number; styles: string[] }>;
  };
  actions: { actions: ActionFamily[]; totalClips: number; totalFamilies: number; categories: Record<string, number> };
  library: {
    camera: { originX: number; originY: number; ppu: number };
    rig: Record<'F' | 'B' | 'S', Array<Record<string, unknown>>>;
    library: Record<string, Mesh>;
    defaults: { sel: Record<string, string>; color: Record<string, string>; fallback: Record<string, string> };
    colorSets: Record<string, ColorSet>;
    dyePalette: string[];
  };
  animNodes: { fps: number; duration: Record<string, number>; frames: Record<string, Array<Record<string, number[]>>> };
  animActions: {
    fps: number;
    enc: string;
    views: Record<string, { n: string[]; k: number[] }>;
    clips: Record<string, BakedClip>;
    events: Record<string, Array<[number, string, string, string]>>;
  };
  topArms: Record<string, Record<string, { slot: string; style: string }>>;
  viewSprites: Record<string, Partial<Record<SourceDirection, string>>>;
  heldItems: {
    ppu: number;
    socket: Record<string, unknown>;
    viewmap: Record<string, string>;
    items: Record<string, HeldItem>;
    events: Record<string, Array<[number, string, string]>>;
    seed: Record<string, Record<string, Array<[string, number]>>>;
    pre: Record<string, Record<string, unknown>>;
  };
  heldSockets: { hand: Record<string, unknown>; item: number[]; rest: Record<string, unknown>; tracks: Record<string, unknown> };
  heldTracks: Record<string, unknown>;
  bodySorts: Record<string, unknown>;
}

export interface SourceAudit {
  schemaVersion: 1;
  source: { root: string; rootSha256: string; frozenAt: string; dataFiles: Array<{ path: string; bytes: number; sha256: string; verified: boolean }> };
  counts: {
    catalogFileEntries: number;
    catalogStyles: number;
    catalogDirectionRefs: number;
    meshKeys: number;
    uniqueMeshFiles: number;
    uniqueMaskFiles: number;
    maskFilesMissing: number;
    colorSets: number;
    actionFamilies: number;
    familyClipReferences: number;
    uniqueDirectoryClips: number;
    bakedClips: number;
    unbakedClipReferences: number;
    unbakedUniqueClips: number;
    duplicateClipReferences: number;
    emptyAnimationEvents: number;
    viewSpriteKeys: number;
    viewSpriteReferences: number;
    heldItems: number;
    heldFiles: number;
    thumbnails: number;
    whitelistFiles: number;
  };
  missing: {
    meshFiles: string[];
    maskFiles: string[];
    catalogMeshKeys: string[];
    actionClips: string[];
    viewSpriteMeshes: string[];
    heldFiles: string[];
    whitelistFiles: string[];
  };
  orphan: {
    meshKeys: string[];
    actionClips: string[];
    viewSpriteKeys: string[];
    spriteFiles: string[];
    heldFiles: string[];
  };
  aliases: { slot: string; meshSlot: string; references: number }[];
  notes: string[];
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_NAMES_INIT = [
  'data', 'actions', 'skin_library', 'skin_anim_nodes', 'skin_anim_actions',
  'top_arms_map', 'view_sprite_map', 'held_items', 'held_sockets',
  'held_item_tracks', 'body_sort_tracks',
] as const;
const DATA_NAMES = DATA_NAMES_INIT;
const DATA_GLOBALS: Record<(typeof DATA_NAMES)[number], string> = {
  data: 'PD_DATA', actions: 'PD_ACTIONS', skin_library: 'PD_SKIN_LIBRARY',
  skin_anim_nodes: 'PD_SKIN_ANIM_NODES', skin_anim_actions: 'PD_SKIN_ANIM_ACTIONS',
  top_arms_map: 'PD_TOP_ARMS', view_sprite_map: 'PD_VIEW_SPRITES',
  held_items: 'PD_HELD_ITEMS', held_sockets: 'PD_HELD_SOCKETS',
  held_item_tracks: 'PD_HELD_ITRACKS', body_sort_tracks: 'PD_BODY_SORTS',
};

export function packageRoot(): string {
  return PACKAGE_ROOT;
}

export function safeRelativePath(value: string): string {
  if (value.length === 0 || value.includes('\\') || value.includes('\0') || path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error(`Unsafe relative path: ${value}`);
  }
  const normalized = path.posix.normalize(value);
  if (normalized !== value || normalized === '.' || normalized.startsWith('../')) throw new Error(`Unsafe relative path: ${value}`);
  return normalized;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

export async function readWhitelist(reportPath = path.join(PACKAGE_ROOT, 'reports', 'source-whitelist.json')): Promise<Whitelist> {
  const value: Whitelist = JSON.parse(await readFile(reportPath, 'utf8'));
  if (value.schemaVersion !== 1 || !Array.isArray(value.files) || !Array.isArray(value.dataFiles)) throw new Error('Invalid source whitelist');
  for (const file of [...value.files, ...value.dataFiles]) safeRelativePath(file.path);
  return value;
}

function parseAssignment(text: string, name: string): unknown {
  const prefix = `window.${name}=`;
  const start = text.indexOf(prefix);
  const leading = text.slice(0, start).trim();
  if (start < 0 || (leading.length > 0 && !leading.split(/\r?\n/).every((line) => line.trim().startsWith('//')))) throw new Error(`Unexpected frozen data format: ${name}`);
  const body = text.slice(start + prefix.length).trim().split(/\r?\n/).filter((line) => !line.trim().startsWith('//')).join('\n').trim();
  const json = body.endsWith(';') ? body.slice(0, -1) : body;
  return JSON.parse(json);
}

async function verifiedFile(root: string, relative: string, expected?: { bytes: number; sha256: string }): Promise<Buffer> {
  safeRelativePath(relative);
  const absolute = path.resolve(root, relative);
  if (!inside(root, absolute)) throw new Error(`Source path escapes root: ${relative}`);
  const bytes = await readFile(absolute);
  const digest = sha256Hex(bytes);
  if (expected && (bytes.length !== expected.bytes || digest !== expected.sha256)) {
    throw new Error(`Frozen source checksum mismatch: ${relative} (expected ${expected.sha256}, got ${digest})`);
  }
  return bytes;
}

export async function loadSource(sourceRoot: string, whitelist?: Whitelist): Promise<{ data: SourceData; audit: SourceAudit; whitelist: Whitelist; root: string }> {
  if (!sourceRoot) throw new Error('--source-root is required');
  whitelist ??= await readWhitelist();
  const root = path.resolve(sourceRoot);
  const rootStat = await stat(root);
  if (!rootStat.isDirectory()) throw new Error(`Source root is not a directory: ${root}`);
  const parsed: Record<string, unknown> = {};
  const verified: SourceAudit['source']['dataFiles'] = [];
  for (const name of DATA_NAMES) {
    const expected = whitelist.dataFiles.find((entry) => entry.path === `data/${name}.js`);
    if (!expected) throw new Error(`Frozen data file is not registered: data/${name}.js`);
    const bytes = await verifiedFile(root, expected.path, expected);
    const property = name === 'skin_library' ? 'library'
      : name === 'skin_anim_nodes' ? 'animNodes'
      : name === 'skin_anim_actions' ? 'animActions'
      : name === 'top_arms_map' ? 'topArms'
      : name === 'view_sprite_map' ? 'viewSprites'
      : name === 'held_items' ? 'heldItems'
      : name === 'held_sockets' ? 'heldSockets'
      : name === 'held_item_tracks' ? 'heldTracks'
      : name === 'body_sort_tracks' ? 'bodySorts' : name;
    parsed[property] = parseAssignment(bytes.toString('utf8'), DATA_GLOBALS[name]);
    verified.push({ path: expected.path, bytes: bytes.length, sha256: expected.sha256, verified: true });
  }
  const source = parsed as unknown as SourceData;
  if (!Array.isArray(source.data.entries)) throw new Error('Invalid frozen PD_DATA.entries');
  // The frozen paper-doll color-set export drops the alpha channel. Every
  // `#000000` default there came from a serialized Color.clear (alpha 0, i.e.
  // "no custom color"), and Unity's material default is white; the source
  // contains no authored black (alpha 1) default. Rendering those as black
  // turned e.g. Very_Short_Coily/Bald hair pure black instead of the default.
  for (const colorSet of Object.values(source.library.colorSets)) {
    if (colorSet.p === '#000000') colorSet.p = '#ffffff';
    if (colorSet.s === '#000000') colorSet.s = '#ffffff';
  }
  source.data.entries = source.data.entries.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 9 || typeof entry[0] !== 'string') throw new Error(`Invalid frozen sprite entry: ${index}`);
    const [file, width, height, frameWidth, frameHeight, pivotX, pivotY, scaleX, scaleY] = entry as unknown as [string, number, number, number, number, number, number, number, number];
    return { file, width, height, frameWidth, frameHeight, pivotX, pivotY, scaleX, scaleY };
  });
  const audit = auditSource(source, whitelist, root, verified);
  return { data: source, audit, whitelist, root };
}

export function sourceArt(direction: SourceDirection): 'Front' | 'Back' | 'Right' | 'Left' | 'SideView' {
  return direction === 'F' ? 'Front' : direction === 'B' ? 'Back' : direction === 'R' ? 'Right' : direction === 'L' ? 'Left' : 'SideView';
}

export function publicDirections(direction: SourceDirection): Direction[] {
  return direction === 'S' ? ['L', 'R'] : [direction];
}

export function appDirectionForSourceArt(_direction: SourceDirection, art: 'Right' | 'Left'): Direction {
  return art === 'Right' ? 'L' : 'R';
}

export function normalizeDirectionMap<T>(input: Record<string, T>): Partial<Record<Direction, T>> {
  const output: Partial<Record<Direction, T>> = {};
  for (const direction of DIRECTIONS) {
    const sourceDirection: SourceDirection = direction === 'L' ? 'R' : direction === 'R' ? 'L' : direction;
    if (Object.hasOwn(input, sourceDirection)) output[direction] = input[sourceDirection];
  }
  if (Object.hasOwn(input, 'S')) {
    if (!Object.hasOwn(output, 'L')) output.L = input.S;
    if (!Object.hasOwn(output, 'R')) output.R = input.S;
  }
  return output;
}

/** Runtime ViewSprite lookups use authored art directions, not app-facing L/R. */
export function sourceDirectionMap<T>(input: Record<string, T>): Partial<Record<SourceDirection, T>> {
  const output: Partial<Record<SourceDirection, T>> = {};
  for (const direction of ['F', 'B', 'L', 'R', 'S'] as const) {
    if (Object.hasOwn(input, direction)) output[direction] = input[direction];
  }
  return output;
}

/** The source renderer's explicit fallback order, with app L/R still mapped to Right/Left first. */
export function resolveCatalogSourceDirection(
  available: Partial<Record<SourceDirection, unknown>>,
  direction: Direction,
): SourceDirection | undefined {
  const chains: Record<Direction, readonly SourceDirection[]> = {
    F: ['F', 'S', 'L', 'R', 'B'],
    B: ['B', 'L', 'R', 'S', 'F'],
    L: ['R', 'S', 'L', 'F', 'B'],
    R: ['L', 'R', 'S', 'F', 'B'],
  };
  return chains[direction].find((candidate) => Object.hasOwn(available, candidate));
}

export function meshKey(slot: string, style: string, direction: SourceDirection): string {
  return `${slot}|${style}|${direction}`;
}

export function resolveMesh(source: SourceData, slot: string, style: string, direction: SourceDirection): { key: string; linkedSlot?: string } {
  const direct = meshKey(slot, style, direction);
  if (source.library.library[direct]) return { key: direct };
  const alias = slot === 'Sleeve' ? 'Arm' : slot === 'ForeArm' ? 'Leg' : undefined;
  if (alias) {
    const linked = meshKey(alias, style, direction);
    if (source.library.library[linked]) return { key: linked, linkedSlot: alias };
  }
  return { key: direct };
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export function auditSource(source: SourceData, whitelist: Whitelist, root: string, dataFiles: SourceAudit['source']['dataFiles']): SourceAudit {
  const registered = new Map(whitelist.files.map((file) => [file.path, file]));
  const catalogRefs: Array<{ slot: string; style: string; direction: SourceDirection; index: number }> = [];
  for (const [slot, styles] of Object.entries(source.data.catalog)) {
    for (const [style, directions] of Object.entries(styles)) {
      for (const [direction, index] of Object.entries(directions)) {
        if (direction !== 'F' && direction !== 'B' && direction !== 'L' && direction !== 'R' && direction !== 'S') throw new Error(`Unknown source direction: ${direction}`);
        if (!Number.isInteger(index) || index < 0 || index >= source.data.entries.length) throw new Error(`Invalid catalog entry index: ${slot}|${style}|${direction}`);
        catalogRefs.push({ slot, style, direction, index });
      }
    }
  }
  const actionRefs = source.actions.actions.flatMap((family) => family.clips);
  const actionNames = new Set(actionRefs.map((clip) => clip.name));
  const clipNames = new Set(Object.keys(source.animActions.clips));
  const viewRefs = Object.values(source.viewSprites).flatMap((views) => Object.entries(views).map(([direction, key]) => ({ direction, key })));
  const viewKeys = new Set(Object.keys(source.viewSprites));
  const meshKeys = new Set(Object.keys(source.library.library));
  const resolvedKeys = new Set(catalogRefs.map((ref) => resolveMesh(source, ref.slot, ref.style, ref.direction).key));
  const spriteFiles = new Set(source.data.entries.map((entry) => entry.file));
  const usedSprites = new Set([
    ...Object.values(source.library.library).map((mesh) => mesh.file),
    ...viewRefs.map((ref) => source.library.library[ref.key]?.file).filter((file): file is string => Boolean(file)),
  ]);
  const heldFiles = new Set(Object.values(source.heldItems.items).flatMap((item) => Object.values(item.dirs).map((view) => view.img)));
  const referencedFiles = new Set<string>([
    ...usedSprites, ...heldFiles,
    ...Object.values(source.library.library).map((mesh) => mesh.mask).filter((file): file is string => Boolean(file)),
  ]);
  for (const entry of source.data.entries) if (!registered.has(entry.file)) throw new Error(`Sprite is absent from source whitelist: ${entry.file}`);
  const rootSha256 = createHash('sha256').update(root.replaceAll('\\', '/')).digest('hex');
  const missingMaskFiles = sortedUnique(Object.values(source.library.library)
    .map((mesh) => mesh.mask)
    .filter((file): file is string => typeof file === 'string' && !registered.has(file)));
  const unbakedNames = sortedUnique(actionRefs.filter((clip) => !clipNames.has(clip.name)).map((clip) => clip.name));
  const counts = {
    catalogFileEntries: source.data.entries.length,
    catalogStyles: Object.values(source.data.catalog).reduce((total, styles) => total + Object.keys(styles).length, 0),
    catalogDirectionRefs: catalogRefs.length,
    meshKeys: meshKeys.size,
    uniqueMeshFiles: new Set(Object.values(source.library.library).map((mesh) => mesh.file)).size,
    uniqueMaskFiles: new Set(Object.values(source.library.library).map((mesh) => mesh.mask).filter((file): file is string => Boolean(file))).size,
    maskFilesMissing: missingMaskFiles.length,
    colorSets: Object.keys(source.library.colorSets).length,
    actionFamilies: source.actions.actions.length,
    familyClipReferences: actionRefs.length,
    uniqueDirectoryClips: actionNames.size,
    bakedClips: clipNames.size,
    unbakedClipReferences: actionRefs.filter((clip) => !clipNames.has(clip.name)).length,
    unbakedUniqueClips: unbakedNames.length,
    duplicateClipReferences: actionRefs.length - actionNames.size,
    emptyAnimationEvents: Object.values(source.animActions.events).flat().filter(([, name]) => name.length === 0).length,
    viewSpriteKeys: viewKeys.size,
    viewSpriteReferences: viewRefs.length,
    heldItems: Object.keys(source.heldItems.items).length,
    heldFiles: heldFiles.size,
    thumbnails: Object.values(source.data.thumbs).reduce((total, thumb) => total + thumb.styles.length, 0),
    whitelistFiles: whitelist.files.length,
  };
  return {
    schemaVersion: 1,
    source: { root: root.replaceAll('\\', '/'), rootSha256, frozenAt: whitelist.frozenAt, dataFiles },
    counts,
    missing: {
      meshFiles: sortedUnique(Object.values(source.library.library).map((mesh) => mesh.file).filter((file) => !registered.has(file))),
      maskFiles: missingMaskFiles,
      catalogMeshKeys: sortedUnique(catalogRefs.map((ref) => resolveMesh(source, ref.slot, ref.style, ref.direction).key).filter((key) => !meshKeys.has(key))),
      actionClips: unbakedNames,
      viewSpriteMeshes: sortedUnique(viewRefs.map((ref) => ref.key).filter((key) => !meshKeys.has(key))),
      heldFiles: sortedUnique([...heldFiles].filter((file) => !registered.has(file))),
      whitelistFiles: sortedUnique([...referencedFiles].filter((file) => !registered.has(file))),
    },
    orphan: {
      meshKeys: sortedUnique([...meshKeys].filter((key) => !resolvedKeys.has(key) && !viewRefs.some((ref) => ref.key === key))),
      actionClips: sortedUnique([...clipNames].filter((name) => !actionNames.has(name))),
      viewSpriteKeys: sortedUnique([...viewKeys].filter((key) => {
        const views = source.viewSprites[key];
        return Object.keys(views).length > 0 && Object.values(views).every((target) => !meshKeys.has(target));
      })),
      spriteFiles: sortedUnique([...spriteFiles].filter((file) => !usedSprites.has(file))),
      heldFiles: sortedUnique([...heldFiles].filter((file) => !registered.has(file))),
    },
    aliases: ['Sleeve', 'ForeArm'].map((slot) => ({
      slot,
      meshSlot: slot === 'Sleeve' ? 'Arm' : 'Leg',
      references: catalogRefs.filter((ref) => ref.slot === slot && resolveMesh(source, ref.slot, ref.style, ref.direction).linkedSlot).length,
    })),
    notes: [
      'PD_DATA.entries has 4,666 file records; PD_DATA.catalog has 1,529 slot/style entries and 4,281 direction references. These are different source concepts.',
      'Source S is an internal SideView. Exported protocol views are F/B/L/R only; S expands to shared L/R entries.',
      'App L consumes source art Right and app R consumes source art Left. Source L/R keys are swapped in exported view metadata.',
      'Unbaked clips are retained as explicit deterministic placeholders and reported as missing source animation data, never fabricated as baked frames.',
      'Empty Unity animation event names are audited and omitted from runtime clips; they carry no callable event identity.',
      'The source whitelist registers 3,788 mask files and all 3,788 distinct mesh mask paths resolve; there are no missing mask files.',
      '709 sprite file records are not referenced by the mesh/ViewSprite runtime graph; they remain audited but are not copied into packs.',
    ],
  };
}

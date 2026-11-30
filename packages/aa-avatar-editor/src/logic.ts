import {
  stableAssetKey,
  stablePackKey,
  validateAvatarSelection,
  validatePackManifest,
  validatePackRef,
} from 'aa-avatar-contracts';
import type {
  AvatarSelection,
  ClipDirection,
  PackManifest,
  PackRef,
} from 'aa-avatar-contracts';
import type {
  AvatarEditorActionOption,
  AvatarEditorCatalog,
  AvatarEditorChange,
  AvatarEditorColorField,
  AvatarEditorColorSet,
  AvatarEditorModel,
  AvatarEditorStyleOption,
  AvatarSaveReadiness,
  CatalogPack,
} from './types';

export const AVATAR_EDITOR_DIRECTIONS = ['F', 'B', 'L', 'R'] as const;

// Authored palettes from the source paper-doll renderer. These are content
// colors, not UI theme colors; the editor only offers buttons for them.
export const AVATAR_EDITOR_COLOR_PALETTES = {
  skin: ['#F6D9C0', '#EEC3A3', '#DCAA83', '#C68D63', '#A86D47', '#82503A', '#5D3729'],
  hair: ['#2B2B33', '#5A3A2A', '#8A5230', '#C58B45', '#E8C86A', '#B8484F', '#7B4D8F', '#3F7FA6', '#6FAE7D', '#E5E5EA'],
  cloth: ['#E8534F', '#F28B3C', '#F3C94E', '#6FBF73', '#3FA9A0', '#4F8FD6', '#6C63C5', '#B76AC4', '#E86FA9', '#4A4F5C', '#F4F4F6'],
  eye: ['#2B2B33', '#4A6B8A', '#5B8C5A', '#8A5A3A', '#7A4F8F'],
  accent: ['#F28B8B', '#F3B06A', '#E8D16A', '#8AC48A', '#7AB6D6', '#C79BD8', '#9AA0AD'],
} as const;

const HAIR_COLOR_KEYS = new Set(['Hair', 'FacialHair']);
const SKIN_COLOR_KEYS = new Set(['Arm', 'Head', 'Hands', 'ForeArm', 'Leg']);
const EYE_COLOR_KEYS = new Set(['Eyes']);
const ACCENT_COLOR_KEYS = new Set(['Blush', 'Mouth', 'Expression', 'Glasses', 'Glassess']);

/** Palette selection follows the source renderer's slot dye groups. */
export function avatarEditorColorPalette(colorKey: string, authoredPalette?: readonly string[]): readonly string[] {
  if (SKIN_COLOR_KEYS.has(colorKey)) return AVATAR_EDITOR_COLOR_PALETTES.skin;
  if (HAIR_COLOR_KEYS.has(colorKey)) return AVATAR_EDITOR_COLOR_PALETTES.hair;
  if (EYE_COLOR_KEYS.has(colorKey)) return AVATAR_EDITOR_COLOR_PALETTES.eye;
  if (ACCENT_COLOR_KEYS.has(colorKey)) return AVATAR_EDITOR_COLOR_PALETTES.accent;
  if (authoredPalette && authoredPalette.length > 0) return authoredPalette;
  return AVATAR_EDITOR_COLOR_PALETTES.cloth;
}

const SELECTABLE_TYPES = new Set(['default-look', 'outfit', 'held-item']);
// Keep exactly the case-sensitive rig-authored slot grammar from aa-avatar-contracts.
const SLOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX_COLOR = /^#[0-9A-F]{6}$/;

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function metadataRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeColorSets(value: unknown, errors: string[]): Readonly<Record<string, AvatarEditorColorSet>> {
  if (value === undefined) return {};
  const input = metadataRecord(value);
  if (!input) {
    errors.push('Rig colorSets must be an object.');
    return {};
  }
  const output: Record<string, AvatarEditorColorSet> = {};
  for (const [key, entry] of Object.entries(input)) {
    const set = metadataRecord(entry);
    const separator = key.indexOf('|');
    const slot = separator < 0 ? '' : key.slice(0, separator);
    const style = separator < 0 ? '' : key.slice(separator + 1);
    if (!SLOT_ID.test(slot) || style.length === 0 || style.length > 128 || !set ||
        typeof set.p !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(set.p) ||
        typeof set.s !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(set.s) ||
        !Number.isInteger(set.t) || (set.t as number) < 0 || (set.t as number) > 3) {
      errors.push(`Rig color set ${key} is invalid.`);
      continue;
    }
    output[key] = { p: set.p.toUpperCase(), s: set.s.toUpperCase(), t: set.t as AvatarEditorColorSet['t'] };
  }
  return output;
}

function normalizeDyePalette(value: unknown, errors: string[]): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) {
    errors.push('Rig dyePalette must be an array with at most 64 colors.');
    return [];
  }
  const colors: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(entry)) {
      errors.push('Rig dyePalette contains an invalid color.');
      return [];
    }
    const color = entry.toUpperCase();
    if (!colors.includes(color)) colors.push(color);
  }
  return colors;
}

function samePack(left: PackRef, right: PackRef): boolean {
  return stablePackKey(left) === stablePackKey(right);
}

function packName(ref: PackRef): string {
  const name = ref.packageId.split('/').at(-1) ?? ref.packageId;
  return name.replace(/-[0-9a-f]{8,64}$/i, '');
}

function readableToken(value: string): string {
  return value
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part, index) => index === 0
      ? part.charAt(0).toUpperCase() + part.slice(1)
      : part)
    .join(' ');
}

function styleName(ref: PackRef, slot: string, sourceStyle?: string): string {
  if (sourceStyle) return readableToken(sourceStyle);
  const name = packName(ref);
  const prefix = `${slot}-`;
  if (name.toLowerCase().startsWith(prefix.toLowerCase()) && name.length > prefix.length) {
    return `${slot} · ${readableToken(name.slice(prefix.length))}`;
  }
  return name.toLowerCase() === slot.toLowerCase() ? slot : `${name} · ${slot}`;
}

function slotFor(manifest: PackManifest, assetId: string): string {
  return manifest.compatibility.socket ?? assetId;
}

/**
 * Semantic editor categories. "外貌" bundles every appearance slot into one
 * panel; skin is a single global color, not a per-limb selector. Pose/limb
 * layers inherit geometry and tint from their linked outfit packs, so they are
 * not separate editor entries.
 */
export const AVATAR_EDITOR_SKIN_SLOT = '__skin__';

const SLOT_GROUPS: Readonly<Record<string, string>> = {
  Head: 'appearance', Eyes: 'appearance', Mouth: 'appearance', Blush: 'appearance',
  Expression: 'appearance', FacialHair: 'appearance', Hair: 'appearance', HairBack: 'appearance',
  Glasses: 'accessory', Glassess: 'accessory',
  Top: 'outfit', Jacket: 'outfit', Dress: 'outfit', Sleeve: 'outfit', Skirt: 'outfit',
  Bottom: 'outfit', BottomBack: 'outfit', Bottoms: 'outfit', Pants: 'outfit',
  Tights: 'outfit', Belt: 'outfit',
  Shoes: 'outfit', Slippers: 'outfit',
  Hat: 'accessory', Held: 'accessory', HandProp: 'accessory',
};

/**
 * Linked pose/limb layers, the hair back layer and action-driven expressions are
 * never separate parts. Head is also hidden: the rig ships one canonical face,
 * and the authored face variants differ too little to justify a picker.
 */
const EXCLUDED_SLOTS = new Set(['Arm', 'ForeArm', 'Hands', 'Leg', 'HairBack', 'Expression', 'Head']);

/**
 * Authored accents the editor does not expose a user-facing color choice for.
 * Eye color is also omitted: the iris is too small for the swatch to read.
 */
const COLORLESS_SLOTS = new Set(['Mouth', 'Glasses', 'Glassess', 'Eyes']);

const GROUP_ORDER = ['appearance', 'outfit', 'accessory'];

const GROUP_LABELS: Readonly<Record<string, string>> = {
  appearance: '外貌', outfit: '服装', accessory: '配饰',
};

const APPEARANCE_SLOT_ORDER = [
  'Head', 'Eyes', 'Mouth', 'Hair', 'FacialHair', 'Blush',
];

const APPEARANCE_SLOT_LABELS: Readonly<Record<string, string>> = {
  Head: '脸型', Eyes: '眼睛', Mouth: '嘴巴', Hair: '发型',
  HairBack: '后发', FacialHair: '胡须', Blush: '腮红',
};

export function avatarEditorGroupForSlot(slot: string): string {
  return SLOT_GROUPS[slot] ?? slot;
}

function groupLabel(group: string, slot: string, slots?: Readonly<Record<string, { label?: string }>>): string {
  return GROUP_LABELS[group] ?? slots?.[slot]?.label ?? group;
}

function slotLabel(
  slot: string,
  group: string,
  slots?: Readonly<Record<string, { label?: string }>>,
): string {
  if (group === 'appearance') return APPEARANCE_SLOT_LABELS[slot] ?? slots?.[slot]?.label ?? slot;
  return slots?.[slot]?.label ?? slot;
}

function groupOrder(group: string): number {
  const index = GROUP_ORDER.indexOf(group);
  return index < 0 ? GROUP_ORDER.length : index;
}

function slotOrder(slot: string, group: string, slots?: AvatarEditorCatalog['slots']): number {
  if (group === 'appearance') {
    const index = APPEARANCE_SLOT_ORDER.indexOf(slot);
    if (index >= 0) return index;
  }
  const order = slots?.[slot]?.order;
  return typeof order === 'number' && Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER;
}

const DERIVED_COLOR_SLOTS = new Set(['Sleeve', 'ForeArm', 'Leg']);
const SKIN_FALLBACK_SLOTS = new Set(['Hands', 'Head']);

function colorFieldsFor(
  assetId: string,
  slot: string,
  colorSet: AvatarEditorColorSet | undefined,
): AvatarEditorColorField[] {
  // These slots do not have independent runtime color controls: limbs inherit
  // their parent clothing color, back primary colors inherit the front layer,
  // and Hands/Head are only fallback keys for the single source skin channel.
  if (DERIVED_COLOR_SLOTS.has(slot) || SKIN_FALLBACK_SLOTS.has(slot)) return [];
  if (slot === 'Shoes' && /(?:^|-)barefoot(?:-|$)/i.test(assetId)) return [];
  const primaryKey = slot === 'HairBack' ? 'Hair' : slot === 'BottomBack' ? 'Bottom' : slot;
  const fields: AvatarEditorColorField[] = [];
  // t=0 primary+secondary, t=1 primary, t=3 secondary, t=2/no set legacy primary.
  if (colorSet?.t !== 3) fields.push({ key: primaryKey, channel: 'primary' });
  if (colorSet && (colorSet.t === 0 || colorSet.t === 3)) {
    fields.push({ key: slot, channel: 'secondary' });
  }
  return fields;
}

/** Only source-effective color channels are exposed; asset IDs and mask IDs are not color keys. */
export function avatarEditorColorFields(
  selection: AvatarSelection | undefined,
  styles: readonly AvatarEditorStyleOption[],
): AvatarEditorColorField[] {
  if (!selection) return [];
  const selected = styles
    .filter(style => !COLORLESS_SLOTS.has(style.slot))
    .filter(style => {
      const asset = selection.slots[style.slot];
      return asset !== undefined && stableAssetKey(asset) === style.id;
    })
    .flatMap(style => colorFieldsFor(style.asset.assetId, style.slot, style.colorSet));
  const fields = [{ key: 'Arm', channel: 'primary' as const }, ...selected];
  const seen = new Set<string>();
  return fields
    .filter(field => {
      const id = `${field.key}\0${field.channel}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((left, right) => left.key.localeCompare(right.key) || left.channel.localeCompare(right.channel));
}

export function avatarEditorColorKeys(
  selection: AvatarSelection | undefined,
  styles: readonly AvatarEditorStyleOption[],
): string[] {
  return [...new Set(avatarEditorColorFields(selection, styles)
    .filter(field => field.channel === 'primary')
    .map(field => field.key))].sort();
}

/**
 * Color channels shown for the active part. When the part has no selected
 * style (e.g. beard "无"), its authored dye group still exposes one editable
 * channel so the part palette stays visible. Skin lives beside the preview.
 */
export function avatarEditorColorFieldsForSlot(
  selection: AvatarSelection | undefined,
  styles: readonly AvatarEditorStyleOption[],
  slot: string,
  dye?: string,
): AvatarEditorColorField[] {
  if (!selection) return [];
  if (slot === AVATAR_EDITOR_SKIN_SLOT) return [{ key: 'Arm', channel: 'primary' }];
  if (COLORLESS_SLOTS.has(slot)) return [];
  const fields = avatarEditorColorFields(selection, styles).filter(field => field.key === slot);
  if (fields.length > 0) return fields;
  if (dye && dye !== 'skin') return [{ key: slot, channel: 'primary' }];
  return [];
}

/** Parts without a selected style still accept their own primary channel. */
function hasColorChannel(
  selection: AvatarSelection,
  styles: readonly AvatarEditorStyleOption[],
  field: AvatarEditorColorField,
): boolean {
  if (avatarEditorColorFields(selection, styles)
    .some(candidate => candidate.key === field.key && candidate.channel === field.channel)) {
    return true;
  }
  return field.channel === 'primary' && styles.some(style => style.slot === field.key);
}

interface StyleGroup {
  id: string;
  packs: CatalogPack[];
  missingPackageIds: string[];
  errors: string[];
}

function linkedGroups(packs: CatalogPack[], errors: string[]): StyleGroup[] {
  const byId = new Map(packs.map((pack) => [pack.manifest.package.packageId, pack]));
  const neighbors = new Map<string, string[]>();
  for (const pack of packs) {
    const id = pack.manifest.package.packageId;
    for (const link of pack.manifest.links?.filter((entry) => entry.relation === 'linked-part') ?? []) {
      const linked = neighbors.get(id) ?? [];
      linked.push(link.packageId);
      neighbors.set(id, linked);
      const reverse = neighbors.get(link.packageId) ?? [];
      reverse.push(id);
      neighbors.set(link.packageId, reverse);
    }
  }
  const visited = new Set<string>();
  const groups: StyleGroup[] = [];

  for (const start of packs) {
    const startId = start.manifest.package.packageId;
    if (visited.has(startId)) continue;
    const queue = [start];
    const members: CatalogPack[] = [];
    const missing = new Set<string>();
    visited.add(startId);

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      members.push(current);
      for (const linkedId of neighbors.get(current.manifest.package.packageId) ?? []) {
        const linked = byId.get(linkedId);
        if (!linked) {
          missing.add(linkedId);
          continue;
        }
        if (!visited.has(linkedId)) {
          visited.add(linkedId);
          queue.push(linked);
        }
      }
    }
    members.sort((left, right) => left.manifest.package.packageId.localeCompare(right.manifest.package.packageId));
    const groupErrors: string[] = [];
    const slotOwners = new Map<string, string>();
    for (const member of members) {
      for (const asset of member.manifest.assets) {
        const slot = slotFor(member.manifest, asset.assetId);
        if (!SLOT_ID.test(slot)) groupErrors.push(`Slot ${slot} is not a valid avatar selection slot.`);
        const owner = slotOwners.get(slot);
        if (owner && owner !== member.manifest.package.packageId) {
          groupErrors.push(`Linked outfit assigns multiple assets to slot ${slot} across ${owner} and ${member.manifest.package.packageId}.`);
        }
        slotOwners.set(slot, member.manifest.package.packageId);
      }
    }
    errors.push(...groupErrors);
    groups.push({
      id: members.map((member) => stablePackKey(member.node.ref)).sort().join('+'),
      packs: members,
      missingPackageIds: [...missing].sort(),
      errors: groupErrors,
    });
  }
  return groups;
}

/** Derive UI metadata from verified contracts; no rendering or runtime state lives here. */
export function deriveAvatarEditorModel(input: AvatarEditorCatalog): AvatarEditorModel {
  const errors: string[] = [];
  const colorSets = normalizeColorSets(input.colorSets, errors);
  const dyePalette = normalizeDyePalette(input.dyePalette, errors);
  const packs: CatalogPack[] = [];
  const packageIds = new Set<string>();
  const installed = input.installedPackageIds === undefined ? undefined : new Set(input.installedPackageIds);

  for (const node of input.nodes) {
    const manifestResult = validatePackManifest(node.manifest);
    const refResult = validatePackRef(node.ref);
    if (!manifestResult.ok) {
      errors.push(...manifestResult.errors);
      continue;
    }
    if (!refResult.ok) {
      errors.push(...refResult.errors);
      continue;
    }
    if (stablePackKey(node.ref) !== stablePackKey(node.manifest.package)) {
      errors.push(`Dependency node ref does not match manifest package ${node.ref.packageId}.`);
      continue;
    }
    if (packageIds.has(node.ref.packageId)) {
      errors.push(`Duplicate catalog package ${node.ref.packageId}.`);
      continue;
    }
    packageIds.add(node.ref.packageId);
    packs.push({ node, manifest: node.manifest });
  }

  const selectable = packs.filter((pack) => SELECTABLE_TYPES.has(pack.manifest.type) && pack.manifest.assets.length > 0);
  const groups = linkedGroups(selectable, errors);
  const styles: AvatarEditorStyleOption[] = [];

  for (const group of groups) {
    const installedInGroup = installed === undefined || group.packs.every((pack) => installed.has(pack.node.ref.packageId));
    for (const member of group.packs) {
      const assetsBySlot = new Map<string, typeof member.manifest.assets>();
      for (const asset of member.manifest.assets) {
        const slot = slotFor(member.manifest, asset.assetId);
        const assets = assetsBySlot.get(slot) ?? [];
        assets.push(asset);
        assetsBySlot.set(slot, assets);
      }
      // One option represents the whole directional/mask asset set in a pack.
      // Manifest order preserves the authored primary (F) mesh first.
      for (const [slot, assets] of assetsBySlot) {
        const asset = assets[0]!;
        const packKey = stablePackKey(member.node.ref);
        const document = metadataRecord(input.packMetadata?.[packKey]);
        const sourceStyle = document?.style;
        const validSourceStyle = typeof sourceStyle === 'string' && sourceStyle.length > 0 && sourceStyle.length <= 128;
        // Held items are named standalone props, not dyeable outfit presets.
        const requiresSourceStyle = member.manifest.type === 'outfit' || member.manifest.type === 'default-look';
        if (requiresSourceStyle && input.packMetadata !== undefined && !validSourceStyle) {
          errors.push(`Selected avatar asset has no valid outfit style for ${slot}.`);
        }
        // The source art keeps a one-sided mustache next to its complete `_Full` pack;
        // only the complete look belongs in the picker.
        if (validSourceStyle && PARTIAL_STYLES.has(sourceStyle as string)) continue;
        const displayStyle = validSourceStyle
          ? COMPLETE_STYLE_BASES[sourceStyle as string] ?? sourceStyle
          : undefined;
        const colorSet = validSourceStyle ? colorSets[`${slot}|${sourceStyle}`] : undefined;
        const fields = colorFieldsFor(asset.assetId, slot, colorSet);
        styles.push({
          id: stableAssetKey(asset),
          styleId: packKey,
          groupId: group.id,
          name: styleName(member.node.ref, slot, displayStyle as string | undefined),
          slot,
          category: avatarEditorGroupForSlot(slot),
          asset,
          pack: member.node.ref,
          colorKeys: fields.filter(field => field.channel === 'primary').map(field => field.key),
          colorSet,
          sourceStyle: validSourceStyle ? sourceStyle : undefined,
          linked: group.packs.length > 1,
          installed: installedInGroup && group.missingPackageIds.length === 0 && group.errors.length === 0 &&
            (input.packMetadata === undefined || !requiresSourceStyle || validSourceStyle),
          missingPackageIds: group.missingPackageIds,
          installableRefs: group.packs.map((pack) => pack.node.ref),
        });
      }
    }
  }
  styles.sort((left, right) => left.category.localeCompare(right.category) || left.slot.localeCompare(right.slot) || left.name.localeCompare(right.name));

  const categoryMap = new Map<string, { label: string; slots: Map<string, string> }>();
  for (const style of styles) {
    if (EXCLUDED_SLOTS.has(style.slot)) continue;
    const group = style.category;
    const entry = categoryMap.get(group) ?? {
      label: groupLabel(group, style.slot, input.slots),
      slots: new Map<string, string>(),
    };
    if (!entry.slots.has(style.slot)) entry.slots.set(style.slot, slotLabel(style.slot, group, input.slots));
    categoryMap.set(group, entry);
  }
  const categories = [...categoryMap.entries()]
    .sort(([left], [right]) => groupOrder(left) - groupOrder(right) || left.localeCompare(right))
    .map(([id, entry]) => ({
      id,
      label: entry.label,
      slots: [...entry.slots.entries()]
        .sort(([left], [right]) => slotOrder(left, id, input.slots) - slotOrder(right, id, input.slots) || left.localeCompare(right))
        .map(([slotId, label]) => ({ id: slotId, label })),
    }));

  const actions: AvatarEditorActionOption[] = packs
    .filter((pack) => pack.manifest.type === 'action-family')
    .map((pack) => ({
      id: stablePackKey(pack.node.ref),
      name: readableToken(packName(pack.node.ref)),
      pack: pack.node.ref,
      installed: installed === undefined || installed.has(pack.node.ref.packageId),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));

  return { categories, styles, actions, dyePalette, errors: unique(errors) };
}

/** Save gate shared by the UI and consumers. Legacy/invalid records never become editable selections. */
export function getAvatarSaveReadiness(value: unknown, model: SaveModel): AvatarSaveReadiness {
  const contract = validateAvatarSelection(value);
  if (!contract.ok) return { ready: false, errors: contract.errors };
  const selection = contract.value;
  const errors: string[] = [];
  if (selection.graphRevision !== model.catalogRevision) errors.push('Selection graph revision does not match the catalog snapshot.');
  if (!model.root || !samePack(selection.root, model.root)) errors.push('Selection root does not match the catalog root.');
  const assets = new Map(model.styles.map((style) => [style.id, style]));
  const selectedGroups = new Set<string>();
  const maskOwners = new Map<string, string>();

  for (const [slot, asset] of Object.entries(selection.slots)) {
    const style = assets.get(stableAssetKey(asset));
    if (!style || style.slot !== slot) {
      errors.push(`Slot ${slot} references an asset absent from this catalog or assigned to another slot.`);
      continue;
    }
    if (!style.installed) errors.push(`Slot ${slot} requires packages that are not installed.`);
    selectedGroups.add(style.groupId);
    const mask = model.masks.get(style.styleId);
    if (mask) {
      const owner = maskOwners.get(mask);
      if (owner && owner !== style.groupId) errors.push(`Mutual exclusion: mask ${mask} is shared by ${owner} and ${style.groupId}.`);
      maskOwners.set(mask, style.groupId);
    }
  }

  for (const groupId of selectedGroups) {
    const groupStyles = model.groups.get(groupId) ?? [];
    for (const style of groupStyles) {
      const selected = selection.slots[style.slot];
      if (!selected || stableAssetKey(selected) !== style.id) errors.push(`Linked outfit ${groupId} requires slot ${style.slot}.`);
    }
  }

  if (selection.action) {
    const action = model.actions.find((candidate) => selection.action !== undefined && candidate.id === stablePackKey(selection.action));
    if (!action) errors.push('Action family is absent from this catalog.');
    else if (!action.installed) errors.push('Action family requires installation.');
  }
  return { ready: errors.length === 0, errors: unique(errors) };
}

function requireReady(value: unknown, model: SaveModel): { selection?: AvatarSelection; errors: readonly string[] } {
  const readiness = getAvatarSaveReadiness(value, model);
  const contract = validateAvatarSelection(value);
  return readiness.ready && contract.ok ? { selection: contract.value, errors: [] } : { errors: readiness.errors };
}

export function selectAvatarStyle(
  value: unknown,
  model: SaveModel,
  styleId: string,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  const selected = model.styles.find((style) => style.id === styleId);
  if (!selected) return { errors: [`Unknown style ${styleId}.`] };
  if (!selected.installed) return { errors: [`Style ${selected.name} requires installation.`] };
  const slots = { ...current.selection.slots };
  for (const style of model.groups.get(selected.groupId) ?? []) delete slots[style.slot];
  for (const style of model.groups.get(selected.groupId) ?? []) slots[style.slot] = style.asset;
  const next = { ...current.selection, slots };
  const readiness = getAvatarSaveReadiness(next, model);
  return readiness.ready ? { selection: next, errors: [] } : { errors: readiness.errors };
}

export function removeAvatarStyle(
  value: unknown,
  model: SaveModel,
  groupId: string,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  const slots = { ...current.selection.slots };
  for (const style of model.groups.get(groupId) ?? []) delete slots[style.slot];
  const next = { ...current.selection, slots };
  const readiness = getAvatarSaveReadiness(next, model);
  return readiness.ready ? { selection: next, errors: [] } : { errors: readiness.errors };
}

export function selectAvatarAction(
  value: unknown,
  model: SaveModel,
  actionId: string | undefined,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  const action = actionId === undefined ? undefined : model.actions.find((candidate) => candidate.id === actionId);
  if (actionId !== undefined && (!action || !action.installed)) return { errors: ['Action family is unavailable or requires installation.'] };
  const next: AvatarSelection = { ...current.selection, action: action?.pack };
  if (next.action === undefined) delete next.action;
  const readiness = getAvatarSaveReadiness(next, model);
  return readiness.ready ? { selection: next, errors: [] } : { errors: readiness.errors };
}

export function setAvatarColor(
  value: unknown,
  model: SaveModel,
  key: string,
  color: string,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  if (!HEX_COLOR.test(color)) return { errors: ['Color must be an uppercase six-digit hex value.'] };
  return applyAvatarColor(current.selection, model, key, color, 'primary');
}

export function setAvatarColorChannel(
  value: unknown,
  model: SaveModel,
  field: AvatarEditorColorField,
  color: string,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  if (!hasColorChannel(current.selection, model.styles, field)) {
    return { errors: [`Color channel ${field.key}.${field.channel} is not available for this selection.`] };
  }
  if (!HEX_COLOR.test(color)) return { errors: ['Color must be an uppercase six-digit hex value.'] };
  return applyAvatarColor(current.selection, model, field.key, color, field.channel);
}

/** Clearing an override restores the source texture's authored color. */
export function resetAvatarColor(
  value: unknown,
  model: SaveModel,
  key: string,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  return applyAvatarColor(current.selection, model, key, undefined, 'primary');
}

export function resetAvatarColorChannel(
  value: unknown,
  model: SaveModel,
  field: AvatarEditorColorField,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  if (!hasColorChannel(current.selection, model.styles, field)) {
    return { errors: [`Color channel ${field.key}.${field.channel} is not available for this selection.`] };
  }
  return applyAvatarColor(current.selection, model, field.key, undefined, field.channel);
}

function applyAvatarColor(
  selection: AvatarSelection,
  model: SaveModel,
  key: string,
  color: string | undefined,
  channel: AvatarEditorColorField['channel'],
): AvatarEditorChange {
  const target = channel === 'primary' ? selection.colors : selection.secondaryColors;
  const colors = { ...target };
  if (color === undefined) delete colors[key];
  else colors[key] = color;
  const next: AvatarSelection = { ...selection };
  if (channel === 'primary') next.colors = colors;
  else if (Object.keys(colors).length > 0) next.secondaryColors = colors;
  else delete next.secondaryColors;
  const readiness = getAvatarSaveReadiness(next, model);
  return readiness.ready ? { selection: next, errors: [] } : { errors: readiness.errors };
}

/**
 * One skin color drives several runtime paint channels: the shader's global
 * skin channel (Arm) plus the per-slot primary channels of face and hands.
 */
export const AVATAR_EDITOR_SKIN_COLOR_KEYS = ['Arm', 'Head', 'Hands'] as const;

/** The effective skin override, whichever key the record carries. */
export function avatarEditorSkinColor(selection: AvatarSelection | undefined): string | undefined {
  return selection?.colors?.Arm ?? selection?.colors?.Head ?? selection?.colors?.Hands;
}

export function setAvatarSkinColor(
  value: unknown,
  model: SaveModel,
  color: string,
): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  if (!HEX_COLOR.test(color)) return { errors: ['Color must be an uppercase six-digit hex value.'] };
  return applySkinColor(current.selection, model, color);
}

export function resetAvatarSkinColor(value: unknown, model: SaveModel): AvatarEditorChange {
  const current = requireReady(value, model);
  if (!current.selection) return current;
  return applySkinColor(current.selection, model, undefined);
}

function applySkinColor(
  selection: AvatarSelection,
  model: SaveModel,
  color: string | undefined,
): AvatarEditorChange {
  const colors = { ...selection.colors };
  for (const key of AVATAR_EDITOR_SKIN_COLOR_KEYS) {
    if (color === undefined) delete colors[key];
    else colors[key] = color;
  }
  const next: AvatarSelection = { ...selection, colors };
  const readiness = getAvatarSaveReadiness(next, model);
  return readiness.ready ? { selection: next, errors: [] } : { errors: readiness.errors };
}

/** Complete packs and the one-sided source style they replace in the picker. */
const COMPLETE_STYLE_BASES: Readonly<Record<string, string>> = {
  'FuManchu_Full': 'FuManchu',
  'Beard_Circle_Full': 'Beard_Circle',
};
const PARTIAL_STYLES = new Set(Object.values(COMPLETE_STYLE_BASES));

/** The complete public direction set; authored side views never leak into it. */
export function stepAvatarDirection(direction: ClipDirection, delta: number): ClipDirection {
  const index = AVATAR_EDITOR_DIRECTIONS.indexOf(direction);
  const offset = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const next = (index + offset) % AVATAR_EDITOR_DIRECTIONS.length;
  return AVATAR_EDITOR_DIRECTIONS[(next + AVATAR_EDITOR_DIRECTIONS.length) % AVATAR_EDITOR_DIRECTIONS.length];
}

export function directionForPreviewKey(direction: ClipDirection, key: string): ClipDirection | undefined {
  if (key === 'ArrowRight' || key === 'ArrowDown') return stepAvatarDirection(direction, 1);
  if (key === 'ArrowLeft' || key === 'ArrowUp') return stepAvatarDirection(direction, -1);
  if (key === 'Home') return AVATAR_EDITOR_DIRECTIONS[0];
  if (key === 'End') return AVATAR_EDITOR_DIRECTIONS[AVATAR_EDITOR_DIRECTIONS.length - 1];
  return undefined;
}

/** Internal enriched model avoids rebuilding manifest maps for every selection change. */
export interface SaveModel extends AvatarEditorModel {
  catalogRevision: string;
  masks: ReadonlyMap<string, string>;
  groups: ReadonlyMap<string, readonly AvatarEditorStyleOption[]>;
  root?: PackRef;
}

export function createSaveModel(input: AvatarEditorCatalog): SaveModel {
  const model = deriveAvatarEditorModel(input);
  const masks = new Map<string, string>();
  const groups = new Map<string, AvatarEditorStyleOption[]>();
  for (const style of model.styles) {
    const members = groups.get(style.groupId) ?? [];
    members.push(style);
    groups.set(style.groupId, members);
  }
  let root: PackRef | undefined;
  const roots: PackRef[] = [];
  for (const node of input.nodes) {
    const ref = validatePackRef(node.ref);
    const manifest = validatePackManifest(node.manifest);
    if (!ref.ok || !manifest.ok) continue;
    if (stablePackKey(node.ref) !== stablePackKey(manifest.value.package)) continue;
    if (node.depth === 0) roots.push(node.ref);
    if (SELECTABLE_TYPES.has(manifest.value.type) && manifest.value.compatibility.mask) {
      masks.set(stablePackKey(node.ref), manifest.value.compatibility.mask);
    }
  }
  if (roots.length === 1) root = roots[0];
  else model.errors = unique([...model.errors, 'Catalog must contain exactly one validated root node.']);
  return { ...model, catalogRevision: input.graphRevision, masks, groups, root };
}

import { stableAssetKey, type AvatarSelection } from 'aa-avatar-contracts';
import type { AvatarEditorCatalog, AvatarEditorStyleOption } from 'aa-avatar-editor';
import {
  avatarEditorColorFields,
  createSaveModel,
  removeAvatarStyle,
  selectAvatarStyle,
  setAvatarColorChannel,
  setAvatarSkinColor,
  type SaveModel,
} from 'aa-avatar-editor';

/** NPC 只使用作者预设组合；不提供取色器，也不生成随机 HSL。 */
export const NPC_LOOK_PRESETS = [
  { id: 'npc-01', colors: { Arm: '#EEC3A3', Hair: '#2B2B33', Top: '#4F8FD6', Bottom: '#2C3E50' } },
  { id: 'npc-02', colors: { Arm: '#DCAA83', Hair: '#8A5230', Top: '#F3C94E', Bottom: '#4A4F5C' } },
  { id: 'npc-03', colors: { Arm: '#C68D63', Hair: '#2B2B33', Top: '#6FBF73', Bottom: '#3D3D3D' } },
  { id: 'npc-04', colors: { Arm: '#A86D47', Hair: '#5A3A2A', Top: '#E8534F', Bottom: '#1E3A5F' } },
  { id: 'npc-05', colors: { Arm: '#82503A', Hair: '#2B2B33', Top: '#3FA9A0', Bottom: '#4A4F5C' } },
  { id: 'npc-06', colors: { Arm: '#5D3729', Hair: '#2B2B33', Top: '#F28B3C', Bottom: '#2C3E50' } },
  { id: 'npc-07', colors: { Arm: '#F6D9C0', Hair: '#C58B45', Top: '#B76AC4', Bottom: '#4A4F5C' } },
  { id: 'npc-08', colors: { Arm: '#EEC3A3', Hair: '#7B4D8F', Top: '#E86FA9', Bottom: '#3D3D3D' } },
  { id: 'npc-09', colors: { Arm: '#DCAA83', Hair: '#3F7FA6', Top: '#6C63C5', Bottom: '#2C3E50' } },
  { id: 'npc-10', colors: { Arm: '#C68D63', Hair: '#E5E5EA', Top: '#F4F4F6', Bottom: '#4A4F5C' } },
  { id: 'npc-11', colors: { Arm: '#A86D47', Hair: '#2B2B33', Top: '#6FAE7D', Bottom: '#3D3D3D' } },
  { id: 'npc-12', colors: { Arm: '#82503A', Hair: '#5A3A2A', Top: '#4F8FD6', Bottom: '#1E3A5F' } },
] as const;

/** 皮肤色只从固定肤色表取，避免从作者调色板抽到绿色/紫色皮肤。 */
const SKIN_TONES: readonly string[] = NPC_LOOK_PRESETS.map((preset) => preset.colors.Arm);

/** 调色板缺失时的兜底（仍为作者预设色）。 */
const FALLBACK_COLORS: readonly string[] = ['#4F8FD6', '#6FBF73', '#F3C94E', '#E8534F', '#4A4F5C', '#2C3E50'];

export function npcPresetId(memberId: number): string {
  const index = Math.abs(Math.trunc(memberId) - 1001) % NPC_LOOK_PRESETS.length;
  return NPC_LOOK_PRESETS[index].id;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(items: readonly T[], random: () => number): T | undefined {
  if (items.length === 0) return undefined;
  return items[Math.floor(random() * items.length) % items.length];
}

/** 确定性随机：同一 memberId 每次进入桌面外观一致。 */
function pickDifferent(palette: readonly string[], avoid: string | undefined, random: () => number): string | undefined {
  if (palette.length === 0) return undefined;
  for (let i = 0; i < 6; i += 1) {
    const color = pick(palette, random);
    if (color && color !== avoid) return color;
  }
  return pick(palette, random);
}

let cachedModel: { revision: string; model: SaveModel } | null = null;

function saveModelFor(catalog: AvatarEditorCatalog): SaveModel {
  if (cachedModel?.revision === catalog.graphRevision) return cachedModel.model;
  const model = createSaveModel(catalog);
  cachedModel = { revision: catalog.graphRevision, model };
  return model;
}

export interface NpcLookOptions {
  memberId: number;
  /** 服务端下发/本地生成的预设 id（npc-01…），用于旧兜底 */
  presetId?: string;
}

/** 胡子出现概率（确定性随机，同一 memberId 结果固定）。 */
const FACIAL_HAIR_CHANCE = 0.2;

function styleOfSlot(
  selection: AvatarSelection,
  model: SaveModel,
  slot: string,
): AvatarEditorStyleOption | undefined {
  const asset = selection.slots[slot];
  if (!asset) return undefined;
  return model.styles.find((style) =>
    style.slot === slot && stableAssetKey(style.asset) === stableAssetKey(asset),
  );
}

/**
 * 虚拟 NPC 形象：在作者预设范围内确定性随机。
 * - 发型从已安装 Hair 样式里按 memberId 选一个；
 * - 肤色写全局皮肤通道（Arm + Head + Hands），脸/手不再沿用底模固定肤色；
 * - 20% 概率长胡子，胡子颜色取头发第一色或第二色；
 * - 主色与**第二色**都从作者 dyePalette 取，同一部位两色尽量不同；
 * - 失败时回退旧预设。
 */
export function buildNpcSelection(
  catalog: AvatarEditorCatalog,
  base: AvatarSelection,
  options: NpcLookOptions,
): AvatarSelection {
  try {
    const model = saveModelFor(catalog);
    const random = mulberry32(options.memberId);
    let selection = base;

    const hairStyles = model.styles.filter((style) =>
      style.slot === 'Hair' && style.installed &&
      !/(^|[-_\s])bald([-_\s]|$)|none|无/i.test(`${style.styleId} ${style.name}`),
    );
    const hair = pick(hairStyles, random);
    if (hair) {
      const change = selectAvatarStyle(selection, model, hair.id);
      if (change.selection) selection = change.selection;
    }

    // 肤色：与编辑器共用全局皮肤通道，Arm/Head/Hands 三个 key 一起写。
    // 只写 Arm 时脸部与手部仍用底模作者色，看起来就是「肤色没随机」。
    const skinTone = pick(SKIN_TONES, random);
    if (skinTone) {
      const change = setAvatarSkinColor(selection, model, skinTone);
      if (change.selection) selection = change.selection;
    }

    // 底模可能带着用户自己的胡子；NPC 先清掉，再按概率重新决定
    const inheritedFacialHair = styleOfSlot(selection, model, 'FacialHair');
    if (inheritedFacialHair) {
      const change = removeAvatarStyle(selection, model, inheritedFacialHair.groupId);
      if (change.selection) selection = change.selection;
    }
    if (random() < FACIAL_HAIR_CHANCE) {
      const facialHairStyles = model.styles.filter((style) =>
        style.slot === 'FacialHair' && style.installed &&
        !/(^|[-_\s])(none|bald)([-_\s]|$)/i.test(`${style.styleId} ${style.name}`),
      );
      const facialHair = pick(facialHairStyles, random);
      if (facialHair) {
        const change = selectAvatarStyle(selection, model, facialHair.id);
        if (change.selection) selection = change.selection;
      }
    }

    const palette = model.dyePalette.length > 0 ? model.dyePalette : FALLBACK_COLORS;
    // 肤色与胡子颜色单独处理：肤色走全局通道，胡子要跟随头发颜色
    const fields = avatarEditorColorFields(selection, model.styles)
      .filter((field) => field.key !== 'Arm' && field.key !== 'FacialHair');
    const primaryByKey = new Map<string, string>();

    for (const field of fields) {
      const color = field.channel === 'secondary'
        ? pickDifferent(palette, primaryByKey.get(field.key), random)
        : pick(palette, random);
      if (!color) continue;
      if (!primaryByKey.has(field.key)) primaryByKey.set(field.key, color);
      const change = setAvatarColorChannel(selection, model, field, color);
      if (change.selection) selection = change.selection;
    }

    // 胡子颜色 = 头发第一色或第二色（没有第二色就用第一色）
    if (selection.slots.FacialHair) {
      const hairColors = [selection.colors.Hair, selection.secondaryColors?.Hair]
        .filter((color): color is string => Boolean(color));
      const facialHairColor = pick(hairColors, random);
      if (facialHairColor) {
        for (const field of avatarEditorColorFields(selection, model.styles)
          .filter((candidate) => candidate.key === 'FacialHair')) {
          const change = setAvatarColorChannel(selection, model, field, facialHairColor);
          if (change.selection) selection = change.selection;
        }
      }
    }
    return selection;
  } catch (error) {
    console.warn('[npcLooks] Failed to randomize NPC look, falling back to fixed preset:', error);
    return applyNpcLookPreset(base, options.presetId ?? npcPresetId(options.memberId));
  }
}

/** 旧兜底：在已验证的 bundled selection 上只替换固定预设颜色，pack/graph 身份不变。 */
export function applyNpcLookPreset(selection: AvatarSelection, presetId: string): AvatarSelection {
  const preset = NPC_LOOK_PRESETS.find((candidate) => candidate.id === presetId);
  if (!preset) throw new Error(`Unknown NPC avatar preset: ${presetId}`);
  return { ...selection, colors: { ...selection.colors, ...preset.colors } };
}

import { Texture } from 'pixi.js';
import type { AssetRef, AvatarPalette, LookInput, RuntimeColorSet, RuntimeDataset } from './types';

const WHITE = '#ffffff';
const SKIN = '#ebd0bd';
const DEFAULT_TINT: Readonly<Record<string, string>> = {
  HairBack: WHITE, Hair: WHITE, Head: SKIN, Eyes: WHITE,
  Mouth: WHITE, Blush: WHITE, Expression: WHITE, Glasses: WHITE,
  Glassess: WHITE, FacialHair: '#c9ccd4', Top: WHITE, Jacket: WHITE,
  Dress: WHITE, Bottom: WHITE, Pants: '#e6e4de', Tights: '#e6e4de',
  Bottoms: '#e6e4de', BottomBack: WHITE, Skirt: '#e6e4de', Belt: '#e6e4de',
  Sleeve: WHITE, Arm: SKIN, ForeArm: SKIN, Leg: SKIN,
  Hands: SKIN, Shoes: SKIN, Slippers: WHITE, Hat: WHITE,
  HandProp: WHITE, Butt: SKIN,
};
const LIMBS = new Set(['Sleeve', 'ForeArm', 'Arm', 'Leg']);
const PALETTE_KEYS = ['primary', 'secondary', 'tertiary', 'quaternary', 'quinary', 'skin', 'base'] as const;

export function parseAvatarColor(value: string | undefined): [number, number, number] {
  if (!value) return [255, 255, 255];
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (!match) return [255, 255, 255];
  const hex = match[1].length === 3
    ? match[1].split('').map(character => character + character).join('')
    : match[1];
  return [0, 2, 4].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16)) as [number, number, number];
}

export function avatarColorNumber(value: string | undefined): number {
  const [red, green, blue] = parseAvatarColor(value);
  return (red << 16) | (green << 8) | blue;
}

function mixWhite(value: string): string {
  const color = parseAvatarColor(value);
  return `#${color.map(channel => Math.round(channel + (255 - channel) * 0.4).toString(16).padStart(2, '0')).join('')}`;
}

function colorSet(dataset: RuntimeDataset, slot: string | null, style: string): RuntimeColorSet | undefined {
  return slot ? dataset.colorSets?.[`${slot}|${style}`] : undefined;
}

/** Source-compatible effective primary color, including linked back layers and limbs. */
export function avatarPrimaryColor(dataset: RuntimeDataset, look: LookInput, slot: string | null, style: string): string {
  if (slot === 'HairBack') return avatarPrimaryColor(dataset, look, 'Hair', look.slots.Hair ?? style);
  if (slot === 'BottomBack') return avatarPrimaryColor(dataset, look, 'Bottom', look.slots.Bottom ?? style);
  if (slot === 'Sleeve') return limbColorForSlot(dataset, look, 'Sleeve');
  const override = slot ? look.colors?.[slot] : undefined;
  if (override) return override;
  return colorSet(dataset, slot, style)?.p ?? (slot ? DEFAULT_TINT[slot] : undefined) ?? WHITE;
}

function limbColorForSlot(dataset: RuntimeDataset, look: LookInput, slot: string): string {
  const parent = slot === 'Leg' ? 'Bottom' : (look.slots.Dress ? 'Dress' : 'Top');
  const override = look.colors?.[parent];
  if (override) return override;
  const style = look.slots[parent] ?? '';
  const linked = style ? dataset.topArms?.[style]?.limbColor : undefined;
  if (linked) return linked;
  return avatarPrimaryColor(dataset, look, parent, style);
}

/** Seven CMT channels used by the source SpriteColorMask implementation. */
export function avatarPalette(dataset: RuntimeDataset, look: LookInput, slot: string | null, style: string): AvatarPalette {
  const skin = look.colors?.Arm || look.colors?.Hands || look.colors?.Head || SKIN;
  if (slot && LIMBS.has(slot)) {
    const primary = limbColorForSlot(dataset, look, slot);
    return { primary, secondary: primary, tertiary: primary, quaternary: primary, quinary: primary, skin, base: primary };
  }
  const set = colorSet(dataset, slot, style);
  const primary = avatarPrimaryColor(dataset, look, slot, style);
  if (set) {
    const secondary = (slot ? look.secondaryColors?.[slot] : undefined) || set.s || primary;
    return { primary, secondary, tertiary: WHITE, quaternary: WHITE, quinary: mixWhite(primary), skin, base: WHITE };
  }
  return { primary, secondary: primary, tertiary: primary, quaternary: primary, quinary: primary, skin, base: primary };
}

export function avatarPaletteKey(palette: AvatarPalette): string {
  return PALETTE_KEYS.map(key => palette[key]).join(',');
}

export function dyedTextureKey(asset: AssetRef, mask: AssetRef | undefined, slot: string | null, style: string, palette: AvatarPalette): string {
  return `dyed:${asset.pixelDigest}:${mask?.pixelDigest ?? ''}:${slot ?? ''}:${style}:${avatarPaletteKey(palette)}`;
}

function canvasPixels(texture: Texture): ImageData | undefined {
  const resource = texture.source.resource;
  if (!resource || typeof resource === 'string' || Array.isArray(resource)) return undefined;
  try {
    // The browser decoder already owns a Canvas2D resource. Reading it directly
    // matches the source prototype's single draw/getImageData round trip. A
    // second drawImage would premultiply and unpremultiply partially transparent
    // pixels twice, changing their straight-alpha RGB by one channel value.
    if (typeof resource === 'object' && 'getContext' in resource && typeof resource.getContext === 'function') {
      const context = resource.getContext('2d');
      if (!context || !('getImageData' in context)) return undefined;
      return context.getImageData(0, 0, texture.width, texture.height);
    }
    if (typeof document === 'undefined') return undefined;
    const canvas = document.createElement('canvas');
    canvas.width = texture.width;
    canvas.height = texture.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return undefined;
    context.drawImage(resource as CanvasImageSource, 0, 0);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    return undefined;
  }
}

function tintPixels(data: ImageData, color: [number, number, number]): void {
  for (let index = 0; index < data.data.length; index += 4) {
    if (!data.data[index + 3]) continue;
    const red = data.data[index], green = data.data[index + 1], blue = data.data[index + 2];
    if (Math.max(red, green, blue) - Math.min(red, green, blue) > 42) continue;
    data.data[index] = (color[0] * red / 255) | 0;
    data.data[index + 1] = (color[1] * green / 255) | 0;
    data.data[index + 2] = (color[2] * blue / 255) | 0;
  }
}

function maskPixels(data: ImageData, mask: ImageData, palette: AvatarPalette): void {
  const colors = Object.fromEntries(PALETTE_KEYS.map(key => [key, parseAvatarColor(palette[key])])) as Record<typeof PALETTE_KEYS[number], [number, number, number]>;
  for (let index = 0; index < data.data.length; index += 4) {
    if (!data.data[index + 3]) continue;
    const red = data.data[index], green = data.data[index + 1], blue = data.data[index + 2];
    if (Math.max(red, green, blue) - Math.min(red, green, blue) > 42) continue;
    const mr = mask.data[index], mg = mask.data[index + 1], mb = mask.data[index + 2];
    let channel: typeof PALETTE_KEYS[number] = 'base';
    if (mr >= 170 && mg >= 170 && mb >= 170) channel = 'base';
    else if (mr >= 170 && mg >= 170 && mb < 100) channel = 'skin';
    else if (mr >= 170 && mg < 100 && mb < 100) channel = 'primary';
    else if (mg >= 170 && mr < 100 && mb < 100) channel = 'secondary';
    else if (mr >= 170 && mb >= 170 && mg < 100) channel = 'quinary';
    else if (mg >= 170 && mb >= 170 && mr < 100) channel = 'quaternary';
    else if (mb >= 170 && mr < 100 && mg < 100) channel = 'tertiary';
    const color = colors[channel];
    data.data[index] = (color[0] * red / 255) | 0;
    data.data[index + 1] = (color[1] * green / 255) | 0;
    data.data[index + 2] = (color[2] * blue / 255) | 0;
  }
}

export function dyeAvatarPixels(data: ImageData, mask: ImageData | undefined, palette: AvatarPalette): void {
  if (mask) {
    if (mask.width !== data.width || mask.height !== data.height) throw new Error('Avatar color mask dimensions do not match the texture');
    maskPixels(data, mask, palette);
  } else {
    tintPixels(data, parseAvatarColor(palette.primary));
  }
}

/**
 * CPU pixel dye matching the frozen prototype. Returns undefined when a host
 * cannot expose straight-alpha pixels; the renderer then uses raw texture tint.
 */
export function createAvatarDyedTexture(raw: Texture, mask: Texture | undefined, palette: AvatarPalette): Texture | undefined {
  const pixels = canvasPixels(raw);
  if (!pixels) return undefined;
  if (mask) {
    const maskData = canvasPixels(mask);
    if (!maskData || maskData.width !== pixels.width || maskData.height !== pixels.height) return undefined;
    dyeAvatarPixels(pixels, maskData, palette);
  } else {
    dyeAvatarPixels(pixels, undefined, palette);
  }
  const canvas = document.createElement('canvas');
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  context.putImageData(pixels, 0, 0);
  const texture = Texture.from(canvas);
  texture.source.scaleMode = 'nearest';
  texture.source.addressMode = 'clamp-to-edge';
  return texture;
}

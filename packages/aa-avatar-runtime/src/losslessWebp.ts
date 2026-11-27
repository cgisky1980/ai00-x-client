/**
 * Static VP8L encoding for profile snapshots. Canvas's WebP quality=1 is still
 * lossy, so it must never be used as a lossless snapshot boundary.
 */
export interface LosslessWebpInput {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export function assertStaticLosslessWebp(bytes: Uint8Array): void {
  if (bytes.length < 20 || bytes[0] !== 0x52 || bytes[1] !== 0x49 ||
      bytes[2] !== 0x46 || bytes[3] !== 0x46 || bytes[8] !== 0x57 ||
      bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) {
    throw new Error('Lossless WebP snapshot has an invalid container');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) + 8 !== bytes.length) {
    throw new Error('Lossless WebP snapshot has an invalid container size');
  }
  let offset = 12;
  let images = 0;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw new Error('Lossless WebP snapshot is truncated');
    const kind = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    const end = offset + 8 + size;
    if (end > bytes.length) throw new Error('Lossless WebP snapshot has an invalid chunk size');
    if (kind === 'VP8L') images += 1;
    if (kind === 'VP8 ' || kind === 'ANIM' || kind === 'ANMF') {
      throw new Error('Avatar snapshot must be a static lossless WebP image');
    }
    offset = end + (size & 1);
  }
  if (offset !== bytes.length || images !== 1) {
    throw new Error('Avatar snapshot must contain exactly one VP8L image');
  }
}

export async function encodeLosslessWebp(
  input: LosslessWebpInput,
  quality = 0.75,
): Promise<Blob> {
  if (!Number.isSafeInteger(input.width) || !Number.isSafeInteger(input.height) ||
      input.width < 1 || input.height < 1 || input.width > 8192 || input.height > 8192 ||
      input.width * input.height > 4_000_000) {
    throw new Error('Invalid lossless WebP snapshot dimensions');
  }
  if (input.data.length !== input.width * input.height * 4) {
    throw new Error('Lossless WebP snapshot RGBA length does not match its dimensions');
  }
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new Error('Lossless WebP quality must be between zero and one');
  }
  // Dynamic import keeps the WASM encoder out of member-list/static snapshot paths.
  const { default: encode } = await import('@jsquash/webp/encode.js');
  // Detach from the Canvas buffer before the asynchronous WASM call. `exact` is
  // required to retain authored RGB values beneath fully transparent pixels.
  const imageData = {
    data: Uint8ClampedArray.from(input.data),
    width: input.width,
    height: input.height,
  } as ImageData;
  const encoded = await encode(imageData, {
    lossless: 1,
    exact: 1,
    quality: Math.round(quality * 100),
    method: 4,
  });
  const bytes = new Uint8Array(encoded);
  assertStaticLosslessWebp(bytes);
  return new Blob([bytes], { type: 'image/webp' });
}

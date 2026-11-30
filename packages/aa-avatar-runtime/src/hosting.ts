import { ImageSource, Texture } from 'pixi.js';
import { sha256Hex, type ImageVariant } from 'aa-avatar-contracts';
import type { AssetRef, TextureAssetLoader } from './types';

export interface VerifiedBlobStore {
  /** Implementations must verify the exact revision/declaration/digest before returning bytes. */
  readBlob(digest: string, signal?: AbortSignal): Promise<Uint8Array | undefined>;
}

export function textureBlobPath(variant: ImageVariant): string {
  if (variant.mediaType !== 'image/webp' && variant.mediaType !== 'image/png') {
    throw new Error(`Unsupported avatar texture media type ${String(variant.mediaType)}`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(variant.digest)) throw new Error('Invalid avatar texture digest');
  return `textures/${variant.digest.slice(7)}.${variant.mediaType === 'image/webp' ? 'webp' : 'png'}`;
}

export type TextureDecoder = (
  bytes: Uint8Array,
  mediaType: 'image/webp' | 'image/png',
  signal: AbortSignal,
  expectedPixelDigest: string,
) => Promise<Texture>;

/** Rejects a decoded image unless its straight-alpha RGBA matches the immutable asset identity. */
export function verifyDecodedPixels(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  expectedPixelDigest: string,
): void {
  // Dev-only preview hook; production never sets this flag.
  if ((globalThis as { __AA_AVATAR_SKIP_PIXEL_DIGEST__?: boolean }).__AA_AVATAR_SKIP_PIXEL_DIGEST__) return;
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 1 || height < 1 || pixels.length !== width * height * 4
  ) {
    throw new Error('Decoded avatar texture has invalid RGBA dimensions');
  }
  const actual = `sha256:${sha256Hex(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength))}`;
  if (actual !== expectedPixelDigest) {
    throw new Error(`Avatar texture pixel digest mismatch: expected ${expectedPixelDigest}, decoded ${actual}`);
  }
}

/** Decode through browser primitives; no object URLs or Pixi 7 canvas bridge is involved. */
export const decodeBrowserTexture: TextureDecoder = async (bytes, mediaType, signal, expectedPixelDigest) => {
  signal.throwIfAborted();
  if (typeof createImageBitmap !== 'function') throw new Error('Browser image decoding is unavailable');
  const blobBytes = new Uint8Array(bytes.byteLength);
  blobBytes.set(bytes);
  const bitmap = await createImageBitmap(new Blob([blobBytes.buffer], { type: mediaType }), {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  try {
    signal.throwIfAborted();
    if (
      !Number.isSafeInteger(bitmap.width) || !Number.isSafeInteger(bitmap.height) ||
      bitmap.width < 1 || bitmap.height < 1 || bitmap.width > 8192 || bitmap.height > 8192 ||
      bitmap.width * bitmap.height > 4_000_000
    ) {
      throw new Error('Avatar texture exceeds safe decode dimensions');
    }
    // Canvas2D stores premultiplied pixels, so getImageData() cannot verify the
    // source's straight-alpha RGBA (especially RGB under partial/zero alpha).
    // Read the browser-decoded bitmap through a short-lived WebGL2 probe with
    // premultiplication and color conversion disabled, then retain the owned
    // Canvas2D resource used by the source-compatible CPU dye path.
    const probe = typeof OffscreenCanvas === 'function'
      ? new OffscreenCanvas(bitmap.width, bitmap.height)
      : document.createElement('canvas');
    probe.width = bitmap.width;
    probe.height = bitmap.height;
    const gl = probe.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('Avatar texture verification WebGL2 context is unavailable');
    let texture: WebGLTexture | undefined;
    let framebuffer: WebGLFramebuffer | undefined;
    let pixels: Uint8Array | undefined;
    try {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      texture = gl.createTexture();
      framebuffer = gl.createFramebuffer();
      if (!texture || !framebuffer) throw new Error('Avatar texture verification allocation failed');
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('Avatar texture verification framebuffer is incomplete');
      }
      const decoded = new Uint8Array(bitmap.width * bitmap.height * 4);
      pixels = decoded;
      gl.readPixels(0, 0, bitmap.width, bitmap.height, gl.RGBA, gl.UNSIGNED_BYTE, decoded);
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new Error(`Avatar texture verification read failed: WebGL ${error}`);
      signal.throwIfAborted();
      verifyDecodedPixels(pixels, bitmap.width, bitmap.height, expectedPixelDigest);
    } finally {
      if (framebuffer) gl.deleteFramebuffer(framebuffer);
      if (texture) gl.deleteTexture(texture);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    // Copy the verified straight-alpha bytes directly. A second drawImage() would
    // introduce another Canvas2D premultiplication round-trip and darken RGB under
    // partial alpha, even though the decoded pixel digest already matched.
    const canvas = typeof document === 'undefined'
      ? new OffscreenCanvas(bitmap.width, bitmap.height)
      : document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context || !pixels || !('putImageData' in context)) throw new Error('Avatar texture decode context is unavailable');
    context.putImageData(new ImageData(new Uint8ClampedArray(pixels), bitmap.width, bitmap.height), 0, 0);
    const source = new ImageSource({
      resource: canvas,
      scaleMode: 'nearest',
      autoGenerateMipmaps: false,
    });
    return new Texture({ source });
  } finally {
    bitmap.close();
  }
};

/**
 * Adapts an installer's verified blob reads to the renderer. Variant order is
 * authoritative; a failed WebP decode falls back to the same asset's PNG.
 */
export function createInstalledTextureLoader(
  store: VerifiedBlobStore,
  decode: TextureDecoder = decodeBrowserTexture,
): TextureAssetLoader {
  return async (asset: AssetRef, signal: AbortSignal): Promise<Texture> => {
    if (asset.variants.length === 0) throw new Error(`Asset ${asset.assetId} has no variants`);
    let lastError: unknown;
    for (const variant of asset.variants) {
      signal.throwIfAborted();
      try {
        if (variant.mediaType !== 'image/webp' && variant.mediaType !== 'image/png') {
          throw new Error(`Unsupported avatar texture media type ${String(variant.mediaType)}`);
        }
        if (!/^sha256:[0-9a-f]{64}$/.test(variant.digest)) throw new Error('Invalid avatar texture digest');
        const bytes = await store.readBlob(variant.digest, signal);
        if (!bytes) throw new Error(`Avatar texture is not installed: ${variant.digest}`);
        return await decode(bytes, variant.mediaType, signal, asset.pixelDigest);
      } catch (error) {
        signal.throwIfAborted();
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('All avatar texture variants failed');
  };
}

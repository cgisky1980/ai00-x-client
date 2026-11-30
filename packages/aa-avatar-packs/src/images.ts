import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { sha256Hex } from 'aa-avatar-contracts';
import { blobPath, bytesDigest } from './identity.js';
import { safeRelativePath, type Whitelist } from './source.js';

export interface TextureRecord {
  sourcePath: string;
  sourceBytes: number;
  sourceDigest: string;
  pixelDigest: string;
  png: { digest: string; bytes: number; path: string };
  webp?: { digest: string; bytes: number; path: string };
  selected: { mediaType: 'image/webp' | 'image/png'; digest: string; bytes: number; path: string };
  savings: number;
  savingsRatio: number;
  pixelMismatches: number;
  webpPixelMismatches: number;
  width: number;
  height: number;
}

export interface ThumbnailRecord {
  slot: string;
  style: string;
  sourcePath: string;
  path: string;
  digest: string;
  bytes: number;
  purpose: 'thumbnail';
}

export interface ImageReport {
  schemaVersion: 1;
  textures: { count: number; sourceBytes: number; selectedBytes: number; pngFallbackBytes: number; savings: number; savingsRatio: number; pixelMismatches: number; rejectedWebpPixelMismatches: number; webpSelected: number; pngSelected: number };
  thumbnails: { count: number; bytes: number; purpose: 'thumbnail' };
  assets: TextureRecord[];
  thumbnailAssets: ThumbnailRecord[];
}

function hash(bytes: Uint8Array): string {
  // Node's native hash keeps full-library pixel hashing practical; IDs still use contracts helpers.
  return createHash('sha256').update(bytes).digest('hex');
}

export async function verifiedSource(root: string, relative: string, whitelist: Whitelist): Promise<Buffer> {
  safeRelativePath(relative);
  const expected = whitelist.files.find((file) => file.path === relative);
  if (!expected) throw new Error(`Source file is not whitelisted: ${relative}`);
  const absolute = path.resolve(root, relative);
  const rel = path.relative(root, absolute);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Source path escapes root: ${relative}`);
  const bytes = await readFile(absolute);
  const digest = hash(bytes);
  if (bytes.length !== expected.bytes || digest !== expected.sha256) throw new Error(`Source checksum mismatch: ${relative}`);
  return bytes;
}

export class ImageBuilder {
  private readonly textures = new Map<string, TextureRecord>();
  private readonly thumbnails: ThumbnailRecord[] = [];
  private readonly atlases = new Map<string, Buffer>();

  constructor(private readonly root: string, private readonly whitelist: Whitelist, private readonly outputRoot: string) {}

  private async emit(relative: string, bytes: Uint8Array): Promise<void> {
    const destination = path.join(this.outputRoot, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }

  async texture(sourcePath: string): Promise<TextureRecord> {
    const existing = this.textures.get(sourcePath);
    if (existing) return existing;
    return this.textureBytes(sourcePath, await verifiedSource(this.root, sourcePath, this.whitelist));
  }

  /** Repo-owned supplement textures bypass the frozen source whitelist by design. */
  async textureBytes(sourcePath: string, source: Uint8Array): Promise<TextureRecord> {
    const existing = this.textures.get(sourcePath);
    if (existing) return existing;
    const decoded = await sharp(source, { limitInputPixels: 100_000_000 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const pixelDigest = `sha256:${hash(decoded.data)}`;
    // The authorized source PNG itself is the immutable fallback; never re-encode it.
    const pngBytes = source;
    const webpBytes = await sharp(decoded.data, { raw: { width: decoded.info.width, height: decoded.info.height, channels: 4 } }).webp({ lossless: true, quality: 100, effort: 4 }).toBuffer();
    const roundTrip = await sharp(webpBytes).ensureAlpha().raw().toBuffer();
    const webpPixelMismatches = roundTrip.equals(decoded.data) ? 0 : 1;
    // A rejected WebP candidate is not an emitted variant and cannot cause a runtime mismatch.
    const pixelMismatches = webpPixelMismatches;
    const pngDigest = bytesDigest(pngBytes);
    const png = { digest: pngDigest, bytes: pngBytes.length, path: blobPath('textures', pngDigest, 'png') };
    await this.emit(png.path, pngBytes);
    let webp: TextureRecord['webp'];
    if (pixelMismatches === 0 && webpBytes.length < pngBytes.length) {
      const digest = bytesDigest(webpBytes);
      webp = { digest, bytes: webpBytes.length, path: blobPath('textures', digest, 'webp') };
      await this.emit(webp.path, webpBytes);
    }
    const selected: TextureRecord['selected'] = webp
      ? { ...webp, mediaType: 'image/webp' }
      : { ...png, mediaType: 'image/png' };
    const record: TextureRecord = {
      sourcePath, sourceBytes: source.length, sourceDigest: `sha256:${hash(source)}`, pixelDigest,
      png, ...(webp ? { webp } : {}), selected, savings: source.length - selected.bytes,
      savingsRatio: source.length === 0 ? 0 : (source.length - selected.bytes) / source.length,
      pixelMismatches, webpPixelMismatches, width: decoded.info.width, height: decoded.info.height,
    };
    this.textures.set(sourcePath, record);
    return record;
  }

  async thumbnail(slot: string, style: string, index: number, cols: number, cellSize: number): Promise<ThumbnailRecord> {
    const sourcePath = `assets/thumbs/${slot}.png`;
    if (index < 0 || !Number.isInteger(cols) || cols < 1 || !Number.isInteger(cellSize) || cellSize < 1) throw new Error(`Thumbnail style/layout missing: ${slot}/${style}`);
    let atlas = this.atlases.get(sourcePath);
    if (!atlas) {
      atlas = await verifiedSource(this.root, sourcePath, this.whitelist);
      this.atlases.set(sourcePath, atlas);
    }
    const image = sharp(atlas, { limitInputPixels: 100_000_000 });
    const meta = await image.metadata();
    const cell = cellSize;
    if (meta.width !== cols * cell || meta.height % cell !== 0) throw new Error(`Unexpected thumbnail atlas geometry: ${sourcePath}`);
    if (Math.floor(index / cols) >= meta.height / cell) throw new Error(`Thumbnail style is outside atlas: ${slot}/${style}`);
    const bytes = await sharp(atlas).extract({ left: (index % cols) * cell, top: Math.floor(index / cols) * cell, width: cell, height: cell }).webp({ quality: 82, effort: 4 }).toBuffer();
    const digest = bytesDigest(bytes);
    const relative = blobPath('textures', digest, 'webp');
    await this.emit(relative, bytes);
    const record = { slot, style, sourcePath, path: relative, digest, bytes: bytes.length, purpose: 'thumbnail' as const };
    this.thumbnails.push(record);
    return record;
  }

  report(): ImageReport {
    const assets = [...this.textures.values()].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
    const sourceBytes = assets.reduce((sum, asset) => sum + asset.sourceBytes, 0);
    const selectedBytes = assets.reduce((sum, asset) => sum + asset.selected.bytes, 0);
    return {
      schemaVersion: 1,
      textures: {
        count: assets.length, sourceBytes, selectedBytes,
        pngFallbackBytes: assets.reduce((sum, asset) => sum + asset.png.bytes, 0),
        savings: sourceBytes - selectedBytes, savingsRatio: sourceBytes === 0 ? 0 : (sourceBytes - selectedBytes) / sourceBytes,
        // Candidate mismatches are diagnostic only; rejected candidates are never emitted.
        pixelMismatches: assets.filter((asset) => asset.webp !== undefined).reduce((sum, asset) => sum + asset.pixelMismatches, 0),
        rejectedWebpPixelMismatches: assets.reduce((sum, asset) => sum + asset.webpPixelMismatches, 0),
        webpSelected: assets.filter((asset) => asset.selected.mediaType === 'image/webp').length,
        pngSelected: assets.filter((asset) => asset.selected.mediaType === 'image/png').length,
      },
      thumbnails: { count: this.thumbnails.length, bytes: this.thumbnails.reduce((sum, asset) => sum + asset.bytes, 0), purpose: 'thumbnail' },
      assets,
      thumbnailAssets: [...this.thumbnails].sort((a, b) => `${a.slot}/${a.style}`.localeCompare(`${b.slot}/${b.style}`)),
    };
  }
}

export function textureIdentity(sourcePath: string, role: string): string {
  return `sha256:${sha256Hex(`${sourcePath}\0${role}`)}`;
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Texture } from 'pixi.js';
import { sha256Hex, type AssetRef } from 'aa-avatar-contracts';
import { createInstalledTextureLoader, textureBlobPath, verifyDecodedPixels } from '../src/hosting';

const asset: AssetRef = {
  packageId: 'aa:test/outfit/shirt', version: '1.0.0', revision: 'sha256:revision', assetId: 'shirt',
  pixelDigest: 'sha256:pixels',
  variants: [
    { mediaType: 'image/webp', digest: `sha256:${'a'.repeat(64)}`, bytes: 10 },
    { mediaType: 'image/png', digest: `sha256:${'b'.repeat(64)}`, bytes: 12 },
  ],
};

test('installed texture loader uses declared variants and falls back on decode failure', async () => {
  const reads: string[] = [];
  const decoded: string[] = [];
  const webp = new Texture();
  const png = new Texture();
  const loader = createInstalledTextureLoader({
    async readBlob(digest) {
      reads.push(digest);
      return new Uint8Array([1]);
    },
  }, async (_bytes, mediaType) => {
    decoded.push(mediaType);
    if (mediaType === 'image/webp') throw new Error('unsupported WebP');
    return png;
  });
  assert.equal(await loader(asset, new AbortController().signal), png);
  assert.deepEqual(reads, asset.variants.map(variant => variant.digest));
  assert.deepEqual(decoded, ['image/webp', 'image/png']);
  webp.destroy(true);
  png.destroy(true);
});

test('installed texture loader does not turn cancellation into a PNG fallback', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  let reads = 0;
  const loader = createInstalledTextureLoader({ async readBlob() { reads++; return new Uint8Array([1]); } });
  await assert.rejects(loader(asset, controller.signal), /cancelled/);
  assert.equal(reads, 0);
});

test('decoded pixel verification requires exact straight-alpha RGBA', () => {
  const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 128]);
  const digest = `sha256:${sha256Hex(new Uint8Array(pixels.buffer))}`;
  assert.doesNotThrow(() => verifyDecodedPixels(pixels, 2, 1, digest));
  assert.throws(() => verifyDecodedPixels(pixels, 2, 1, `sha256:${'0'.repeat(64)}`), /pixel digest mismatch/);
  assert.throws(() => verifyDecodedPixels(pixels, 1, 1, digest), /invalid RGBA dimensions/);
});

test('texture blob paths are digest addressed and media safe', () => {
  assert.equal(textureBlobPath(asset.variants[0]!), `textures/${'a'.repeat(64)}.webp`);
  assert.equal(textureBlobPath(asset.variants[1]!), `textures/${'b'.repeat(64)}.png`);
  assert.throws(() => textureBlobPath({ mediaType: 'image/svg+xml', digest: 'sha256:x', bytes: 1 } as unknown as AssetRef['variants'][number]), /Unsupported/);
});

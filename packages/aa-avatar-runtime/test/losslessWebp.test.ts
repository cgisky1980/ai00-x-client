import assert from 'node:assert/strict';
import test from 'node:test';
import { assertStaticLosslessWebp, encodeLosslessWebp } from '../src/losslessWebp.js';

function webp(chunks: string[]): Uint8Array {
  const bytes = new Uint8Array(12 + chunks.reduce((sum, chunk) => sum + 8 + chunk.length + (chunk.length & 1), 0));
  bytes.set([0x52, 0x49, 0x46, 0x46]);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  let offset = 12;
  for (const chunk of chunks) {
    bytes.set([...chunk].map(character => character.charCodeAt(0)), offset);
    new DataView(bytes.buffer).setUint32(offset + 4, 4, true);
    offset += 12 + (4 & 1);
  }
  return bytes;
}

test('snapshot boundary accepts exactly one static VP8L image', () => {
  assert.doesNotThrow(() => assertStaticLosslessWebp(webp(['VP8L'])));
  assert.throws(() => assertStaticLosslessWebp(webp(['VP8 '])), /static lossless/);
  assert.throws(() => assertStaticLosslessWebp(webp(['ANIM'])), /static lossless/);
  assert.throws(() => assertStaticLosslessWebp(webp(['VP8L', 'VP8L'])), /exactly one/);
  const truncated = webp(['VP8L']).slice(0, -1);
  assert.throws(() => assertStaticLosslessWebp(truncated));
});

test('encoder rejects unsafe dimensions and RGBA mismatches before loading WASM', async () => {
  await assert.rejects(() => encodeLosslessWebp({ data: new Uint8ClampedArray(4), width: 0, height: 1 }), /dimensions/);
  await assert.rejects(() => encodeLosslessWebp({ data: new Uint8ClampedArray(3), width: 1, height: 1 }), /RGBA length/);
  await assert.rejects(() => encodeLosslessWebp({ data: new Uint8ClampedArray(4), width: 1, height: 1 }, 2), /quality/);
});

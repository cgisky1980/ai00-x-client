import { describe, expect, it } from 'vitest';
import { isAvatarSnapshotDataUrl } from '../src/app/member-chat/components/avatarSnapshot';

function webp(chunks: Array<{ kind: string; payload: Uint8Array }>): string {
  const size = 12 + chunks.reduce((sum, chunk) => sum + 8 + chunk.payload.length + (chunk.payload.length & 1), 0);
  const bytes = new Uint8Array(size);
  bytes.set([82, 73, 70, 70]);
  new DataView(bytes.buffer).setUint32(4, size - 8, true);
  bytes.set([87, 69, 66, 80], 8);
  let offset = 12;
  for (const chunk of chunks) {
    bytes.set(Array.from(chunk.kind, character => character.charCodeAt(0)), offset);
    new DataView(bytes.buffer).setUint32(offset + 4, chunk.payload.length, true);
    bytes.set(chunk.payload, offset + 8);
    offset += 8 + chunk.payload.length + (chunk.payload.length & 1);
  }
  let binary = '';
  bytes.forEach(byte => { binary += String.fromCharCode(byte); });
  return `data:image/webp;base64,${btoa(binary)}`;
}

function lossless128(): string {
  const payload = new Uint8Array(5);
  payload[0] = 0x2f;
  // 128x128, alpha-is-last=1 in the VP8L packed dimension field.
  new DataView(payload.buffer).setUint32(1, (127 | (127 << 14) | (1 << 28)) >>> 0, true);
  return webp([{ kind: 'VP8L', payload }]);
}

describe('member avatar snapshot boundary', () => {
  it('accepts only a bounded 128x128 static VP8L WebP data URL', () => {
    expect(isAvatarSnapshotDataUrl(lossless128())).toBe(true);
  });

  it.each([
    null,
    '',
    'data:image/png;base64,AAAA',
    '/api/v1/community/avatars/1/0123456789abcdef.png',
    '{"parts":{"face":"f1"},"colors":{}}',
    'data:image/webp;base64,not-base64',
  ])('rejects legacy or malformed value %j', value => {
    expect(isAvatarSnapshotDataUrl(value)).toBe(false);
  });

  it('rejects lossy, animated, duplicate, truncated and wrong-size containers', () => {
    const payload = new Uint8Array(10);
    expect(isAvatarSnapshotDataUrl(webp([{ kind: 'VP8 ', payload }]))).toBe(false);
    expect(isAvatarSnapshotDataUrl(webp([{ kind: 'ANIM', payload }]))).toBe(false);
    const validChunks = [{ kind: 'VP8L', payload: Uint8Array.from([0x2f, 255, 255, 255, 15]) }];
    expect(isAvatarSnapshotDataUrl(webp([...validChunks, ...validChunks]))).toBe(false);
    expect(isAvatarSnapshotDataUrl(`${lossless128().slice(0, -8)}`)).toBe(false);
    const wrongSize = new Uint8Array(5);
    wrongSize[0] = 0x2f;
    new DataView(wrongSize.buffer).setUint32(1, 63 | (63 << 14), true);
    expect(isAvatarSnapshotDataUrl(webp([{ kind: 'VP8L', payload: wrongSize }]))).toBe(false);
  });
});

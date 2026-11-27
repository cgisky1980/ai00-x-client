/**
 * Member-chat only consumes the static lossless WebP produced by
 * saveInstalledAvatar(). Legacy PNG/JPEG data URLs, Spine JSON and avatar URLs
 * are deliberately not accepted here.
 */
const SNAPSHOT_PREFIX = 'data:image/webp;base64,';
const SNAPSHOT_MAX_CHARS = 1_400_000;
const SNAPSHOT_SIZE = 128;

function ascii(bytes: Uint8Array, offset: number, value: string): boolean {
  if (offset + value.length > bytes.length) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (bytes[offset + index] !== value.charCodeAt(index)) return false;
  }
  return true;
}

function uint32(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 4 > bytes.length) return undefined;
  return (bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)) >>> 0;
}

/**
 * Checks the bounded VP8L container shape before handing it to the browser.
 * Cryptographic digest/selection validation remains the server's responsibility.
 */
export function isAvatarSnapshotDataUrl(value: string | null | undefined): value is string {
  if (!value || !value.startsWith(SNAPSHOT_PREFIX) || value.length > SNAPSHOT_MAX_CHARS) {
    return false;
  }
  try {
    const binary = atob(value.slice(SNAPSHOT_PREFIX.length));
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    if (bytes.length < 25 || !ascii(bytes, 0, 'RIFF') || !ascii(bytes, 8, 'WEBP')) return false;
    if (uint32(bytes, 4) !== bytes.length - 8) return false;

    let offset = 12;
    let lossless = false;
    while (offset < bytes.length) {
      if (offset + 12 > bytes.length) return false;
      const size = uint32(bytes, offset + 4);
      if (size === undefined) return false;
      const end = offset + 8 + size;
      if (end > bytes.length) return false;
      if (ascii(bytes, offset, 'VP8L')) {
        if (lossless || bytes[offset + 8] !== 0x2f) return false;
        const packed = uint32(bytes, offset + 9);
        if (packed === undefined) return false;
        const width = (packed & 0x3fff) + 1;
        const height = ((packed >>> 14) & 0x3fff) + 1;
        if (width !== SNAPSHOT_SIZE || height !== SNAPSHOT_SIZE) return false;
        lossless = true;
      } else if (
        ascii(bytes, offset, 'VP8 ') ||
        ascii(bytes, offset, 'ANIM') ||
        ascii(bytes, offset, 'ANMF')
      ) {
        return false;
      }
      offset = end + (size & 1);
    }
    return offset === bytes.length && lossless;
  } catch {
    return false;
  }
}

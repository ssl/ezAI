export interface ImageInfo {
  type: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
}

/** What a picture is and how large, read from its first bytes; null for anything else. */
export function imageInfo(b: Buffer): ImageInfo | null {
  const ok = (type: ImageInfo['type'], width: number, height: number) => (width > 0 && height > 0 ? { type, width, height } : null);
  if (b.length < 30) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return ok('image/png', b.readUInt32BE(16), b.readUInt32BE(20));
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8 ') return ok('image/webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    if (kind === 'VP8X') return ok('image/webp', b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    const bits = b.readUInt32LE(21);
    return kind === 'VP8L' ? ok('image/webp', (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1) : null;
  }
  if (b.readUInt16BE(0) !== 0xffd8) return null;
  for (let at = 2; at + 9 < b.length; ) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1] ?? 0;
    // the frame headers; c4, c8 and cc are tables
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return ok('image/jpeg', b.readUInt16BE(at + 7), b.readUInt16BE(at + 5));
    at += marker === 0xff ? 1 : 2 + b.readUInt16BE(at + 2);
  }
  return null;
}

/** The size to draw a changed picture at: its own shape with about a million pixels, in the steps of 16 the models take. */
export function drawSize(width: number, height: number, pixels = 1024 * 1024): { width: number; height: number } {
  const ratio = Math.min(4, Math.max(0.25, width / height));
  const round = (n: number) => Math.max(256, Math.round(n / 16) * 16);
  return { width: round(Math.sqrt(pixels * ratio)), height: round(Math.sqrt(pixels / ratio)) };
}

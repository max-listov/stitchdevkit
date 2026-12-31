import { readFile } from 'node:fs/promises';

const PNG_HEAD = '89504e470d0a1a0a';
/* Start of frame, in every coding but the four markers between them that say something else. */
const JPEG_FRAMES = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export interface PixelSize {
  readonly width: number;
  readonly height: number;
}

/** A picture with its size in pixels, ready to stand in an SVG. */
export interface CollageImage extends PixelSize {
  readonly path: string;
  readonly mime: string;
  readonly dataUrl: string;
}

function pngSize(bytes: Buffer): PixelSize | null {
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== PNG_HEAD) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function jpegSize(bytes: Buffer): PixelSize | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 8 < bytes.length) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    while (bytes[at] === 0xff) at += 1;
    const marker = bytes[at] ?? 0;
    at += 1;
    if (marker === 0xd8 || marker === 0xd9) continue;
    if (at + 7 > bytes.length) return null;
    if (JPEG_FRAMES.has(marker))
      return { height: bytes.readUInt16BE(at + 3), width: bytes.readUInt16BE(at + 5) };
    const length = bytes.readUInt16BE(at);
    if (length < 2) return null;
    at += length;
  }
  return null;
}

function webpSize(bytes: Buffer): PixelSize | null {
  if (
    bytes.length < 30 ||
    bytes.subarray(0, 4).toString('latin1') !== 'RIFF' ||
    bytes.subarray(8, 12).toString('latin1') !== 'WEBP'
  )
    return null;
  const kind = bytes.subarray(12, 16).toString('latin1');
  if (kind === 'VP8X')
    return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  if (kind === 'VP8L' && bytes[20] === 0x2f) {
    /* Two sizes of 14 bits, one after the other. */
    const packed = bytes.readUInt32LE(21);
    return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
  }
  if (kind !== 'VP8 ') return null;
  const start = bytes.indexOf(Buffer.from([0x9d, 0x01, 0x2a]), 20);
  if (start < 0 || start + 7 > bytes.length) return null;
  return {
    width: bytes.readUInt16LE(start + 3) & 0x3fff,
    height: bytes.readUInt16LE(start + 5) & 0x3fff,
  };
}

function svgSize(bytes: Buffer): PixelSize | null {
  const tag = /<svg\b[^>]*>/iu.exec(bytes.subarray(0, 16_384).toString('utf8'))?.[0];
  if (tag === undefined) return null;
  const side = (name: string) =>
    new RegExp(`\\s${name}=["']([0-9.]+)(?:px)?["']`, 'iu').exec(tag)?.[1];
  const [width, height] = [side('width'), side('height')];
  if (width && height)
    return { width: Math.round(Number(width)), height: Math.round(Number(height)) };
  const box = /\sviewBox=["']([^"']+)["']/iu
    .exec(tag)?.[1]
    ?.trim()
    .split(/[ ,]+/u)
    .map(Number);
  const [, , across, down] = box ?? [];
  return across && down ? { width: Math.round(across), height: Math.round(down) } : null;
}

const READERS = [
  ['image/png', pngSize],
  ['image/jpeg', jpegSize],
  ['image/webp', webpSize],
  ['image/svg+xml', svgSize],
] as const;

/** The picture of a file by its content; a file nobody can measure is refused. */
export async function readCollageImage(file: string): Promise<CollageImage> {
  const bytes = await readFile(file);
  for (const [mime, sizeOf] of READERS) {
    const size = sizeOf(bytes);
    if (size !== null && size.width > 0 && size.height > 0)
      return {
        ...size,
        path: file,
        mime,
        dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
      };
  }
  throw new Error(
    `collage-image-unreadable: ${file} is no PNG, JPEG, WebP or SVG with a size`,
  );
}

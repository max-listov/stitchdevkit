/**
 * Pure byte-signature verification for task evidence and document media files.
 *
 * A file's leading bytes must match the format declared by its extension so disguised HTML,
 * SVG, or arbitrary payloads are refused across document checks, attachment commands, and
 * viewers without depending on Node or Bun runtime built-ins.
 */

/** Binary media extensions identifiable from leading magic bytes. */
export type SniffedMediaExtension =
  'png' | 'jpg' | 'webp' | 'gif' | 'avif' | 'mp4' | 'webm';

const TEXT_NUL_SNIFF_BYTES = 8192;
const PNG_MAGIC: readonly number[] = [137, 80, 78, 71, 13, 10, 26, 10];
const JPEG_MAGIC: readonly number[] = [0xff, 0xd8, 0xff];
const WEBM_MAGIC: readonly number[] = [0x1a, 0x45, 0xdf, 0xa3];

function matchesAscii(bytes: Uint8Array, text: string, offset = 0): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function matchesPrefix(bytes: Uint8Array, expected: readonly number[]): boolean {
  if (bytes.length < expected.length) return false;
  return expected.every((value, index) => bytes[index] === value);
}

function hasNoNulByte(bytes: Uint8Array): boolean {
  return !bytes.subarray(0, TEXT_NUL_SNIFF_BYTES).includes(0);
}

function isAvifHeader(bytes: Uint8Array): boolean {
  if (!matchesAscii(bytes, 'ftyp', 4)) return false;
  const limit = Math.min(bytes.length, 32);
  let brand = '';
  for (let index = 8; index < limit; index += 1) {
    brand += String.fromCharCode(bytes[index] ?? 0);
  }
  return /avi[fs]/u.test(brand);
}

function isJpegHeader(bytes: Uint8Array): boolean {
  return matchesPrefix(bytes, JPEG_MAGIC);
}

const SIGNATURES: ReadonlyMap<string, (bytes: Uint8Array) => boolean> = new Map([
  ['png', (bytes) => matchesPrefix(bytes, PNG_MAGIC)],
  ['jpg', isJpegHeader],
  ['jpeg', isJpegHeader],
  ['webp', (bytes) => matchesAscii(bytes, 'RIFF', 0) && matchesAscii(bytes, 'WEBP', 8)],
  [
    'gif',
    (bytes) => matchesAscii(bytes, 'GIF87a', 0) || matchesAscii(bytes, 'GIF89a', 0),
  ],
  ['avif', isAvifHeader],
  ['mp4', (bytes) => matchesAscii(bytes, 'ftyp', 4)],
  ['webm', (bytes) => matchesPrefix(bytes, WEBM_MAGIC)],
  ['txt', hasNoNulByte],
  ['log', hasNoNulByte],
  ['json', hasNoNulByte],
]);

/**
 * Whether the leading bytes of a file match the signature expected for `extension`.
 * Unknown extensions (including SVG and HTML) always return `false`.
 */
export function mediaBytesMatch(extension: string, bytes: Uint8Array): boolean {
  const matcher = SIGNATURES.get(extension.toLowerCase());
  return matcher === undefined ? false : matcher(bytes);
}

/**
 * Identify the binary media format from leading file bytes, or `null` when unrecognized.
 * Checks AVIF brands before generic MP4 `ftyp` boxes.
 */
export function sniffMediaBytes(bytes: Uint8Array): SniffedMediaExtension | null {
  if (matchesPrefix(bytes, PNG_MAGIC)) return 'png';
  if (isJpegHeader(bytes)) return 'jpg';
  if (matchesAscii(bytes, 'RIFF', 0) && matchesAscii(bytes, 'WEBP', 8)) return 'webp';
  if (matchesAscii(bytes, 'GIF87a', 0) || matchesAscii(bytes, 'GIF89a', 0)) return 'gif';
  if (isAvifHeader(bytes)) return 'avif';
  if (matchesAscii(bytes, 'ftyp', 4)) return 'mp4';
  if (matchesPrefix(bytes, WEBM_MAGIC)) return 'webm';
  return null;
}

/**
 * Pure byte-signature verification for task evidence and document media files.
 *
 * A file's leading bytes must match the format declared by its extension so disguised HTML,
 * SVG, or arbitrary payloads are refused across document checks, attachment commands, and
 * viewers without depending on Node or Bun runtime built-ins.
 */

/** Binary media extensions identifiable from leading magic bytes. */
export type SniffedMediaExtension =
  | 'png'
  | 'jpg'
  | 'webp'
  | 'gif'
  | 'avif'
  | 'mp4'
  | 'webm'
  | 'mp3'
  | 'm4a'
  | 'aac'
  | 'wav'
  | 'flac'
  | 'ogg'
  | 'opus';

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

/** The major brand of an MPEG-4 file that holds sound only; its compatible brands say what else can play it. */
const isM4aHeader = (bytes: Uint8Array): boolean =>
  matchesAscii(bytes, 'ftypM4A ', 4) || matchesAscii(bytes, 'ftypM4B ', 4);

/** An MPEG frame of layer III: eleven bits of sync, then no field at a value the format reserves. */
function isMp3Frame(bytes: Uint8Array): boolean {
  const [sync = 0, format = 0, rates = 0] = bytes;
  return (
    sync === 0xff &&
    (format & 0xe0) === 0xe0 &&
    (format & 0x18) !== 0x08 &&
    (format & 0x06) === 0x02 &&
    (rates & 0xf0) !== 0xf0 &&
    (rates & 0x0c) !== 0x0c
  );
}

const isMp3Header = (bytes: Uint8Array): boolean =>
  matchesAscii(bytes, 'ID3') || isMp3Frame(bytes);

/** An ADTS frame: twelve bits of sync and a layer that is always zero, which no MPEG layer is. */
const isAacHeader = (bytes: Uint8Array): boolean =>
  (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) || matchesAscii(bytes, 'ADIF');

const isWavHeader = (bytes: Uint8Array): boolean =>
  matchesAscii(bytes, 'RIFF') && matchesAscii(bytes, 'WAVE', 8);

/** The first page of an Ogg stream of one segment has a header of 28 bytes; Opus begins right after it. */
const isOpusHeader = (bytes: Uint8Array): boolean =>
  matchesAscii(bytes, 'OggS') && matchesAscii(bytes, 'OpusHead', 28);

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
  ['mp3', isMp3Header],
  /* Recorders also write a general brand into a file they call .m4a. */
  ['m4a', (bytes) => matchesAscii(bytes, 'ftyp', 4) && !isAvifHeader(bytes)],
  ['aac', isAacHeader],
  ['wav', isWavHeader],
  ['flac', (bytes) => matchesAscii(bytes, 'fLaC')],
  ['ogg', (bytes) => matchesAscii(bytes, 'OggS')],
  ['opus', isOpusHeader],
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
 * Checks AVIF and M4A brands before generic MP4 `ftyp` boxes, and Opus before Ogg, which carries it.
 */
export function sniffMediaBytes(bytes: Uint8Array): SniffedMediaExtension | null {
  if (matchesPrefix(bytes, PNG_MAGIC)) return 'png';
  if (isJpegHeader(bytes)) return 'jpg';
  if (matchesAscii(bytes, 'RIFF', 0) && matchesAscii(bytes, 'WEBP', 8)) return 'webp';
  if (matchesAscii(bytes, 'GIF87a', 0) || matchesAscii(bytes, 'GIF89a', 0)) return 'gif';
  if (isAvifHeader(bytes)) return 'avif';
  if (isM4aHeader(bytes)) return 'm4a';
  if (matchesAscii(bytes, 'ftyp', 4)) return 'mp4';
  if (matchesPrefix(bytes, WEBM_MAGIC)) return 'webm';
  if (isMp3Header(bytes)) return 'mp3';
  if (isAacHeader(bytes)) return 'aac';
  if (isWavHeader(bytes)) return 'wav';
  if (matchesAscii(bytes, 'fLaC')) return 'flac';
  if (isOpusHeader(bytes)) return 'opus';
  if (matchesAscii(bytes, 'OggS')) return 'ogg';
  return null;
}

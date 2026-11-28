import { deflateSync } from 'node:zlib';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { writeFileExactMode } from '../../../../src/index.ts';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Standard Apple ICNS PNG-bearing chunk types from 32px to 512px. */
const ICNS_ENTRIES: ReadonlyArray<{ type: string; size: number }> = [
  { type: 'ic11', size: 32 },
  { type: 'ic12', size: 64 },
  { type: 'ic07', size: 128 },
  { type: 'ic08', size: 256 },
  { type: 'ic09', size: 512 },
];

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, checksum]);
}

function encodeRgbaPng(size: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Signed distance to a rounded rectangle centered at (0, 0) in normalized [-1, 1] space. */
function roundedBoxSdf(x: number, y: number, halfExtent: number, radius: number): number {
  const qx = Math.abs(x) - (halfExtent - radius);
  const qy = Math.abs(y) - (halfExtent - radius);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - radius;
}

/** Distance from point (px, py) to line segment (ax, ay)-(bx, by). */
function segmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lengthSquared = abx * abx + aby * aby;
  if (lengthSquared === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lengthSquared));
  return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * Renders the StitchDevKit mark: a dark emerald squircle badge with a bright mint
 * border and geometric `>_` developer-tool glyph. Deterministic across platforms.
 */
function renderIconRgba(size: number): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const aa = 2.2 / size;
  for (let py = 0; py < size; py += 1) {
    const ny = ((py + 0.5) / size) * 2 - 1;
    for (let px = 0; px < size; px += 1) {
      const nx = ((px + 0.5) / size) * 2 - 1;
      const box = roundedBoxSdf(nx, ny, 0.86, 0.22);
      const alpha = Math.max(0, Math.min(1, (aa - box) / (2 * aa)));
      if (alpha <= 0) continue;

      const gradient = (ny + 1) * 0.5;
      let r = 11 + gradient * 10;
      let g = 34 + gradient * 24;
      let b = 29 + gradient * 19;

      // Subtle inner rim highlight
      const borderBand = Math.abs(box + 0.045);
      const borderMix = Math.max(0, Math.min(1, (0.028 - borderBand) / aa));
      if (borderMix > 0) {
        r = r * (1 - borderMix) + 52 * borderMix;
        g = g * (1 - borderMix) + 211 * borderMix;
        b = b * (1 - borderMix) + 153 * borderMix;
      }

      // Geometric chevron `>` + baseline `_`
      const stroke = 0.075;
      const topChevron = segmentDistance(nx, ny, -0.42, -0.28, -0.06, 0.0);
      const bottomChevron = segmentDistance(nx, ny, -0.42, 0.28, -0.06, 0.0);
      const underscore = segmentDistance(nx, ny, 0.08, 0.26, 0.44, 0.26);
      const glyphDistance = Math.min(topChevron, bottomChevron, underscore) - stroke;
      const glyphMix = Math.max(0, Math.min(1, (aa - glyphDistance) / (2 * aa)));
      if (glyphMix > 0) {
        r = r * (1 - glyphMix) + 110 * glyphMix;
        g = g * (1 - glyphMix) + 247 * glyphMix;
        b = b * (1 - glyphMix) + 190 * glyphMix;
      }

      const offset = (py * size + px) * 4;
      rgba[offset] = clampByte(r);
      rgba[offset + 1] = clampByte(g);
      rgba[offset + 2] = clampByte(b);
      rgba[offset + 3] = clampByte(alpha * 255);
    }
  }
  return rgba;
}

let cachedIcns: Buffer | null = null;

/** Builds the deterministic `AppIcon.icns` container for `StitchDevKit.app`. */
function buildAppIconIcns(): Buffer {
  if (cachedIcns !== null) return cachedIcns;
  const chunks = ICNS_ENTRIES.map(({ type, size }) => {
    const png = encodeRgbaPng(size, renderIconRgba(size));
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, 'ascii');
    header.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([header, png]);
  });
  const totalLength = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 4, 'ascii');
  fileHeader.writeUInt32BE(totalLength, 4);
  cachedIcns = Buffer.concat([fileHeader, ...chunks]);
  return cachedIcns;
}

/** Stable SHA-256 digest of the embedded `AppIcon.icns` bytes. */
export function appIconDigest(): string {
  return sha256Hex(buildAppIconIcns());
}

/** Writes `AppIcon.icns` with mode 0644 and returns its SHA-256 digest. */
export async function writeAppIconIcns(destinationPath: string): Promise<string> {
  const bytes = buildAppIconIcns();
  await writeFileExactMode(destinationPath, bytes, { mode: 0o644 });
  return sha256Hex(bytes);
}

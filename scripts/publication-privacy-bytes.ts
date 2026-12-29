import { visit } from 'jsonc-parser';
import type { PublicationPrivacyFinding } from './publication-privacy.ts';

const JSON_FILE = /\.(?:json|map)$/i;
const JSONC_FILE =
  /\.jsonc$|(?:^|\/)(?:\.(?:eslintrc|nycrc)(?:\.json)?|(?:ts|js)config(?:\.[^/]+)?\.json)$/i;

type InspectText = (contents: string, context?: 'binary') => PublicationPrivacyFinding[];

function distinctFindings(findings: PublicationPrivacyFinding[]) {
  const seen = new Set<string>();
  return findings.filter((finding) => {
    const key = `${finding.line}\0${finding.rule}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A control character no text holds: below the space, except tab, line feed, form feed and return. */
const BINARY_CONTROL = /[^\P{Cc}\t\n\f\r\u007f-\u009f]/u;

function strictText(file: string, bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new Error(`Publication text is not valid UTF-8: ${file}`, { cause });
  }
  // DEL is a valid UTF-8 text code point, including in JavaScript character tables.
  if (BINARY_CONTROL.test(text))
    throw new Error(`Publication text contains binary control bytes: ${file}`);
  return text;
}

/** Text written as UTF-16 says so by its byte order mark; it is read as the text it is. */
function utf16Text(file: string, bytes: Uint8Array): string | null {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : null;
  if (encoding === null) return null;
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new Error(`Publication text is not valid ${encoding.toUpperCase()}: ${file}`, {
      cause,
    });
  }
  if (BINARY_CONTROL.test(text))
    throw new Error(`Publication text contains binary control bytes: ${file}`);
  return text;
}

/** Raw bytes and either alignment of UTF-16 strings remain visible in known binary formats. */
function inspectBinaryStrings(bytes: Uint8Array, inspect: InspectText) {
  const findings = inspect(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1'),
    'binary',
  );
  for (const encoding of ['utf-16le', 'utf-16be'])
    for (const offset of [0, 1])
      findings.push(
        ...inspect(new TextDecoder(encoding).decode(bytes.subarray(offset)), 'binary'),
      );
  return findings;
}

/** Refuse encoded ELF metadata rather than treating compressed text as raw strings. */
function requireUncompressedElf(file: string, header: Buffer, width: number) {
  const littleEndian = header[5] === 1;
  const uint16 = (offset: number) =>
    littleEndian ? header.readUInt16LE(offset) : header.readUInt16BE(offset);
  const uint32 = (offset: number) =>
    littleEndian ? header.readUInt32LE(offset) : header.readUInt32BE(offset);
  const word = (offset: number) =>
    width === 2
      ? Number(
          littleEndian ? header.readBigUInt64LE(offset) : header.readBigUInt64BE(offset),
        )
      : uint32(offset);
  const sectionOffset = word(width === 2 ? 40 : 32);
  const sectionSize = uint16(width === 2 ? 58 : 46);
  const sectionCount = uint16(width === 2 ? 60 : 48);
  const namesIndex = uint16(width === 2 ? 62 : 50);
  if (sectionOffset === 0 && sectionCount === 0 && namesIndex === 0) return;
  if (
    sectionCount === 0 ||
    !Number.isSafeInteger(sectionOffset) ||
    sectionOffset < uint16(width === 2 ? 52 : 40) ||
    sectionSize < (width === 2 ? 64 : 40) ||
    sectionOffset + sectionCount * sectionSize > header.length ||
    namesIndex >= sectionCount
  )
    throw new Error(`Unsupported or malformed ELF section table: ${file}`);
  let names: Buffer = Buffer.alloc(0);
  if (namesIndex !== 0) {
    const nameSection = sectionOffset + namesIndex * sectionSize;
    const offset = word(nameSection + (width === 2 ? 24 : 16));
    const length = word(nameSection + (width === 2 ? 32 : 20));
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset + length > header.length
    )
      throw new Error(`Malformed ELF section names: ${file}`);
    names = header.subarray(offset, offset + length);
  }
  for (let index = 0; index < sectionCount; index++) {
    const section = sectionOffset + index * sectionSize;
    // SHF_COMPRESSED is bit 11 in either ELF word size.
    if ((uint32(section + (width === 2 && !littleEndian ? 12 : 8)) & 0x800) !== 0)
      throw new Error(`Unsupported compressed ELF publication metadata: ${file}`);
    if (names.length === 0) continue;
    const nameOffset = uint32(section);
    const end = names.indexOf(0, nameOffset);
    if (nameOffset >= names.length || end < 0)
      throw new Error(`Malformed ELF section names: ${file}`);
    const name = names.subarray(nameOffset, end).toString('ascii');
    if (name.startsWith('.zdebug_') || name === '.gnu_debugdata')
      throw new Error(`Unsupported compressed ELF publication metadata: ${file}`);
  }
}

/** Standard text and compressed PNG metadata need a decoder the raw scan lacks. */
function requireScannablePng(file: string, header: Buffer) {
  let offset = 8;
  while (offset + 12 <= header.length) {
    const length = header.readUInt32BE(offset);
    const next = offset + 12 + length;
    if (next > header.length)
      throw new Error(`Malformed PNG publication binary: ${file}`);
    const type = header.subarray(offset + 4, offset + 8).toString('ascii');
    if (['tEXt', 'zTXt', 'iTXt', 'iCCP'].includes(type))
      throw new Error(`Unsupported PNG publication metadata: ${file}`);
    if (type === 'IEND') {
      if (length !== 0) throw new Error(`Malformed PNG publication binary: ${file}`);
      return;
    }
    offset = next;
  }
  throw new Error(`Malformed PNG publication binary: ${file}`);
}

/** WebP RIFF containers carrying EXIF, XMP or ICC profiles need a metadata decoder. */
function requireScannableWebp(file: string, header: Buffer) {
  if (
    header.length < 20 ||
    header.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    header.subarray(8, 12).toString('ascii') !== 'WEBP'
  )
    throw new Error(`Malformed WebP publication binary: ${file}`);
  const riffSize = header.readUInt32LE(4);
  if (riffSize + 8 !== header.length)
    throw new Error(`Malformed WebP publication binary: ${file}`);
  let offset = 12;
  let imageChunk = false;
  while (offset + 8 <= header.length) {
    const type = header.subarray(offset, offset + 4).toString('ascii');
    const length = header.readUInt32LE(offset + 4);
    const padded = length + (length % 2);
    const next = offset + 8 + padded;
    if (next > header.length)
      throw new Error(`Malformed WebP publication binary: ${file}`);
    if (['EXIF', 'XMP ', 'ICCP'].includes(type))
      throw new Error(`Unsupported WebP publication metadata: ${file}`);
    if (['VP8 ', 'VP8L', 'VP8X'].includes(type)) imageChunk = true;
    offset = next;
  }
  if (offset !== header.length || !imageChunk)
    throw new Error(`Malformed WebP publication binary: ${file}`);
}

/** Known executable/image headers declare a byte scanner, never a text exception. */
function isKnownBinary(file: string, bytes: Uint8Array): boolean {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    const width = bytes[4];
    const littleEndian = bytes[5] === 1;
    const minimum = width === 2 ? 64 : 52;
    if (
      (width !== 1 && width !== 2) ||
      (bytes[5] !== 1 && bytes[5] !== 2) ||
      bytes[6] !== 1 ||
      bytes.length < minimum
    )
      throw new Error(`Malformed ELF publication binary: ${file}`);
    const type = littleEndian ? header.readUInt16LE(16) : header.readUInt16BE(16);
    const sizeOffset = width === 2 ? 52 : 40;
    const size = littleEndian
      ? header.readUInt16LE(sizeOffset)
      : header.readUInt16BE(sizeOffset);
    if ((type !== 2 && type !== 3) || size !== minimum)
      throw new Error(`Malformed ELF publication binary: ${file}`);
    requireUncompressedElf(file, header, width);
    return true;
  }
  const magic = header.subarray(0, 4).toString('hex');
  if (['cefaedfe', 'cffaedfe', 'feedface', 'feedfacf'].includes(magic)) {
    const littleEndian = bytes[0] === 0xce || bytes[0] === 0xcf;
    const minimum = bytes[0] === 0xcf || bytes[3] === 0xcf ? 32 : 28;
    if (bytes.length < minimum)
      throw new Error(`Malformed Mach-O publication binary: ${file}`);
    const number = (offset: number) =>
      littleEndian ? header.readUInt32LE(offset) : header.readUInt32BE(offset);
    const commands = number(16);
    if (
      ![2, 6, 8].includes(number(12)) ||
      commands === 0 ||
      number(20) < commands * 8 ||
      minimum + number(20) > bytes.length
    )
      throw new Error(`Malformed Mach-O publication binary: ${file}`);
    return true;
  }
  if (magic === '0061736d') {
    if (bytes.length < 8 || header.readUInt32LE(4) !== 1)
      throw new Error(`Malformed Wasm publication binary: ${file}`);
    return true;
  }
  if (magic === '89504e47') {
    if (
      bytes.length < 33 ||
      header.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      header.readUInt32BE(8) !== 13 ||
      header.subarray(12, 16).toString('ascii') !== 'IHDR'
    )
      throw new Error(`Malformed PNG publication binary: ${file}`);
    requireScannablePng(file, header);
    return true;
  }
  if (magic === '52494646' && header.subarray(8, 12).toString('ascii') === 'WEBP') {
    requireScannableWebp(file, header);
    return true;
  }
  return false;
}

function inspectJsonString(decoded: string, line: number, inspect: InspectText) {
  const uriDecoded = decoded.replace(/%[a-f0-9]{2}/gi, (encoded) =>
    String.fromCharCode(Number.parseInt(encoded.slice(1), 16)),
  );
  return [...new Set([decoded, uriDecoded])].flatMap((contents) =>
    inspect(contents).map((finding) => ({ ...finding, line })),
  );
}

function inspectJsonc(file: string, text: string, inspect: InspectText) {
  const findings: PublicationPrivacyFinding[] = [];
  let malformed = false;
  visit(
    text,
    {
      onObjectProperty(value, _offset, _length, line) {
        findings.push(...inspectJsonString(value, line + 1, inspect));
      },
      onLiteralValue(value, _offset, _length, line) {
        if (typeof value === 'string')
          findings.push(...inspectJsonString(value, line + 1, inspect));
      },
      onError() {
        malformed = true;
      },
    },
    { allowTrailingComma: true, disallowComments: false, allowEmptyContent: false },
  );
  if (malformed) throw new Error(`Publication JSONC is malformed: ${file}`);
  return findings;
}

function inspectJson(file: string, text: string, inspect: InspectText) {
  try {
    JSON.parse(text);
  } catch (cause) {
    throw new Error(`Publication JSON is malformed: ${file}`, { cause });
  }
  const findings: PublicationPrivacyFinding[] = [];
  let line = 1;
  let previous = 0;
  // A validated JSON document's string tokens cover every key and nested string value.
  for (const token of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"/gu)) {
    line += text.slice(previous, token.index).split('\n').length - 1;
    previous = token.index;
    const decoded: unknown = JSON.parse(token[0]);
    if (typeof decoded !== 'string') throw new Error('Expected a JSON string token');
    findings.push(...inspectJsonString(decoded, line, inspect));
  }
  return findings;
}

function inspectSignature(file: string, text: string, inspect: InspectText) {
  const signature = text.match(
    /^-----BEGIN PGP SIGNATURE-----\r?\n(?:[A-Za-z][A-Za-z0-9 -]*:[^\r\n]*\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PGP SIGNATURE-----\r?\n?$/u,
  );
  const body = signature?.[1];
  if (!body) throw new Error(`Malformed armored publication signature: ${file}`);
  const lines = body.split(/\r?\n/u);
  const checksum = lines.at(-1);
  if (checksum?.startsWith('=')) {
    if (!/^=[A-Za-z0-9+/]{4}$/u.test(checksum))
      throw new Error(`Malformed armored publication signature: ${file}`);
    lines.pop();
  }
  const encoded = lines.join('');
  if (
    encoded.length === 0 ||
    lines.some((line) => line.length === 0) ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)
  )
    throw new Error(`Malformed armored publication signature: ${file}`);
  return [
    ...inspect(text),
    ...inspectBinaryStrings(Buffer.from(encoded, 'base64'), inspect),
  ];
}

/** The rule a Git tree names a file by when its bytes are neither text nor a format it reads. */
export const UNREADABLE_BINARY_RULE = 'binary bytes the scanner cannot read';

/**
 * Format decoding supplements the raw scan.
 *
 * A file is text by its bytes, not by its name: UTF-16 by its byte order mark, and any other file
 * without a NUL byte as UTF-8, so a language the repository never used before is read without a
 * list to extend. A file with a NUL byte is binary: a known format has its strings read, and any
 * other is never passed over. A surface that ships refuses it (`unknownBinary: 'refuse'`); a Git
 * tree names it as a finding (`unknownBinary` answers it), which an exemption at the file excuses
 * with its reason when the file is a binary on purpose.
 */
export function inspectPublicationBytes(
  file: string,
  bytes: Uint8Array,
  inspect: InspectText,
  unknownBinary: 'refuse' | ((file: string) => PublicationPrivacyFinding),
): PublicationPrivacyFinding[] {
  if (isKnownBinary(file, bytes))
    return distinctFindings(inspectBinaryStrings(bytes, inspect));
  const utf16 = utf16Text(file, bytes);
  if (utf16 !== null) return distinctFindings(inspect(utf16));
  if (bytes.includes(0)) {
    if (unknownBinary !== 'refuse') return [unknownBinary(file)];
    throw new Error(`Publication surface has no declared scanner for: ${file}`);
  }
  const signature =
    Buffer.from(bytes.subarray(0, 29)).toString('ascii') ===
    '-----BEGIN PGP SIGNATURE-----';
  const text = strictText(file, bytes);
  const findings = signature
    ? inspectSignature(file, text, inspect)
    : [
        ...inspect(text),
        ...(JSONC_FILE.test(file)
          ? inspectJsonc(file, text, inspect)
          : JSON_FILE.test(file)
            ? inspectJson(file, text, inspect)
            : []),
      ];
  return distinctFindings(findings);
}

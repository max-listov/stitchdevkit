/*
 * Pure unpadded base64url encoder/decoder operating on Uint8Array only.
 * Browser-safe: zero `node:*` or `Buffer` dependencies.
 */

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_DECODE = new Map<string, number>();
for (let index = 0; index < BASE64URL_ALPHABET.length; index += 1) {
  const char = BASE64URL_ALPHABET[index];
  if (char !== undefined) BASE64URL_DECODE.set(char, index);
}

/** Encode arbitrary bytes into an unpadded RFC 4648 base64url string. */
export function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1] ?? 0;
    const c = bytes[index + 2] ?? 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64URL_ALPHABET[(triple >> 18) & 0x3f] ?? '';
    out += BASE64URL_ALPHABET[(triple >> 12) & 0x3f] ?? '';
    if (index + 1 < bytes.length) {
      out += BASE64URL_ALPHABET[(triple >> 6) & 0x3f] ?? '';
    }
    if (index + 2 < bytes.length) {
      out += BASE64URL_ALPHABET[triple & 0x3f] ?? '';
    }
  }
  return out;
}

/** Decode an unpadded RFC 4648 base64url string, returning `null` on invalid characters or length. */
export function decodeBase64Url(encoded: string): Uint8Array | null {
  if (encoded.length === 0 || encoded.length % 4 === 1) return null;
  const output: number[] = [];
  for (let index = 0; index < encoded.length; index += 4) {
    const c0 = BASE64URL_DECODE.get(encoded[index] ?? '');
    const c1 = BASE64URL_DECODE.get(encoded[index + 1] ?? '');
    if (c0 === undefined || c1 === undefined) return null;
    const c2Char = encoded[index + 2];
    const c3Char = encoded[index + 3];
    const c2 = c2Char === undefined ? 0 : BASE64URL_DECODE.get(c2Char);
    const c3 = c3Char === undefined ? 0 : BASE64URL_DECODE.get(c3Char);
    if (c2 === undefined || c3 === undefined) return null;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    output.push((triple >> 16) & 0xff);
    if (c2Char !== undefined) output.push((triple >> 8) & 0xff);
    if (c3Char !== undefined) output.push(triple & 0xff);
  }
  return new Uint8Array(output);
}

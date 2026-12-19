import { z } from 'zod';
import { canonicalDigestPure } from '../../../../src/canonical-digest-pure.ts';

/*
 * Stateless target log cursor (`node-target-log-read`).
 *
 * Format: `tl1_<base64url(JSON)>` carrying the raw journald `__CURSOR` (`c`) and a 24-hex binding
 * digest (`b`) derived from `{ unit, namespace }`. Because the binding travels in the cursor,
 * restarting the node read service never invalidates a cursor, while rebinding a role to a
 * different systemd unit or log namespace is detected explicitly as `gap: unit-rebound`.
 *
 * Pure browser-safe module: uses Web TextEncoder/TextDecoder and pure SHA-256 only (zero `node:*`).
 */

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_DECODE = new Map<string, number>();
for (let index = 0; index < BASE64URL_ALPHABET.length; index += 1) {
  const char = BASE64URL_ALPHABET[index];
  if (char !== undefined) BASE64URL_DECODE.set(char, index);
}

function encodeBase64Url(bytes: Uint8Array): string {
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

function decodeBase64Url(encoded: string): Uint8Array | null {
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

export const TARGET_LOG_CURSOR_PATTERN = /^tl1_[A-Za-z0-9_-]{8,1024}$/;
export const NodeTargetLogCursorSchema = z.string().regex(TARGET_LOG_CURSOR_PATTERN);
export type NodeTargetLogCursor = z.infer<typeof NodeTargetLogCursorSchema>;

const CursorPayloadSchema = z.strictObject({
  c: z.string().min(1).max(768),
  b: z.string().regex(/^[0-9a-f]{24}$/),
});

export interface TargetLogBinding {
  readonly unit: string;
  readonly namespace: string | null;
}

export interface ParsedTargetLogCursor {
  readonly journalCursor: string;
  readonly bindingDigest: string;
}

const BINDING_DIGESTS_KEPT = 64;
const bindingDigests = new Map<string, string>();

/**
 * The binding's digest, remembered per binding: every line of a page carries it, and hashing the
 * same binding once per line was most of what a 200-line read cost the node's resident reader.
 */
export function targetLogBindingDigest(binding: TargetLogBinding): string {
  const key = `${binding.unit}\0${binding.namespace ?? ''}\0${binding.namespace === null ? 0 : 1}`;
  const known = bindingDigests.get(key);
  if (known !== undefined) return known;
  const digest = canonicalDigestPure({
    unit: binding.unit,
    namespace: binding.namespace,
  }).slice(0, 24);
  if (bindingDigests.size >= BINDING_DIGESTS_KEPT) bindingDigests.clear();
  bindingDigests.set(key, digest);
  return digest;
}

export function encodeTargetLogCursor(
  journalCursor: string,
  binding: TargetLogBinding,
): NodeTargetLogCursor {
  const payload = CursorPayloadSchema.parse({
    c: journalCursor,
    b: targetLogBindingDigest(binding),
  });
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const encoded = `tl1_${encodeBase64Url(bytes)}`;
  return NodeTargetLogCursorSchema.parse(encoded);
}

export function decodeTargetLogCursor(raw: string): ParsedTargetLogCursor | null {
  if (!TARGET_LOG_CURSOR_PATTERN.test(raw)) return null;
  const decoded = decodeBase64Url(raw.slice(4));
  if (decoded === null) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded));
  } catch {
    // tolerates: malformed cursor bytes return null so the reader classifies it as invalid/cursor-lost.
    return null;
  }
  const parsed = CursorPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  return { journalCursor: parsed.data.c, bindingDigest: parsed.data.b };
}

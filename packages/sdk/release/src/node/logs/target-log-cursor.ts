import { z } from 'zod';
import { decodeBase64Url, encodeBase64Url } from '../../../../src/base64url-pure.ts';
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

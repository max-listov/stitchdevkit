import { z } from 'zod';
import { decodeBase64Url, encodeBase64Url } from '../../../../src/base64url-pure.ts';

/*
 * Stateless L7 route request log cursor (`node-route-logs-read`).
 *
 * Format: `rl1_<base64url(JSON)>` carrying optional switch ring position (`sw: { e, s }`) and
 * per-nginx-source inode/offset bookmarks (`ng: { <sourceKey>: { i, o } }`).
 *
 * Pure browser-safe module: uses Web TextEncoder/TextDecoder only (zero `node:*`).
 */

export const ROUTE_LOGS_CURSOR_PATTERN = /^rl1_[A-Za-z0-9_-]{4,1024}$/;
export const NodeRouteLogsCursorSchema = z.string().regex(ROUTE_LOGS_CURSOR_PATTERN);
export type NodeRouteLogsCursor = z.infer<typeof NodeRouteLogsCursorSchema>;

const SwitchCursorPayloadSchema = z.strictObject({
  e: z.string().min(1).max(64),
  s: z.number().int().nonnegative(),
});

const NginxFileCursorPayloadSchema = z.strictObject({
  i: z.string().min(1).max(64),
  o: z.number().int().nonnegative(),
});

const RouteLogsCursorPayloadSchema = z
  .strictObject({
    sw: SwitchCursorPayloadSchema.optional(),
    ng: z.record(z.string().min(1).max(32), NginxFileCursorPayloadSchema).optional(),
  })
  .refine((value) => value.sw !== undefined || value.ng !== undefined, {
    message: 'route logs cursor must carry switch or nginx position',
  });

export interface ParsedRouteLogsCursor {
  readonly switchPos?: {
    readonly epoch: string;
    readonly seq: number;
  };
  readonly nginxPos?: Readonly<
    Record<string, { readonly inode: string; readonly offset: number }>
  >;
}

/** Encode a stateless `rl1_` route-log cursor; returns `null` if it exceeds the 1024-char wire cap. */
export function encodeRouteLogsCursor(
  cursor: ParsedRouteLogsCursor,
): NodeRouteLogsCursor | null {
  const nginxEntries = cursor.nginxPos
    ? Object.entries(cursor.nginxPos).sort(([left], [right]) => left.localeCompare(right))
    : [];
  const payload = {
    ...(cursor.switchPos !== undefined
      ? { sw: { e: cursor.switchPos.epoch, s: cursor.switchPos.seq } }
      : {}),
    ...(nginxEntries.length > 0
      ? {
          ng: Object.fromEntries(
            nginxEntries.map(([key, pos]) => [key, { i: pos.inode, o: pos.offset }]),
          ),
        }
      : {}),
  };
  const checked = RouteLogsCursorPayloadSchema.safeParse(payload);
  if (!checked.success) return null;
  const encoded = `rl1_${encodeBase64Url(new TextEncoder().encode(JSON.stringify(checked.data)))}`;
  const valid = NodeRouteLogsCursorSchema.safeParse(encoded);
  return valid.success ? valid.data : null;
}

/** Decode and validate an `rl1_` route-log cursor, returning `null` on malformed input. */
export function decodeRouteLogsCursor(raw: string): ParsedRouteLogsCursor | null {
  if (!ROUTE_LOGS_CURSOR_PATTERN.test(raw)) return null;
  const bytes = decodeBase64Url(raw.slice(4));
  if (bytes === null) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // tolerates: malformed cursor bytes return null so the reader reports an explicit gap/invalid cursor.
    return null;
  }
  const parsed = RouteLogsCursorPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  return {
    ...(parsed.data.sw !== undefined
      ? { switchPos: { epoch: parsed.data.sw.e, seq: parsed.data.sw.s } }
      : {}),
    ...(parsed.data.ng !== undefined
      ? {
          nginxPos: Object.fromEntries(
            Object.entries(parsed.data.ng).map(([key, value]) => [
              key,
              { inode: value.i, offset: value.o },
            ]),
          ),
        }
      : {}),
  };
}

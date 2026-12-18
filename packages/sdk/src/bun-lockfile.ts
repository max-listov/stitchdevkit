import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { z } from 'zod';
import { PackageSectionsSchema } from './consumer-update/schemas.ts';

/** The largest `bun.lock` a reader takes into memory. */
export const BUN_LOCKFILE_MAX_BYTES = 32 * 1024 * 1024;

const BunLockWorkspaceEntrySchema = PackageSectionsSchema.extend({
  name: z.string().optional(),
  version: z.string().optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  optionalPeers: z.array(z.string()).optional(),
});

/** The part of Bun's text lockfile its readers rely on: workspaces and the resolved packages. */
const BunLockSchema = z.object({
  lockfileVersion: z.number().int().nonnegative(),
  workspaces: z.record(z.string(), BunLockWorkspaceEntrySchema),
  packages: z.record(z.string(), z.array(z.unknown())),
});
export type BunLock = z.infer<typeof BunLockSchema>;

type BunLockParse =
  | { ok: true; lock: BunLock }
  | { ok: false; reason: 'syntax'; errors: number }
  | { ok: false; reason: 'shape' };

/** Parse the text of a `bun.lock` (JSON with trailing commas) into its known shape. */
export function parseBunLockText(text: string): BunLockParse {
  const errors: ParseError[] = [];
  const raw: unknown = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) return { ok: false, reason: 'syntax', errors: errors.length };
  const parsed = BunLockSchema.safeParse(raw);
  return parsed.success
    ? { ok: true, lock: parsed.data }
    : { ok: false, reason: 'shape' };
}

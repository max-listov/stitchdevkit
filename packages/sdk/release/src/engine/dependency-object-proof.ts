import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { orNullWhenAbsent, readdirOrEmpty } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

/**
 * What a content-store object looked like when its bytes were last proven.
 *
 * It keys on what changes when the content does: size, mode and mtime on the same inode. A write
 * moves mtime; a chmod moves mode; a truncation moves size. A status change is not a content change
 * — every `link` and `unlink` moves an inode's ctime, and this store works by linking each object
 * into every release that holds it and unlinking it as old releases are collected — so ctime is not
 * part of it. What it does not see is someone resetting mtime by hand after writing into a store
 * object, which is an owner of the store forging its own evidence rather than a fault it can be
 * protected from.
 */
export const ObjectFingerprintSchema = z.strictObject({
  dev: z.string().regex(/^\d+$/),
  ino: z.string().regex(/^\d+$/),
  size: z.string().regex(/^\d+$/),
  mode: z.number().int().nonnegative(),
  mtimeNs: z.string().regex(/^\d+$/),
});
export type ObjectFingerprint = z.infer<typeof ObjectFingerprintSchema>;

export async function objectFingerprint(target: string): Promise<ObjectFingerprint> {
  const metadata = await stat(target, { bigint: true });
  if (!metadata.isFile()) throw new Error('dependency-content-object-not-regular');
  return {
    dev: metadata.dev.toString(),
    ino: metadata.ino.toString(),
    size: metadata.size.toString(),
    mode: Number(metadata.mode & 0o7777n),
    mtimeNs: metadata.mtimeNs.toString(),
  };
}

export function sameFingerprint(
  left: ObjectFingerprint | null | undefined,
  right: ObjectFingerprint | null | undefined,
): boolean {
  if (!left || !right) return false;
  return canonicalJson(left) === canonicalJson(right);
}

const ProvenEntriesSchema = z.object({
  entries: z.array(
    z.object({
      objectId: Sha256HexSchema,
      objectFingerprint: ObjectFingerprintSchema.nullable().default(null),
    }),
  ),
});

/**
 * Objects whose bytes an earlier release already hashed, keyed by object id.
 *
 * A release that cannot reuse a whole proof still shares almost every object
 * with the release before it, and publication used to read each of those again
 * to check it was not corrupt: 1.3 GB re-read on a 72 thousand file tree, 30 to
 * 39 seconds of every release at the consumers that measured it. An object whose
 * fingerprint still matches the one recorded after it was last proven carries
 * that proof forward; anything else is hashed as before.
 *
 * Only the newest manifest is read. It is the release most likely to share the
 * candidate's dependencies, and reading more would spend on parsing what a miss
 * spends on hashing.
 */
export async function provenObjects(input: {
  refs: string;
  excludeSha: string;
}): Promise<Map<string, ObjectFingerprint>> {
  const proven = new Map<string, ObjectFingerprint>();
  const names: string[] = await readdirOrEmpty(input.refs);
  const candidates = await Promise.all(
    names
      .filter((name) => /^[0-9a-f]{40}\.json\.gz$/u.test(name))
      .filter((name) => !name.startsWith(input.excludeSha))
      .map(async (name) => {
        const file = path.join(input.refs, name);
        const metadata = await orNullWhenAbsent(() => stat(file));
        return metadata ? { file, mtimeMs: metadata.mtimeMs } : null;
      }),
  );
  const newest = candidates
    .filter((candidate) => candidate !== null)
    .sort((left, right) => right.mtimeMs - left.mtimeMs)[0];
  if (!newest) return proven;
  const raw = await orNullWhenAbsent(() => readFile(newest.file));
  if (raw === null) return proven;
  const text = gunzipSync(raw).toString('utf8');
  const parsed = ProvenEntriesSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return proven;
  for (const entry of parsed.data.entries) {
    if (entry.objectFingerprint) proven.set(entry.objectId, entry.objectFingerprint);
  }
  return proven;
}

import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest, sha256Hex } from '../../../../src/canonical-json.ts';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';

export const ForeignConfigFingerprintSchema = z.strictObject({
  schema: z.literal('foreign-config-fingerprint/v1'),
  files: z.array(z.strictObject({ file: z.string(), sha256: Sha256HexSchema })),
  sha256: Sha256HexSchema,
});
export type ForeignConfigFingerprint = z.infer<typeof ForeignConfigFingerprintSchema>;

/**
 * Everything in the effective tree that is not ours, hashed per file.
 *
 * The acceptance this replaces asked for something nginx cannot do: `reload`
 * rereads the whole tree by definition, and no fragment can opt out of that.
 * What is achievable, and what is done here, is to notice that somebody else's
 * part of the tree moved since we last looked and to refuse *before* the reload,
 * naming the files that moved. We do not apply a stranger's edit silently; we
 * stop and say whose it was.
 */
export function foreignConfigFingerprint(
  effectiveText: string,
  includeRoot: string,
  /**
   * Paths a renewer legitimately moves under us. They are left out of the
   * fingerprint so that a certificate renewal does not read as a stranger
   * editing the tree; everything else outside the include root still does.
   */
  expectedToChange: readonly string[] = [],
): ForeignConfigFingerprint {
  const sections = [...effectiveText.matchAll(/^# configuration file (.+):$/gm)];
  const files: Array<{ file: string; sha256: string }> = [];
  for (const [index, match] of sections.entries()) {
    const file = match[1]?.trim();
    if (!file || match.index === undefined) continue;
    const start = match.index + match[0].length;
    const next = sections[index + 1];
    const end = next?.index ?? effectiveText.length;
    const resolved = path.resolve(file);
    const owned = (root: string) =>
      resolved === path.resolve(root) ||
      resolved.startsWith(`${path.resolve(root)}${path.sep}`);
    if (owned(includeRoot) || expectedToChange.some(owned)) continue;
    files.push({
      file,
      /*
       * Without the blank end: the last section of the text loses its own, and which one is last
       * changes when our only fragment leaves the tree.
       */
      sha256: sha256Hex(effectiveText.slice(start, end).trimEnd()),
    });
  }
  files.sort((left, right) => left.file.localeCompare(right.file));
  return ForeignConfigFingerprintSchema.parse({
    schema: 'foreign-config-fingerprint/v1',
    files,
    sha256: canonicalDigest(files),
  });
}

/** Name what moved, so the refusal is actionable rather than merely correct. */
export function describeForeignChange(
  before: ForeignConfigFingerprint,
  after: ForeignConfigFingerprint,
): string[] {
  const previous = new Map(before.files.map((entry) => [entry.file, entry.sha256]));
  const current = new Map(after.files.map((entry) => [entry.file, entry.sha256]));
  const changed: string[] = [];
  for (const [file, sha256] of current) {
    const was = previous.get(file);
    if (was === undefined) changed.push(`added ${file}`);
    else if (was !== sha256) changed.push(`changed ${file}`);
  }
  for (const file of previous.keys()) {
    if (!current.has(file)) changed.push(`removed ${file}`);
  }
  return changed.sort();
}

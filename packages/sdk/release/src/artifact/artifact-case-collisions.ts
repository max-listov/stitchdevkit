import { randomUUID } from 'node:crypto';
import { rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';

/**
 * Whether two names that differ only by case are one file here, asked of the filesystem itself.
 *
 * APFS and HFS+ are case-insensitive by default and can be formatted otherwise, and a Linux
 * filesystem can be made insensitive per directory, so the operating system's name answers
 * nothing: a file is written under one spelling and looked up under the other.
 */
export async function directoryIsCaseInsensitive(directory: string): Promise<boolean> {
  const name = `.DevKit-Case-Probe-${randomUUID()}`;
  const written = path.join(directory, name);
  await writeFile(written, '');
  try {
    await stat(path.join(directory, name.toLowerCase()));
    return true;
  } catch (error) {
    /* Only an absent other spelling answers "sensitive"; any other failure is not an answer. */
    if (isMissing(error)) return false;
    throw error;
  } finally {
    await rm(written, { force: true });
  }
}

/**
 * The manifest paths that are one name to a case-insensitive filesystem, in groups. APFS also
 * treats the composed and decomposed spellings of a character as one name, so the fold
 * normalizes before it lowers.
 */
export function caseCollisions(paths: readonly string[]): string[][] {
  const byFolded = new Map<string, string[]>();
  for (const file of paths) {
    const folded = file.normalize('NFD').toLowerCase();
    byFolded.set(folded, [...(byFolded.get(folded) ?? []), file]);
  }
  return [...byFolded.values()].filter((group) => group.length > 1);
}

/**
 * Refuse an artifact whose paths collide under case or Unicode folding when the host directory
 * stores those spellings as one file.
 */
export async function checkArtifactCaseCollisions(input: {
  paths: readonly string[];
  directory: string;
  caseInsensitive?: ((directory: string) => Promise<boolean>) | undefined;
}): Promise<{ reason: 'case-colliding-paths'; detail: string } | null> {
  const collisions = caseCollisions(input.paths);
  if (collisions.length === 0) return null;
  const probe = input.caseInsensitive ?? directoryIsCaseInsensitive;
  if (!(await probe(input.directory))) return null;
  return {
    reason: 'case-colliding-paths',
    detail: `the artifact holds paths that differ only by case (${collisions.map((group) => group.join(' / ')).join('; ')}), and this host's filesystem stores them as one file; build the artifact without such paths`,
  };
}

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { readReleaseStatus } from './git-porcelain.ts';

export const PREPARED_IGNORED_RELATIVE_PATH = '.release/prepared-ignored.json';

const PreparedIgnoredSchema = z.object({
  schema: z.literal('release-prepared-ignored/v1'),
  entries: z.array(z.string().min(1)),
});

/**
 * What the ignored content of a release was when its preparation ended: `recorded`, `absent`
 * for a release prepared before the engine wrote the inventory, `unreadable` for one that is
 * there and cannot be read.
 */
export type PreparedIgnored =
  | { kind: 'recorded'; entries: ReadonlySet<string> }
  | { kind: 'absent' }
  | { kind: 'unreadable' };

/**
 * Records the ignored entries a prepared release holds, before anything runs from it.
 *
 * Ignored content is what the preparation itself produced — dependencies, build outputs, caches
 * it restored, generated code — and what a running application wrote into the release root. The
 * two are told apart by when they appeared, not by their names: a project's own build writes
 * names no declaration lists (`next-env.d.ts`), and an application writes state under a
 * directory the project ignores (`logs/`). Timestamps cannot tell them either: a restored cache
 * keeps the times of the build that made it, and an application started for verification
 * writes before the release is activated. So the engine records the entries once, at the end of
 * the preparation, and a removal that finds an entry this list does not cover has found content
 * that was written later.
 */
export async function writePreparedIgnoredInventory(releaseRoot: string): Promise<void> {
  const records = await readReleaseStatus(releaseRoot, { ignored: true });
  const entries = records
    .filter((record) => record.status === '!!')
    .map((record) => record.path)
    .sort();
  const target = path.join(releaseRoot, PREPARED_IGNORED_RELATIVE_PATH);
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  await writeFileAtomic(
    target,
    `${JSON.stringify({ schema: 'release-prepared-ignored/v1', entries }, null, 2)}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

export async function readPreparedIgnoredInventory(
  releaseRoot: string,
): Promise<PreparedIgnored> {
  let text: string;
  try {
    text = await readFile(path.join(releaseRoot, PREPARED_IGNORED_RELATIVE_PATH), 'utf8');
  } catch (error) {
    if (isMissing(error)) return { kind: 'absent' };
    return { kind: 'unreadable' };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable' };
  }
  const inventory = PreparedIgnoredSchema.safeParse(parsed);
  return inventory.success
    ? { kind: 'recorded', entries: new Set(inventory.data.entries) }
    : { kind: 'unreadable' };
}

/**
 * Whether an ignored entry is one the preparation produced: the same entry, or a path inside a
 * directory entry it recorded (`dist/` covers `dist/server.js`).
 */
export function preparedIgnoredCovers(
  entries: ReadonlySet<string>,
  entry: string,
): boolean {
  if (entries.has(entry)) return true;
  for (const recorded of entries)
    if (recorded.endsWith('/') && entry.startsWith(recorded)) return true;
  return false;
}

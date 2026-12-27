import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../../src/exact-mode-file.ts';
import { isMissing, lstatOrNull } from '../../../../src/fs-presence.ts';

/** Where the node keeps its rule, beside the system's own tmpfiles configuration. */
export const SCRATCH_RETENTION_FILE = 'etc/tmpfiles.d/stitchdevkit-scratch.conf';
/** How old an unlocked run directory may get before the system's cleaner removes it. */
const SCRATCH_RETENTION_HOURS = 72;
const SCRATCH_ROOT_PATTERN = /^stitchdevkit-(0|[1-9][0-9]*)$/;

/**
 * The scratch roots this node holds: every `/tmp/stitchdevkit-<uid>` owned by the uid it is named
 * after, and root's own whether or not it exists yet. A directory of that name owned by anyone else
 * is not a root this node made, and nothing is aged in it.
 */
export async function nodeScratchRoots(
  temporary: string,
  stat: typeof lstatOrNull = lstatOrNull,
): Promise<string[]> {
  const entries = await readdir(temporary).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const roots = new Set([path.join(temporary, 'stitchdevkit-0')]);
  for (const entry of entries) {
    const uid = SCRATCH_ROOT_PATTERN.exec(entry)?.[1];
    if (uid === undefined) continue;
    const found = await stat(path.join(temporary, entry));
    if (found?.isDirectory() && !found.isSymbolicLink() && found.uid === Number(uid))
      roots.add(path.join(temporary, entry));
  }
  return [...roots].sort();
}

/**
 * The age rule for run scratch, as `systemd-tmpfiles` reads it.
 *
 * `e` ages the contents of a directory and leaves the directory itself. A living run holds a shared
 * flock on its own directory (`acquireRunScratch`), and the cleaner skips a locked directory, so
 * the rule removes only what dead runs left; the SDK's own sweep removes those sooner, on the next
 * run of the account. The policy of a run's scratch is the package's, so its installer writes the rule.
 */
export function renderScratchRetention(roots: readonly string[]): string {
  return `${[
    '# StitchDevKit run scratch: a live run holds a flock on its directory, which the cleaner skips.',
    ...roots.map((root) => `e ${root} - - - ${SCRATCH_RETENTION_HOURS}h`),
  ].join('\n')}\n`;
}

/** Writes the rule under the target root; the system's `systemd-tmpfiles-clean.timer` applies it. */
export async function installScratchRetention(input: {
  targetRoot: string;
  temporary?: string;
}): Promise<string> {
  const file = path.join(input.targetRoot, SCRATCH_RETENTION_FILE);
  const roots = await nodeScratchRoots(
    input.temporary ?? path.join(input.targetRoot, 'tmp'),
  );
  /* The rule names the paths the system sees, under its own `/tmp`, not the staged root's. */
  const systemRoots = roots.map((root) => `/tmp/${path.basename(root)}`);
  await mkdirExactMode(path.dirname(file), { mode: 0o755, recursive: true });
  await writeFileExactMode(file, renderScratchRetention(systemRoots), { mode: 0o644 });
  return file;
}

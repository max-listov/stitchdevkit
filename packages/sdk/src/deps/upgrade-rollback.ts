import { rm, stat } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';

/**
 * All or nothing for `devkit-deps upgrade`: the bytes of every manifest and lockfile before the
 * first write, and putting back after a failure exactly the files that changed. A file the upgrade
 * did not change is left as it is: writing it again replaces it, and when that write fails the
 * operator is told to compare files that never moved. Every changed file is tried, so one that
 * cannot be written back does not leave the files after it as the upgrade wrote them.
 */

/** The bytes and mode of a file before the upgrade, or `null` bytes when there was none. */
export interface FileBefore {
  readonly file: string;
  readonly bytes: Uint8Array | null;
  readonly mode: number;
}

export const LOCKFILES: readonly string[] = ['bun.lock', 'bun.lockb'];

export async function fileBefore(file: string): Promise<FileBefore> {
  const handle = Bun.file(file);
  if (!(await handle.exists())) return { file, bytes: null, mode: 0o644 };
  return {
    file,
    bytes: new Uint8Array(await handle.arrayBuffer()),
    mode: (await stat(file)).mode & 0o777,
  };
}

/** Whether the file is still what `before` recorded: the same bytes and mode, or still absent. */
async function unchanged(before: FileBefore): Promise<boolean> {
  const now = await fileBefore(before.file);
  if (before.bytes === null || now.bytes === null) return before.bytes === now.bytes;
  return now.mode === before.mode && Buffer.from(now.bytes).equals(before.bytes);
}

export interface RestoredFiles {
  readonly restored: readonly string[];
  readonly failed: readonly { readonly file: string; readonly cause: unknown }[];
}

/** Put back every file that changed; each one is tried, and the ones that could not be are returned. */
export async function restoreChangedFiles(
  before: readonly FileBefore[],
): Promise<RestoredFiles> {
  const restored: string[] = [];
  const failed: { file: string; cause: unknown }[] = [];
  for (const entry of before) {
    try {
      if (await unchanged(entry)) continue;
      if (entry.bytes === null) await rm(entry.file, { force: true });
      else await writeFileAtomic(entry.file, entry.bytes, { mode: entry.mode || 0o644 });
      restored.push(entry.file);
    } catch (cause) {
      failed.push({ file: entry.file, cause });
    }
  }
  return { restored, failed };
}

/** What was put back, as the end of a sentence: `none` says it when nothing had changed. */
const backNote = (restored: readonly string[], none: string) =>
  restored.length === 0
    ? none
    : restored.length === 1
      ? `${restored[0]} is back to its bytes before it`
      : `${restored.join(', ')} are back to their bytes before it`;

/** A failure after the manifests began to be written, with every changed file already put back. */
export class DepsUpgradeRolledBack extends Error {
  readonly code = 'deps-upgrade-rolled-back';
  constructor(restored: readonly string[], cause: unknown) {
    super(
      `deps-upgrade-rolled-back: the upgrade failed after it began writing the manifests, and ${backNote(
        restored,
        'no manifest or lockfile had changed',
      )}; node_modules may hold what the failed install left: run bun install to settle it`,
      { cause },
    );
    this.name = 'DepsUpgradeRolledBack';
  }
}

/** A failure after the manifests began to be written, where some changed files could not be put back. */
export class DepsUpgradeRestoreFailed extends AggregateError {
  readonly code = 'deps-upgrade-restore-failed';
  constructor(outcome: RestoredFiles, cause: unknown) {
    super(
      [cause, ...outcome.failed.map((entry) => entry.cause)],
      `deps-upgrade-restore-failed: the upgrade failed after it began writing the manifests, and ${outcome.failed
        .map((entry) => entry.file)
        .join(
          ', ',
        )} could not be put back and hold what the upgrade wrote; ${backNote(outcome.restored, 'no other manifest or lockfile had changed')}`,
      { cause },
    );
    this.name = 'DepsUpgradeRestoreFailed';
  }
}

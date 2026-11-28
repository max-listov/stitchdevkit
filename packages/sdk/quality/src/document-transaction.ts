import { mkdtemp, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { type ExclusiveLock, withExclusiveLock } from 'stitchkit/files';
import { sha256Hex } from '../../src/canonical-json.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { assertTaskWaitingOnDocument } from './task-waiting-on-write.ts';

/** A valid document basename must not become an invalid lock basename. */
export function documentLockPath(real: string): string {
  const digest = sha256Hex(real);
  return path.join(path.dirname(real), `.document-${digest}.lock`);
}

/** All whole-document publishers use this lock, including inspected repair proposals. */
export function withDocumentLock<T>(
  real: string,
  action: (lock: ExclusiveLock) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withExclusiveLock(documentLockPath(real), action, {
    label: `document write: ${real}`,
    timeoutMs: 60_000,
    ownerlessGraceMs: null,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * One canonical target, one read/admit/transform/publish transaction, including
 * independent CLI processes. The family lock owns recovery of a dead writer;
 * age alone never grants access. Its sidecar is removed on ordinary completion.
 */
export async function rewriteDocument<T>(
  input: { file: string; signal?: AbortSignal },
  transform: (document: { real: string; source: string }) => Promise<{
    source: string;
    result: T;
  }>,
): Promise<T> {
  const target = await stat(input.file)
    .then(() => path.resolve(input.file))
    .catch(() => {
      throw new Error(`no-such-document: ${input.file}`);
    });
  const real = await realpath(target);
  return withDocumentLock(
    real,
    async (lock) => {
      const source = await readFile(real, 'utf8');
      assertTaskWaitingOnDocument(source, input.file);
      const next = await transform({ real, source });
      assertTaskWaitingOnDocument(next.source, input.file);
      const attributes = await stat(real);
      // An owned sibling directory bounds the name and makes every cleanup ours,
      // even if creating or writing the temporary content fails.
      const temporaryRoot = await mkdtemp(path.join(path.dirname(real), '.document-'));
      const temporary = path.join(temporaryRoot, 'content');
      try {
        await writeFileExactMode(temporary, next.source, {
          mode: attributes.mode & 0o777,
          flag: 'wx',
        });
        await lock.assertHeld();
        await rename(temporary, real);
      } finally {
        await rm(temporaryRoot, { recursive: true, force: true });
      }
      return next.result;
    },
    input.signal,
  );
}

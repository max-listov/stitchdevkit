import { lstat, mkdtemp, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { withDocumentLock } from './document-transaction.ts';
import { assertTaskWaitingOnDocument } from './task-waiting-on-write.ts';

/** Refuse stale proposals and symlinks; publish complete bytes with the original mode. */
export async function replaceInspectedBacklogFile(input: {
  root: string;
  file: string;
  original: string;
  contents: string;
}): Promise<void> {
  assertTaskWaitingOnDocument(input.original, input.file);
  assertTaskWaitingOnDocument(input.contents, input.file);
  const root = await realpath(input.root);
  const target = path.resolve(root, input.file);
  const relative = path.relative(root, target);
  if (
    !relative ||
    relative.startsWith(`..${path.sep}`) ||
    relative === '..' ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`backlog-repair-path-outside-root: ${input.file}`);
  }
  if ((await realpath(target)) !== target) {
    throw new Error(`backlog-repair-symlink-refused: ${input.file}`);
  }
  await withDocumentLock(target, async (lock) => {
    const before = await lstat(target);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error(`backlog-repair-regular-file-required: ${input.file}`);
    }
    const assertUnchanged = async () => {
      const current = await lstat(target);
      if (
        current.ino !== before.ino ||
        current.dev !== before.dev ||
        current.mode !== before.mode ||
        current.mtimeMs !== before.mtimeMs ||
        current.ctimeMs !== before.ctimeMs ||
        (await realpath(target)) !== target ||
        (await readFile(target, 'utf8')) !== input.original
      ) {
        throw new Error(`backlog-repair-source-changed: ${input.file}`);
      }
    };
    await assertUnchanged();
    const temporaryRoot = await mkdtemp(path.join(path.dirname(target), '.repair-'));
    const temporary = path.join(temporaryRoot, 'content');
    try {
      const handle = await open(temporary, 'wx', before.mode);
      try {
        await handle.writeFile(input.contents);
        await handle.chmod(before.mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await assertUnchanged();
      await lock.assertHeld();
      await rename(temporary, target);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
}

import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { withOrderedHeader } from './document-header-order.ts';
import { publishDocument, withDocumentLock } from './document-lock.ts';
import { assertTaskWaitingOnDocument } from './task-waiting-on-write.ts';

/**
 * One canonical target, one read/admit/transform/publish transaction, including
 * independent CLI processes. What is written has its header in the one order, whoever wrote it before.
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
      const text = withOrderedHeader(next.source) ?? next.source;
      assertTaskWaitingOnDocument(text, input.file);
      const attributes = await stat(real);
      await publishDocument(real, attributes, async (staged) => {
        await writeFileExactMode(staged, text, {
          mode: attributes.mode & 0o777,
          flag: 'wx',
        });
        await lock.assertHeld();
      });
      return next.result;
    },
    input.signal,
  );
}

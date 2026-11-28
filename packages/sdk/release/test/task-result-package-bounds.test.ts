import { expect, test } from 'bun:test';
import { mkdir, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { readTaskResultPackageFile } from '../src/task-result/task-result-package.ts';

const tempRoot = temporaryRoots();

/** The member ceiling in `readTaskResultPackageFile` is 16 MiB; this member is one byte past it. */
const OVER_MEMBER_CEILING_BYTES = 16 * 1024 * 1024 + 1;

async function archive(): Promise<string> {
  const root = await tempRoot('task-result-bounds-');
  await mkdir(path.join(root, 'package'));
  await writeFile(path.join(root, 'package/small.txt'), 'small member');
  await writeFile(path.join(root, 'package/big.bin'), '');
  await truncate(path.join(root, 'package/big.bin'), OVER_MEMBER_CEILING_BYTES);
  const file = path.join(root, 'result.tar');
  await runStageCommand({
    command: 'tar',
    args: ['-cf', file, '-C', root, 'package/small.txt', 'package/big.bin'],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return file;
}

test('a member within the ceiling is read, and one past it is refused rather than read partially', async () => {
  const file = await archive();
  expect((await readTaskResultPackageFile(file, 'small.txt')).toString('utf8')).toBe(
    'small member',
  );
  await expect(readTaskResultPackageFile(file, 'big.bin')).rejects.toThrow(
    'task-result-package-member-budget',
  );
});

test('an archive tar cannot read is refused as unreadable', async () => {
  const root = await tempRoot('task-result-bounds-');
  const file = path.join(root, 'broken.tar');
  await writeFile(file, 'not a tar archive'.repeat(100));
  await expect(readTaskResultPackageFile(file, 'small.txt')).rejects.toThrow(
    'task-result-archive-unreadable',
  );
});

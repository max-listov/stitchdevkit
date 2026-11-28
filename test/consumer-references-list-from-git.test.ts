import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runFiniteCommand } from '../packages/sdk/src/command.ts';
import { candidateReader } from '../packages/sdk/src/consumer-update/consumer-tree.ts';
import { createStaleVersionReferenceFinder } from '../packages/sdk/src/consumer-update/stale-references.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const ARCHIVE = 'stitchdevkit-0.2.20.tgz';

/**
 * The scan reads what Git keeps or would keep, so a consumer's ignored directory — a release
 * store, a cache, gigabytes of media — is never enumerated, asked about or read, however large
 * it is. Before, every file of the tree was walked and handed to `git check-ignore` in batches,
 * and an update of a consumer with a large ignored directory ran into the scan's deadline.
 */
test('a consumer scan lists its files from Git and never touches an ignored directory', async () => {
  const root = await tempRoot('references-from-git-');
  const line = `  'vendor/stitchdevkit/${ARCHIVE}',\n`;
  await requireProcess(['git', 'init', '-q'], root);
  await writeFile(path.join(root, '.gitignore'), 'var/\n');
  await mkdir(path.join(root, 'var/store'), { recursive: true });
  for (let index = 0; index < 200; index += 1)
    await writeFile(path.join(root, 'var/store', `${index}.txt`), line);
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await mkdir(path.join(root, 'vendor/stitchdevkit'), { recursive: true });
  await writeFile(path.join(root, 'scripts/release/tracked.ts'), line);
  await writeFile(path.join(root, 'vendor/stitchdevkit/notes.md'), line);
  await requireProcess(['git', 'add', '.'], root);
  await writeFile(path.join(root, 'scripts/release/untracked.ts'), line);
  /* Links are not files the consumer keeps: neither the one to a file nor the one to a directory. */
  await symlink('tracked.ts', path.join(root, 'scripts/release/link.ts'));
  await symlink('../var', path.join(root, 'scripts/linked-store'));
  /* A repository inside the tree is walked: its own Git, and its configuration, never run. */
  const nested = path.join(root, 'tools/nested');
  await mkdir(path.join(nested, 'cache'), { recursive: true });
  await requireProcess(['git', 'init', '-q'], nested);
  await writeFile(path.join(nested, '.gitignore'), 'cache/\n');
  await writeFile(path.join(nested, 'pin.ts'), line);
  await writeFile(path.join(nested, 'cache/pin.ts'), line);
  await requireProcess(
    ['git', 'config', 'core.fsmonitor', 'touch ran-fsmonitor'],
    nested,
  );
  /* More candidates than are read at once, so a full batch is read and the remainder after it. */
  await mkdir(path.join(root, 'docs'), { recursive: true });
  for (let index = 0; index < 40; index += 1)
    await writeFile(path.join(root, 'docs', `${index}.md`), 'nothing pinned\n');

  const commands: string[][] = [];
  const read: string[] = [];
  const find = createStaleVersionReferenceFinder(
    {
      ...candidateReader,
      async text(file) {
        read.push(path.relative(root, file));
        return readFile(file, 'utf8');
      },
    },
    (input) => {
      commands.push([...input.argv]);
      return runFiniteCommand(input);
    },
  );
  /* A root spelled with a trailing separator is the same root. */
  const references = await find({
    consumerRoot: `${root}/`,
    removedFiles: [path.join(root, 'vendor/stitchdevkit', ARCHIVE)],
    ownedFiles: [],
  });

  expect(references.map((reference) => reference.file)).toEqual([
    'scripts/release/tracked.ts',
    'scripts/release/untracked.ts',
    'tools/nested/cache/pin.ts',
    'tools/nested/pin.ts',
  ]);
  expect(commands).toEqual([
    [
      'git',
      '-c',
      'core.fsmonitor=false',
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ],
  ]);
  expect(read.filter((file) => file.startsWith('var/'))).toEqual([]);
  expect(read).not.toContain('vendor/stitchdevkit/notes.md');
  expect(read.filter((file) => file.startsWith('docs/'))).toHaveLength(40);
  expect(await exists(path.join(nested, 'ran-fsmonitor'))).toBe(false);

  /* A removed file at the root names the root, and the root is never a skipped directory. */
  const atRoot = await find({
    consumerRoot: root,
    removedFiles: [path.join(root, ARCHIVE)],
    ownedFiles: [],
  });
  expect(atRoot.map((reference) => reference.file)).toContain(
    'scripts/release/tracked.ts',
  );
});

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    // tolerates: only absence is the answer asked for; any other failure is the test's to see.
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

/** Outside a Git work tree there is nothing to ask, so every file of the directory is read. */
test('a consumer outside Git is walked, and a refusal of Git is not an empty scan', async () => {
  const root = await tempRoot('references-without-git-');
  await mkdir(path.join(root, 'var'), { recursive: true });
  await writeFile(path.join(root, 'var/pin.ts'), `${ARCHIVE}\n`);
  const removedFiles = [path.join(root, 'vendor', ARCHIVE)];
  const walked = await createStaleVersionReferenceFinder()({
    consumerRoot: root,
    removedFiles,
    ownedFiles: [],
  });
  expect(walked.map((reference) => reference.file)).toEqual(['var/pin.ts']);

  const refused = createStaleVersionReferenceFinder(candidateReader, async (input) => ({
    ...(await runFiniteCommand({ ...input, argv: ['git', 'definitely-not-a-command'] })),
  }));
  await expect(
    refused({ consumerRoot: root, removedFiles, ownedFiles: [] }),
  ).rejects.toThrow('git-list-files-failed');
});

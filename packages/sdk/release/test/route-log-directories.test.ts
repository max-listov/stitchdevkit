import { expect, test } from 'bun:test';
import { chmod, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { grantWriterSearch } from '../src/node/route/route-log-directories.ts';

const tempRoot = temporaryRoots();
/** A root every account may search, as the directories above a node's log root are. */
async function searchableRoot(): Promise<string> {
  const root = await tempRoot.under('/tmp', 'devkit-log-writer-search-');
  await chmod(root, 0o755);
  return root;
}
/** An account that owns none of the fixture's directories, as a log writer owns none of its log root. */
const WRITER = 65_534;

/**
 * nginx workers reopen their logs as their own account. A log root only root may enter serves until
 * the first reopen and then leaves the workers writing to the file a rotation renamed.
 */
test('every level of the log root gains search for the writer and nothing else', async () => {
  const root = await searchableRoot();
  const logRoot = path.join(root, 'logs');
  const route = path.join(logRoot, 'route');
  await mkdir(route, { recursive: true });
  await chmod(logRoot, 0o750);
  await chmod(route, 0o750);

  await grantWriterSearch({ file: path.join(route, 'access.log'), logRoot, uid: WRITER });

  expect((await stat(logRoot)).mode & 0o7777).toBe(0o751);
  expect((await stat(route)).mode & 0o7777).toBe(0o751);
  expect((await stat(root)).mode & 0o7777).toBe(0o755);
});

test('a directory above the log root the writer cannot enter is named, not changed', async () => {
  const root = await searchableRoot();
  const machine = path.join(root, 'machine');
  const logRoot = path.join(machine, 'logs');
  await mkdir(logRoot, { recursive: true });
  await chmod(machine, 0o750);

  await expect(
    grantWriterSearch({ file: path.join(logRoot, 'access.log'), logRoot, uid: WRITER }),
  ).rejects.toThrow(`log-parent-not-searchable:${machine}`);
  expect((await stat(machine)).mode & 0o7777).toBe(0o750);
});

test('a log outside the node log root is refused', async () => {
  const root = await tempRoot('route-log-directories-');
  await expect(
    grantWriterSearch({
      file: path.join(root, 'elsewhere', 'access.log'),
      logRoot: path.join(root, 'logs'),
      uid: WRITER,
    }),
  ).rejects.toThrow('outside the node log root');
});

import { expect, spyOn, test } from 'bun:test';
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { replaceInspectedBacklogFile } from '../src/backlog-repair-file.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { documentLockPath } from '../src/document-transaction.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();
const source = '---\ntitle: Original\nupdated: 2026-11-05 12:00 +07:00\n---\nBody.\n';
async function fixture() {
  const root = await tempRoot('document-repair-concurrency-');
  const file = path.join(root, 'task.md');
  await writeFile(file, source);
  await chmod(file, 0o640);
  return { root, file };
}
const append = (file: string) =>
  appendParticipant({
    environment,
    file,
    policy: 'public-source',
    fields: { role: 'edited', harness: 'Codex Desktop', model: 'A' },
  });
const repair = (root: string) =>
  replaceInspectedBacklogFile({
    root,
    file: 'task.md',
    original: source,
    contents: source.replace('Original', 'Repaired'),
  });

test('repair owns the document through rename; queued append reads its committed result', async () => {
  const { root, file } = await fixture();
  const disk = await loadOnDemand(() => import('node:fs/promises'));
  const files = await loadOnDemand(() => import('stitchkit/files'));
  const rename = disk.rename;
  const lock = files.withExclusiveLock;
  let claims = 0;
  let reached = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lockSpy = spyOn(files, 'withExclusiveLock').mockImplementation((...args) => {
    if (args[0] === documentLockPath(file)) claims += 1;
    return lock(...args);
  });
  const renameSpy = spyOn(disk, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(path.dirname(String(from))).startsWith('.repair-')) {
      reached = true;
      await held;
    }
    return rename(from, to);
  });
  const repairing = repair(root);
  let appending: Promise<unknown> | undefined;
  try {
    await untilRead(() => reached, Boolean);
    appending = append(file);
    await untilRead(
      () => claims,
      (n) => n === 2,
    );
    expect(await readFile(file, 'utf8')).toBe(source);
    release();
    await Promise.all([repairing, appending]);
  } finally {
    release();
    await Promise.allSettled([repairing, ...(appending ? [appending] : [])]);
    renameSpy.mockRestore();
    lockSpy.mockRestore();
  }
  const result = await readFile(file, 'utf8');
  expect(result).toContain('title: Repaired');
  expect(result).toContain('model: A');
  expect(result).toEndWith('Body.\n');
  expect((await stat(file)).mode & 0o777).toBe(0o640);
  expect(await readdir(root)).toEqual(['task.md']);
});

test('repair refuses a stale proposal after append and cannot publish over its row', async () => {
  const { root, file } = await fixture();
  await append(file);
  const signed = await readFile(file, 'utf8');
  await expect(repair(root)).rejects.toThrow('backlog-repair-source-changed');
  expect(await readFile(file, 'utf8')).toBe(signed);
  expect(await readdir(root)).toEqual(['task.md']);
});

test('two concurrent inspected proposals admit only the one matching the locked snapshot', async () => {
  const { root, file } = await fixture();
  const results = await Promise.allSettled([repair(root), repair(root)]);
  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  const refused = results.find((result) => result.status === 'rejected');
  expect(String(refused?.reason)).toContain('backlog-repair-source-changed');
  expect(await readFile(file, 'utf8')).toBe(source.replace('Original', 'Repaired'));
  expect(await readdir(root)).toEqual(['task.md']);
});

import { expect, spyOn, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import { commit, git } from '../../../../test/fixtures/git.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { replaceInspectedBacklogFile } from '../src/backlog-repair-file.ts';
import { rewriteDocument } from '../src/document-transaction.ts';

const tempRoot = temporaryRoots();
const source = '---\ntitle: Original\nupdated: 2026-11-05 12:00 +07:00\n---\nBody.\n';
const transaction = path.resolve(import.meta.dir, '../src/document-transaction.ts');

async function repository() {
  const root = await tempRoot('document-lock-git-');
  const docs = path.join(root, 'docs');
  const file = path.join(docs, 'task.md');
  await git(root, 'init', '--quiet');
  await mkdir(docs);
  await writeFile(file, source);
  await git(root, 'add', '--all');
  await commit(root, 'one document');
  /** The path of 0.336 and earlier: a regular file there is a writer of that version. */
  const earlierLock = path.join(docs, `.document-${sha256Hex(file)}.lock`);
  return { root, docs, file, earlierLock };
}

/** What a list of changes shows, and what `git add` of the whole tree would take. */
async function changes(root: string): Promise<string[]> {
  const shown: string[] = [];
  for (const command of [
    ['status', '--porcelain', '--untracked-files=all'],
    ['status', '--porcelain', '--ignored'],
    ['add', '--all', '--dry-run'],
  ]) {
    shown.push(await git(root, ...command));
  }
  return shown.map((text) => text.trim()).filter((text) => text !== '');
}

const append = (file: string, line: string) =>
  rewriteDocument({ file }, async ({ source: before }) => ({
    source: `${before}${line}\n`,
    result: line,
  }));

/** Runs `write`, and asks Git at the moment the finished bytes wait to take the name. */
async function changesBeforePublishing(
  root: string,
  file: string,
  write: () => Promise<unknown>,
) {
  const disk = await loadOnDemand(() => import('node:fs/promises'));
  const rename = disk.rename;
  const seen: string[][] = [];
  const spy = spyOn(disk, 'rename').mockImplementation(async (from, to) => {
    if (to === file) seen.push(await changes(root));
    return rename(from, to);
  });
  try {
    await write();
  } finally {
    spy.mockRestore();
  }
  return seen;
}

test('Git sees nothing beside the document while a writer holds it and before it publishes', async () => {
  const { root, docs, file } = await repository();
  const inside: string[][] = [];
  const seen = await changesBeforePublishing(root, file, () =>
    rewriteDocument({ file }, async ({ source: before }) => {
      inside.push(await changes(root));
      return { source: `${before}written\n`, result: null };
    }),
  );
  expect(inside).toEqual([[]]);
  expect(seen).toEqual([[]]);
  expect(await readdir(docs)).toEqual(['task.md']);
  expect(await git(root, 'status', '--porcelain')).toContain('docs/task.md');
});

test('Git sees nothing beside the document while a repair publishes', async () => {
  const { root, docs, file } = await repository();
  const contents = source.replace('Original', 'Repaired');
  const seen = await changesBeforePublishing(root, file, () =>
    replaceInspectedBacklogFile({
      root,
      file: 'docs/task.md',
      original: source,
      contents,
    }),
  );
  expect(seen).toEqual([[]]);
  expect(await readFile(file, 'utf8')).toBe(contents);
  expect(await readdir(docs)).toEqual(['task.md']);
});

test('a killed writer leaves nothing Git sees, and the next one takes its lock and clears its rest', async () => {
  const { root, docs, file } = await repository();
  const ready = path.join(await tempRoot('document-lock-ready-'), 'ready');
  const child = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `import {spyOn} from 'bun:test';
       import * as disk from 'node:fs/promises';
       import {rewriteDocument} from ${JSON.stringify(transaction)};
       spyOn(disk,'rename').mockImplementation(async()=>{
         await Bun.write(${JSON.stringify(ready)},'before-publishing');
         await Bun.sleep(60_000);
       });
       await rewriteDocument({file:${JSON.stringify(file)}},async({source})=>({source,result:null}));`,
    ],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' },
  );
  try {
    await untilRead(
      () => readTextOrNull(ready),
      (text) => text === 'before-publishing',
    );
  } finally {
    await stopProcessGroup(child);
  }
  expect((await readdir(docs)).length).toBeGreaterThan(1);
  expect(await changes(root)).toEqual([]);
  await append(file, 'next');
  expect(await readFile(file, 'utf8')).toBe(`${source}next\n`);
  expect(await readdir(docs)).toEqual(['task.md']);
});

test('a writer of an earlier version and this one never hold a document together', async () => {
  const { docs, file, earlierLock } = await repository();
  const options = { timeoutMs: 0, ownerlessGraceMs: null };
  await rewriteDocument({ file }, async ({ source: before }) => {
    await expect(
      withExclusiveLock(earlierLock, () => null, options),
    ).rejects.toMatchObject({
      code: 'LOCK_TIMEOUT',
    });
    return { source: `${before}this\n`, result: null };
  });
  let read = false;
  let queued: Promise<unknown> | undefined;
  await withExclusiveLock(earlierLock, async () => {
    queued = rewriteDocument({ file }, async ({ source: before }) => {
      read = true;
      return { source: `${before}after\n`, result: null };
    });
    // sleeps: the window in which the waiting writer must not enter
    await Bun.sleep(300);
    expect(read).toBe(false);
    await writeFile(file, `${await readFile(file, 'utf8')}earlier\n`);
  });
  await queued;
  expect(await readFile(file, 'utf8')).toBe(`${source}this\nearlier\nafter\n`);
  expect(await readdir(docs)).toEqual(['task.md']);
});

test('many writers in one process and in others keep every line and leave nothing', async () => {
  const { docs, file } = await repository();
  const lines = Array.from({ length: 40 }, (_, index) => `line-${index}`);
  const program = `import {rewriteDocument} from ${JSON.stringify(transaction)};
    await Promise.all(process.argv.slice(1).map((line)=>rewriteDocument({file:${JSON.stringify(file)}},
      async({source})=>({source:source+line+'\\n',result:null}))));`;
  const others = [lines.slice(0, 10), lines.slice(10, 20), lines.slice(20, 30)].map(
    (own) =>
      spawnUnderTest([process.execPath, '-e', program, ...own], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'inherit',
      }),
  );
  await Promise.all(lines.slice(30).map((line) => append(file, line)));
  expect(await Promise.all(others.map((child) => child.exited))).toEqual([0, 0, 0]);
  const written = (await readFile(file, 'utf8')).slice(source.length).trim().split('\n');
  expect(written.sort()).toEqual([...lines].sort());
  expect(await readdir(docs)).toEqual(['task.md']);
});

import { expect, spyOn, test } from 'bun:test';
import {
  chmod,
  lstat,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { documentLockPath, withDocumentLock } from '../src/document-lock.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { stampDocument } from '../src/document-stamp.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();
const source =
  '---\ntitle: Concurrent document\nstatus: planned\nupdated: 2026-11-05 12:00 +07:00\n---\n\nBody stays exactly here.\n';
const fields = (model: string) => ({ role: 'edited', harness: 'Codex Desktop', model });
const append = (file: string, model: string) =>
  appendParticipant({
    environment,
    file,
    policy: 'public-source',
    fields: fields(model),
  });
async function fixture() {
  const root = await tempRoot('document-concurrency-');
  const file = path.join(root, 'task.md');
  await writeFile(file, source);
  await chmod(file, 0o640);
  return { root, file };
}
async function clean(root: string) {
  expect((await readdir(root)).sort()).toEqual(['task.md']);
}
function models(text: string) {
  return [...text.matchAll(/^ {4}model: (.+)$/gm)].map((match) => match[1]).sort();
}

test('sequential document writers retain both participants and the original body and mode', async () => {
  const { root, file } = await fixture();
  await append(file, 'A');
  await append(file, 'B');
  expect(models(await readFile(file, 'utf8'))).toEqual(['A', 'B']);
  expect((await stat(file)).mode & 0o777).toBe(0o640);
  expect(await readFile(file, 'utf8')).toEndWith(source.split('---\n').at(-1) ?? '');
  await clean(root);
});

test('a second real writer waits before reading, then appends to the first committed snapshot', async () => {
  const { root, file } = await fixture();
  const files = await loadOnDemand(() => import('stitchkit/files'));
  const disk = await loadOnDemand(() => import('node:fs/promises'));
  const exact = await loadOnDemand(() => import('../../src/exact-mode-file.ts'));
  const lock = files.withExclusiveLock;
  const write = exact.writeFileExactMode;
  let claims = 0;
  let writes = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lockSpy = spyOn(files, 'withExclusiveLock').mockImplementation((...args) => {
    if (args[0] === documentLockPath(file)) claims += 1;
    return lock(...args);
  });
  const readSpy = spyOn(disk, 'readFile');
  const reads = () => readSpy.mock.calls.filter(([target]) => target === file).length;
  const writeSpy = spyOn(exact, 'writeFileExactMode').mockImplementation(
    async (...args) => {
      writes += 1;
      if (writes === 1) await held;
      return write(...args);
    },
  );
  const first = append(file, 'A');
  let second: Promise<unknown> | undefined;
  try {
    await untilRead(
      () => writes,
      (n) => n === 1,
    );
    second = append(file, 'B');
    await untilRead(
      () => claims,
      (n) => n === 2,
    );
    expect(reads()).toBe(1);
    expect(writes).toBe(1);
    release();
    await Promise.all([first, second]);
    expect(reads()).toBe(2);
  } finally {
    release();
    await Promise.allSettled([first, ...(second ? [second] : [])]);
    lockSpy.mockRestore();
    readSpy.mockRestore();
    writeSpy.mockRestore();
  }
  expect(models(await readFile(file, 'utf8'))).toEqual(['A', 'B']);
  await clean(root);
});

for (const stampFirst of [true, false]) {
  test(`timestamp and participant share a transaction, stamp first: ${stampFirst}`, async () => {
    const { root, file } = await fixture();
    const stamp = () =>
      stampDocument({
        environment,
        file,
        fields: ['created'],
        now: new Date('2026-11-05T08:00:00Z'),
      });
    await Promise.all(
      stampFirst ? [stamp(), append(file, 'A')] : [append(file, 'A'), stamp()],
    );
    const text = await readFile(file, 'utf8');
    expect(text).toContain('created: 2026-11-05 15:00 +07:00');
    expect(models(text)).toEqual(['A']);
    expect(text).toEndWith('Body stays exactly here.\n');
    await clean(root);
  });
}

test('real paths and symlink aliases serialize the same document', async () => {
  const { root, file } = await fixture();
  const link = path.join(root, 'link.md');
  await symlink(file, link);
  await Promise.all([append(file, 'A'), append(link, 'B')]);
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(models(await readFile(link, 'utf8'))).toEqual(['A', 'B']);
  expect((await stat(file)).mode & 0o777).toBe(0o640);
  expect((await readdir(root)).sort()).toEqual(['link.md', 'task.md']);
});

test('a refused participant cannot leak into a concurrent successful write', async () => {
  const { root, file } = await fixture();
  const result = await Promise.allSettled([
    append(file, 'A'),
    appendParticipant({
      environment,
      file,
      policy: 'public-source',
      fields: { role: 'edited', harness: 'Codex Desktop' },
    }),
  ]);
  expect(result.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  const refused = result[1];
  if (refused?.status !== 'rejected') throw new Error('expected-identity-refusal');
  expect(String(refused.reason)).toContain('participant-');
  expect(models(await readFile(file, 'utf8'))).toEqual(['A']);
  await clean(root);
});

test('a writer whose gate another one took away before it had its mode makes it again', async () => {
  const { root, file } = await fixture();
  const disk = await loadOnDemand(() => import('node:fs/promises'));
  const change = disk.chmod;
  let visits = 0;
  const modeSpy = spyOn(disk, 'chmod').mockImplementation(async (target, mode) => {
    if (String(target).endsWith('.lock') && visits === 0) {
      visits += 1;
      expect(await withDocumentLock(file, async () => 'came and went')).toBe(
        'came and went',
      );
    }
    return change(target, mode);
  });
  try {
    expect(await withDocumentLock(file, async () => 'written')).toBe('written');
  } finally {
    modeSpy.mockRestore();
  }
  expect(visits).toBe(1);
  await clean(root);

  /* A folder that is not there is an answer, not a gate in motion: nobody waits for it. */
  const absent = path.join(root, 'absent', 'task.md');
  await expect(withDocumentLock(absent, async () => 'written')).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('invalid waits and a failed atomic publication leave the document and directory intact', async () => {
  const { root, file } = await fixture();
  const invalid = source.replace(
    'status: planned',
    'status: planned\nwaiting-on: invalid',
  );
  await writeFile(file, invalid);
  const results = await Promise.allSettled([
    append(file, 'A'),
    stampDocument({ environment, file }),
  ]);
  expect(
    results.every(
      (result) =>
        result.status === 'rejected' && String(result.reason).includes('waiting-on-'),
    ),
  ).toBe(true);
  expect(await readFile(file, 'utf8')).toBe(invalid);
  await clean(root);
  await writeFile(file, source);
  const disk = await loadOnDemand(() => import('node:fs/promises'));
  const rename = disk.rename;
  const failure = new Error('publication-refused');
  const renameSpy = spyOn(disk, 'rename').mockImplementation((from, to) => {
    if (to === file) return Promise.reject(failure);
    return rename(from, to);
  });
  try {
    await Promise.all([
      expect(append(file, 'A')).rejects.toBe(failure),
      expect(append(file, 'B')).rejects.toBe(failure),
    ]);
  } finally {
    renameSpy.mockRestore();
  }
  expect(await readFile(file, 'utf8')).toBe(source);
  await clean(root);
  await append(file, 'C');
  expect(models(await readFile(file, 'utf8'))).toEqual(['C']);
});

test('cancelling a queued write publishes nothing and leaves the owner untouched', async () => {
  const { root, file } = await fixture();
  const controller = new AbortController();
  await withDocumentLock(file, async (lock) => {
    const queued = stampDocument({ environment, file, signal: controller.signal });
    controller.abort(new Error('cancel-queued-document'));
    await expect(queued).rejects.toThrow('cancel');
    await lock.assertHeld();
    expect(await readFile(file, 'utf8')).toBe(source);
  });
  await clean(root);
  await append(file, 'A');
});

test('independent CLI processes preserve every successful row', async () => {
  const { root, file } = await fixture();
  const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      runProcess(
        [
          process.execPath,
          cli,
          'stamp',
          '--participant-policy',
          'public-source',
          '--participant',
          JSON.stringify(fields(`cli-${index}`)),
          file,
        ],
        root,
        { environmentWith: environment },
      ),
    ),
  );
  expect(results.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0, 0, 0]);
  expect(models(await readFile(file, 'utf8'))).toEqual(
    Array.from({ length: 6 }, (_, index) => `cli-${index}`),
  );
  await clean(root);
});

test('a killed writer leaves no published edit and its proven-dead lock is reclaimed', async () => {
  const { root, file } = await fixture();
  const transaction = path.resolve(import.meta.dir, '../src/document-transaction.ts');
  const ready = path.join(root, 'ready');
  const child = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `import {rewriteDocument} from ${JSON.stringify(transaction)};
     await rewriteDocument({file:${JSON.stringify(file)}},async()=>{
       await Bun.write(${JSON.stringify(ready)},'inside-transaction');
       await Bun.sleep(60_000);
       throw new Error('unreachable');
     });`,
    ],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' },
  );
  try {
    await untilRead(
      () =>
        Bun.file(ready)
          .text()
          .catch(() => ''),
      (text) => text === 'inside-transaction',
    );
    child.kill('SIGKILL');
    await child.exited;
  } finally {
    await stopProcessGroup(child);
  }
  expect(await readFile(file, 'utf8')).toBe(source);
  await append(file, 'survivor');
  expect(models(await readFile(file, 'utf8'))).toEqual(['survivor']);
  expect((await readdir(root)).sort()).toEqual(['ready', 'task.md']);
});

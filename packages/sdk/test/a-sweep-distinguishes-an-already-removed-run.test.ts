import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runUnprivileged } from '../../../test/fixtures/as-unprivileged.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { measureDirectoryBytes } from '../src/directory-bytes.ts';
import { sweepRunScratch } from '../src/run-scratch-sweep.ts';
import { writeRunScratchOwner } from './fixtures/run-scratch-owner.ts';

const temp = temporaryRoots();

/**
 * What a sweep said, without the lines about processes it could not inspect. A process of the same
 * account elsewhere on the host that will not show its descriptors (the gates run many in parallel)
 * adds an honest `could not be inspected` line, which is not about the tree a test sweeps.
 */
function aboutTheTree(answer: unknown) {
  const read = z
    .looseObject({ complaints: z.array(z.looseObject({ message: z.string() })) })
    .parse(answer);
  return {
    ...read,
    complaints: read.complaints.filter(
      (complaint) =>
        !complaint.message.includes('without checking for processes inside it'),
    ),
  };
}

for (const scenario of ['root-before', 'root-during'])
  test(`a scratch root removed by its owner is already gone, not an unreadable zero (${scenario})`, async () => {
    const run = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/scratch-sweep-race.ts'),
        scenario,
      ],
      process.cwd(),
    );
    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe('');
    expect(aboutTheTree(JSON.parse(run.stdout))).toMatchObject({
      swept: [],
      complaints: [],
      changed: true,
    });
  });

test('a tree another process is removing halfway is left to it, not reported or swept', async () => {
  const run = await runProcess(
    [
      process.execPath,
      path.join(import.meta.dir, 'fixtures/scratch-sweep-race.ts'),
      'nested',
    ],
    process.cwd(),
  );
  expect(run.exitCode).toBe(0);
  expect(run.stderr).toBe('');
  const observed = z
    .looseObject({ changed: z.boolean(), swept: z.array(z.unknown()) })
    .parse(aboutTheTree(JSON.parse(run.stdout)));
  expect(observed.changed).toBe(true);
  expect(observed.swept).toEqual([]);
  expect(observed.complaints).toEqual([]);
  /* The sweep removed nothing of it: the root and the name the neighbour had not reached remain. */
  expect(observed.remaining).toEqual(['.run-scratch-owner.json', 'kept']);
});

test('a nonempty dead root is measured and removed while a living owner keeps its bytes', async () => {
  const base = await temp('scratch-sweep-controls-');
  const dead = path.join(base, 'lane-dead');
  const alive = path.join(base, 'lane-alive');
  for (const { directory, pid } of [
    { directory: dead, pid: 2 ** 22 - 1 },
    { directory: alive, pid: process.pid },
  ]) {
    await mkdir(directory);
    await writeFile(path.join(directory, 'payload'), 'preserved payload');
    await writeRunScratchOwner(directory, { pid, prefix: 'lane' });
  }
  const bytes = await measureDirectoryBytes(dead);
  expect(bytes).toBeGreaterThan('preserved payload'.length);
  expect(await sweepRunScratch({ prefix: 'lane', base })).toEqual([
    { directory: dead, treeBytes: bytes },
  ]);
  expect(await readFile(path.join(alive, 'payload'), 'utf8')).toBe('preserved payload');
  await expect(stat(dead)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a real permission denial remains EACCES and never becomes a zero-byte sweep', async () => {
  const sweepModule = path.resolve(import.meta.dir, '../src/run-scratch-sweep.ts');
  const ownerModule = path.resolve(import.meta.dir, 'fixtures/run-scratch-owner.ts');
  const observed = await runUnprivileged(`
import { mkdir, chmod, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { sweepRunScratch } from ${JSON.stringify(sweepModule)};
import { DEAD_PID, writeRunScratchOwner } from ${JSON.stringify(ownerModule)};
const base = path.join(process.cwd(), 'scratch-permission');
const directory = path.join(base, 'lane-dead');
const hidden = path.join(directory, 'hidden');
await mkdir(hidden, { recursive: true });
await writeFile(path.join(hidden, 'payload'), 'unreadable bytes');
await writeRunScratchOwner(directory, { pid: DEAD_PID, prefix: 'lane' });
const complaints = [];
console.error = (message, error) => complaints.push({
  message: String(message), cause: error?.cause?.code, file: error?.cause?.path
});
let swept = null;
let refusal = null;
try {
  await chmod(hidden, 0o000);
  try { swept = await sweepRunScratch({ prefix: 'lane', base }); }
  catch (error) { refusal = error.code; }
  console.log(JSON.stringify({ swept, refusal, complaints, directory, hidden,
    rootExists: (await stat(directory)).isDirectory() }));
} finally { await chmod(hidden, 0o700); }
`);
  expect(aboutTheTree(observed)).toMatchObject({
    swept: null,
    refusal: 'EACCES',
    rootExists: true,
    complaints: [
      {
        message: expect.stringContaining('run-scratch sweep could not measure'),
        cause: 'EACCES',
        file: expect.stringContaining('hidden'),
      },
    ],
  });
});

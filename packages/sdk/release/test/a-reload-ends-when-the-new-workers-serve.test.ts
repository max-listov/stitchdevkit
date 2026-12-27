import { expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { awaitWorkerTurnover } from '../src/node/nginx/worker-turnover.ts';

const tempRoot = temporaryRoots();
const WORKER = 'nginx: worker process';
const PROGRAM = '/usr/sbin/nginx';

/** A process table with the titles nginx gives, padded as it pads them. */
async function processes() {
  const procRoot = await tempRoot('devkit-nginx-workers-');
  const worker = async (
    pid: number,
    master: number,
    title = WORKER,
    program = PROGRAM,
  ) => {
    const folder = path.join(procRoot, String(pid));
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder);
    await symlink(program, path.join(folder, 'exe'));
    await writeFile(path.join(procRoot, String(pid), 'cmdline'), `${title}   \0\0`);
    await writeFile(
      path.join(procRoot, String(pid), 'status'),
      `Name:\tnginx\nPPid:\t${master}\n`,
    );
  };
  const gone = (pid: number) => rm(path.join(procRoot, String(pid)), { recursive: true });
  return { procRoot, worker, gone };
}

test('a reload ends when every earlier worker of the signalled nginx was dismissed', async () => {
  const { procRoot, worker, gone } = await processes();
  await worker(11, 10);
  await worker(12, 10);
  await worker(13, 10, 'nginx: cache manager process');
  /* Another nginx of the machine, which nobody signalled. */
  await worker(91, 90);
  let ended = false;
  const { promise: signalled, resolve } = Promise.withResolvers<void>();
  const reload = awaitWorkerTurnover(
    async () => {
      await worker(21, 10);
      resolve();
    },
    { procRoot, program: PROGRAM },
  ).then(() => {
    ended = true;
  });
  await signalled;
  await gone(11);
  // sleeps: a window of several polls in which one earlier worker still serves and nothing may end.
  await Bun.sleep(150);
  expect(ended).toBe(false);
  await worker(12, 10, `${WORKER} is shutting down`);
  await reload;
  expect(ended).toBe(true);
});

test('workers that stay mean nginx refused what it was told to read', async () => {
  const { procRoot, worker } = await processes();
  await worker(11, 10);
  await expect(
    awaitWorkerTurnover(async () => {}, { procRoot, program: PROGRAM, deadlineMs: 60 }),
  ).rejects.toThrow('nginx-reload-not-taken');
});

test('without a worker to replace the signal is enough, and its refusal is passed on', async () => {
  const { procRoot } = await processes();
  await awaitWorkerTurnover(async () => {}, {
    procRoot,
    program: PROGRAM,
    deadlineMs: 1,
  });
  await awaitWorkerTurnover(async () => {}, {
    program: PROGRAM,
    procRoot: path.join(procRoot, 'absent'),
  });
  await expect(
    awaitWorkerTurnover(
      async () => {
        throw new Error('nginx reload failed: no pid file');
      },
      { procRoot, program: PROGRAM },
    ),
  ).rejects.toThrow('no pid file');
});

test('an nginx of another file is not waited for, and one updated on the disk is still ours', async () => {
  const { procRoot, worker } = await processes();
  await worker(11, 10, WORKER, '/opt/other/nginx');
  await awaitWorkerTurnover(async () => {}, {
    procRoot,
    program: PROGRAM,
    deadlineMs: 60,
  });
  await awaitWorkerTurnover(async () => {}, { procRoot, program: null, deadlineMs: 60 });
  await worker(21, 20, WORKER, `${PROGRAM} (deleted)`);
  await expect(
    awaitWorkerTurnover(async () => {}, { procRoot, program: PROGRAM, deadlineMs: 60 }),
  ).rejects.toThrow('nginx-reload-not-taken');
});

import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../src/system/kernel-file-lock.ts';

const tempRoot = temporaryRoots();

/** A pid that named a process a moment ago and names none now. */
async function deadPid(): Promise<number> {
  const child = spawnUnderTest(['/bin/sh', '-c', 'exit 0'], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    timeout: 5_000,
  });
  await child.exited;
  return child.pid;
}

/**
 * The holder a contender is told about while the lock is taken without a trace (as a read-only
 * or admission-only taker does), so the line on disk is whatever an earlier writer left.
 */
async function holderSeenBehindTracelessTaker(trace: object) {
  const root = await tempRoot('busy-holder-');
  const lockFile = path.join(root, 'locks', 'node-update.lock');
  await mkdir(path.dirname(lockFile), { recursive: true });
  await writeFile(
    lockFile,
    `${JSON.stringify({ holder: 'kernel-flock', acquiredAt: '2026-01-01T00:00:00.000Z', ...trace })}\n`,
    { mode: 0o600 },
  );
  return withKernelFileLock(
    lockFile,
    async () => {
      try {
        await withKernelFileLock(lockFile, async () => 'unreachable', undefined, 0);
      } catch (error) {
        if (error instanceof KernelFileLockTimeoutError) return error.holder;
        throw error;
      }
      throw new Error('Expected the contender to be refused');
    },
    undefined,
    0,
    { trace: false },
  );
}

test('a lock trace names its writer only while that writer lives on this host', async () => {
  /* Positive control: a live writer on this host is reported. */
  expect(
    await holderSeenBehindTracelessTaker({ pid: process.pid, host: hostname() }),
  ).toEqual({ pid: process.pid, acquiredAt: '2026-01-01T00:00:00.000Z' });
  /* A writer that is gone, one of another machine, and one that named no machine name nobody. */
  expect(
    await holderSeenBehindTracelessTaker({ pid: await deadPid(), host: hostname() }),
  ).toBeNull();
  expect(
    await holderSeenBehindTracelessTaker({
      pid: process.pid,
      host: `${hostname()}-other`,
    }),
  ).toBeNull();
  expect(await holderSeenBehindTracelessTaker({ pid: process.pid })).toBeNull();
});

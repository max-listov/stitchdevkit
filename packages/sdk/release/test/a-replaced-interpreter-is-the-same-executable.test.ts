import { expect } from 'bun:test';
import { copyFile, readlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { executableOnDisk } from '../src/node/update/process-table.ts';

const tempRoot = temporaryRoots();

/*
 * A runtime upgrade replaces the interpreter on disk under processes that keep running. Linux then
 * reports their executable as `<path> (deleted)`; the definition names the path, and it is still
 * the same path, so such a process is not a foreign executable.
 */
linuxTest(
  'a running process whose executable was replaced on disk reads as its path',
  async () => {
    const executable = path.join(await tempRoot('replaced-interpreter-'), 'sleep');
    await copyFile('/bin/sleep', executable);
    const child = spawnUnderTest([executable, '30'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      /* The spawned process has its own executable only once its exec has happened. */
      await until(
        async () => (await readlink(`/proc/${child.pid}/exe`)) === executable,
        5000,
        'the process did not exec its executable',
      );
      await unlink(executable);
      /* Resolving the deleted target with realpath is ENOENT; the kernel's link is the observation. */
      const observed = await readlink(`/proc/${child.pid}/exe`);
      expect(observed).toBe(`${executable} (deleted)`);
      expect(executableOnDisk(observed)).toBe(executable);
      expect(executableOnDisk(executable)).toBe(executable);
    } finally {
      child.kill();
      await child.exited;
    }
  },
);

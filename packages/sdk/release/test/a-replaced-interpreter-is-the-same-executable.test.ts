import { expect } from 'bun:test';
import { copyFile, readlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { executableOnDisk } from '../src/node/update/process-table.ts';

const tempRoot = temporaryRoots();

/*
 * A runtime upgrade replaces the interpreter on disk under processes that keep running. Linux then
 * reports their executable as `<path> (deleted)`; the definition names the path, and it is still
 * the same path, so such a process is not a foreign executable.
 */
/*
 * The process is a shell that says when it runs and then waits on its input. A copy of `sleep`
 * cannot stand in for it: where `sleep` is a multi-call binary it compares its own executable name
 * with the utility asked for while it starts, reads `<path> (deleted)` once the file is unlinked,
 * and exits with a refusal of its own — measured, 298 of 300 copies unlinked right after their
 * exec. The exec having happened does not say the program has finished starting; its own line does.
 */
linuxTest(
  'a running process whose executable was replaced on disk reads as its path',
  async () => {
    const executable = path.join(await tempRoot('replaced-interpreter-'), 'sh');
    await copyFile('/bin/sh', executable);
    const child = spawnUnderTest([executable, '-c', 'echo running; read line'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    try {
      const reader = child.stdout.getReader();
      const first = await reader.read();
      reader.releaseLock();
      expect(new TextDecoder().decode(first.value)).toBe('running\n');
      expect(await readlink(`/proc/${child.pid}/exe`)).toBe(executable);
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

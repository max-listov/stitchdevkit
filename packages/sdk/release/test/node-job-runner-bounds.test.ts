import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { createNodeJobRunner } from '../src/node/job/node-job-runner.ts';

const tempRoot = temporaryRoots();

for (const cause of ['timeout', 'cancel']) {
  test(`${cause} stops a TERM-ignoring child and its descendant`, async () => {
    const root = await tempRoot('job-stop-');
    const controller = new AbortController();
    try {
      const script = path.join(root, 'stubborn.sh');
      await writeFile(script, 'trap "" TERM\nsleep 60 &\necho $! > "$1"\nwait\n');
      const pidFile = path.join(root, 'descendant.pid');
      const runner = createNodeJobRunner({ stateRoot: root, stopGraceMs: 50 });
      const running = runner.run({
        jobId: crypto.randomUUID(),
        command: '/bin/sh',
        argv: [script, pidFile],
        limits: {
          timeoutMs: cause === 'timeout' ? 1000 : 5000,
          reserveMemoryMb: 16,
          resourceClass: 'light',
        },
        signal: controller.signal,
      });
      // Shell redirection creates the file before echo publishes its contents.
      const pid = await untilRead(
        async () =>
          Number(
            (
              await readFile(pidFile, 'utf8').catch((error) => {
                if (error.code === 'ENOENT') return '';
                throw error;
              })
            ).trim(),
          ),
        (value) => Number.isSafeInteger(value) && value > 1,
        5_000,
        'the job published its positive pid',
      );
      expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
      // Positive control: this is an actual live descendant, not an absent PID.
      process.kill(pid, 0);
      if (cause === 'cancel') controller.abort();
      const result = await running;
      expect(result.reason).toContain(cause === 'cancel' ? 'cancelled' : '1000 ms');
      expect(result.signal).toBe('SIGKILL');
      if (process.platform === 'linux') {
        // Group delivery is synchronous, each descendant's kernel exit is not.
        // Give the kernel a bounded deadline, not another opportunity to signal it.
        const terminated = async () => {
          const state = await readFile(`/proc/${pid}/stat`, 'utf8').catch((error) => {
            if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
            throw error;
          });
          return (
            state === null || state.slice(state.lastIndexOf(') ') + 2).startsWith('Z ')
          );
        };
        await until(terminated, 5_000, 'the job process ended');
        expect(await terminated()).toBe(true);
      } else {
        expect(isProcessRunning(pid)).toBe(false);
      }
    } finally {
      controller.abort();
    }
  });
}

import { expect } from 'bun:test';
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../test/fixtures/native-required.ts';
import { spawnUnderTest } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { commandText, runFiniteCommand } from '../src/command.ts';
import { kernelFlock } from '../src/kernel-flock.ts';
import { acquireRunScratch } from '../src/run-scratch.ts';
import { holdRunScratchDirectory } from '../src/run-scratch-lock.ts';

const tempRoot = temporaryRoots();

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.command('systemd-tmpfiles')),
);

nativeTest(
  'native clean keeps a live aged scratch and removes dead and unlocked runs',
  async () => {
    const root = await tempRoot('native-scratch-retention-');
    const base = path.join(root, 'runs');
    await mkdir(base);
    const scratch = await acquireRunScratch({ prefix: 'live', base });
    const dead = path.join(base, 'dead-run');
    const unlocked = path.join(base, 'unlocked-run');
    await mkdir(dead);
    await mkdir(unlocked);
    const release = holdRunScratchDirectory(unlocked, await kernelFlock());
    const old = new Date('2000-01-01T00:00:00Z');
    for (const directory of [scratch.root, dead, unlocked]) {
      await writeFile(path.join(directory, 'payload'), 'preserve live bytes');
      await utimes(directory, old, old);
    }
    const rule = path.join(root, 'retention.conf');
    await writeFile(rule, `e ${base} - - - 0\n`);
    const clean = async () => {
      const result = await runFiniteCommand({
        argv: ['systemd-tmpfiles', '--clean', `--prefix=${base}`, rule],
        cwd: root,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 64 * 1024 } },
        timeoutMs: 10_000,
      });

      expect(result.exitCode, commandText(result, 'stderr', { trim: true })).toBe(0);
    };
    try {
      await clean();
      expect(await Bun.file(path.join(scratch.root, 'payload')).text()).toBe(
        'preserve live bytes',
      );
      await expect(stat(dead)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await stat(unlocked)).isDirectory()).toBeTrue();
      release();
      await clean();
      await expect(stat(unlocked)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      release();
      await scratch.release();
    }
  },
);

for (const signal of ['SIGTERM', 'SIGKILL'] satisfies NodeJS.Signals[]) {
  nativeTest(
    `native scratch protection ends on ${signal}`,
    async () => {
      const root = await tempRoot('scratch-owner-death-');
      const base = path.join(root, 'runs');
      await mkdir(base);
      const ready = path.join(root, 'ready');
      const child = spawnUnderTest(
        [
          process.execPath,
          path.join(import.meta.dir, 'fixtures/aged-scratch.ts'),
          base,
          ready,
        ],
        {
          stdin: 'pipe',
          stdout: 'ignore',
          stderr: 'pipe',
        },
      );
      try {
        await until(() => Bun.file(ready).exists());
        const directory = await Bun.file(ready).text();
        child.kill(signal);
        await child.exited;
        const rule = path.join(root, 'retention.conf');
        await writeFile(rule, `e ${base} - - - 0\n`);
        const clean = await runFiniteCommand({
          argv: ['systemd-tmpfiles', '--clean', `--prefix=${base}`, rule],
          cwd: root,
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 4096 } },
          timeoutMs: 10_000,
        });
        expect(clean.exitCode, commandText(clean, 'stderr', { trim: true })).toBe(0);
        await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        child.kill('SIGKILL');
        await child.exited;
      }
    },
    15_000,
  );
}

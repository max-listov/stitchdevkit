import { expect } from 'bun:test';
import { realpath } from 'node:fs/promises';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { observeMainProcessRuntime } from '../src/adapters/systemd-host-observe.ts';

/*
 * A unit's main process read the moment systemd reports it started: between its fork and the
 * program, systemd's executor runs under the program's pid, and an `exec` replaces the image while
 * its files are being read. Every reading the observer gives is one program's whole — the
 * program's executable with the program's arguments — and the process is read as that program
 * once it runs it.
 */

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemd-run')),
);

const STARTS = 30;

nativeTest(
  'a main process is read as one program, never the executor or half an exec',
  async () => {
    const bun = await realpath(process.execPath);
    const units: string[] = [];
    let deferred = 0;
    try {
      for (let index = 0; index < STARTS; index += 1) {
        const unit = `devkit-probe-exec-${process.pid}-${index}.service`;
        units.push(unit);
        await requireProcess(
          [
            'systemd-run',
            '--quiet',
            '--unit',
            unit,
            '-p',
            'Type=simple',
            bun,
            '-e',
            'setInterval(() => {}, 1 << 30)',
          ],
          '/',
        );
        const pid = Number(
          (
            await requireProcess(
              ['systemctl', 'show', unit, '--property=MainPID', '--value'],
              '/',
            )
          ).trim(),
        );
        const first = await observeMainProcessRuntime(pid);
        if (first === null) deferred += 1;
        else {
          expect(first.executable).toBe(bun);
          expect(first.argv.slice(1)).toEqual(['-e', 'setInterval(() => {}, 1 << 30)']);
        }
        /* Read again, it is the program: a deferred reading is a moment, not a verdict. */
        await until(
          async () => (await observeMainProcessRuntime(pid))?.executable === bun,
          15_000,
          `${unit} read as its program`,
        );
      }
      /* The window is real on this host: some first readings had nothing whole to give. */
      console.log(`deferred ${deferred} of ${STARTS} first readings`);
    } finally {
      for (const unit of units) await runProcess(['systemctl', 'stop', unit], '/');
    }
  },
  300_000,
);

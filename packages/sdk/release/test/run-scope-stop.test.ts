import { describe, expect, test } from 'bun:test';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import {
  AVAILABLE_RUN_MANAGER,
  MISSING_RUN_MANAGER,
} from '../../../../test/fixtures/available-run-manager.ts';
import { testRequiring } from '../../../../test/fixtures/native-required.ts';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  resolveRunEnvelope,
  runEnvelopeCommand,
  runEnvelopeUnitName,
} from '../src/run/envelope.ts';
import { describeRunScopeStop, stopRunEnvelopeScope } from '../src/run/envelope-stop.ts';

const tempRoot = temporaryRoots();

const BUDGET = { memoryMb: 512, cpuPercent: 50, scratchMb: 64 };

const managedTest = testRequiring(MISSING_RUN_MANAGER);

describe('a run is addressed as a unit, not as the process that started it', () => {
  test('the envelope names the transient unit it puts the run in', async () => {
    const unit = runEnvelopeUnitName('devkit-run');
    expect(unit).toMatch(/^devkit-run-[0-9a-f]{12}\.scope$/u);
    expect(runEnvelopeCommand(BUDGET, { unit })).toContain(`--unit=${unit}`);

    const resolution = await resolveRunEnvelope({
      policy: { budget: BUDGET, concurrentRuns: 1 },
      probe: {
        async scopeLimits() {
          return true;
        },
      },
      machineCpuCount: 8,
    });
    if (resolution.status !== 'bounded') throw new Error('a probe that says yes bounds');
    /* The name the run is stopped by is the name it was started under. */
    expect(resolution.wrapper).toContain(`--unit=${resolution.unit}`);
  });

  test('the limit on how long the unit may live reaches the wrapper the gate run executes behind', async () => {
    const resolve = (runtimeMaxSeconds?: number) =>
      resolveRunEnvelope({
        policy: {
          budget: BUDGET,
          concurrentRuns: 1,
          placement: { manager: 'system', slice: 'dev-workload.slice' },
        },
        probe: {
          async scopeLimits() {
            return true;
          },
        },
        machineCpuCount: 8,
        cgroup: null,
        ...(runtimeMaxSeconds === undefined ? {} : { runtimeMaxSeconds }),
      });
    const limited = await resolve(7_200);
    const unlimited = await resolve();
    if (limited.status !== 'bounded' || unlimited.status !== 'bounded')
      throw new Error('a probe that says yes bounds');
    expect(limited.wrapper).toContain('--property=RuntimeMaxSec=7200');
    /* The control: a caller that asks for no limit gets none, so a long-lived workload is not cut off by accident. */
    expect(unlimited.wrapper.some((argument) => argument.includes('RuntimeMaxSec'))).toBe(
      false,
    );
  });

  /**
   * A node that cannot stop the run says so.
   *
   * The overrun path has no second mechanism to fall back to: the scratch is
   * still filling, and a watchdog that reports success after failing to stop
   * anything is worse than one that never ran. So the failure is a value with a
   * reason in it, and the run carries that reason into its own failure.
   */
  test('a unit that cannot be addressed is reported rather than assumed stopped', async () => {
    const stop = await stopRunEnvelopeScope({
      unit: 'not a unit name!',
      manager: AVAILABLE_RUN_MANAGER ?? 'user',
    });

    expect(stop).toMatchObject({ status: 'unstoppable' });
    expect(describeRunScopeStop(stop)).toContain('run-scope-unstoppable');
  }, 60_000);

  /**
   * Teardown asks to stop a run that usually ended on its own, and that answer
   * must not read as a failure — or a green run would end in an alarm. The
   * negative control above is what keeps "absent" from meaning "anything went
   * wrong": a name the manager rejects is still unstoppable.
   */
  managedTest(
    'a unit the manager does not hold is absent, which is what a finished run leaves',
    async () => {
      const stop = await stopRunEnvelopeScope({
        unit: runEnvelopeUnitName('devkit-run-that-never-existed'),
        manager: AVAILABLE_RUN_MANAGER ?? 'user',
      });

      expect(stop).toMatchObject({ status: 'absent' });
      expect(describeRunScopeStop(stop)).toContain('already gone');
    },
    60_000,
  );
});

/**
 * The regression the previous fix did not have.
 *
 * The watchdog killed the pid it had started, and the test asserted that the
 * callback fired — which is a test of a timer. What a scratch overrun has to do
 * is stop the *run*, and a run is a cgroup: `bun test --parallel` is a tree of
 * workers, and the one filling the disk is as likely to be a worker as the
 * process the script holds. Killing the leader leaves the rest writing.
 *
 * So this starts a payload that forks a writer, stops the unit by name, and
 * asks the two questions the old test could not: is the writer gone, and did
 * the file stop growing.
 */
describe('stopping a scope stops everything inside it', () => {
  managedTest(
    'the forked writer dies with the unit and the file stops growing',
    async () => {
      const manager = AVAILABLE_RUN_MANAGER ?? 'user';
      const root = await tempRoot('devkit-scope-stop-');
      const written = path.join(root, 'growing');
      const pidFile = path.join(root, 'pids');
      const unit = runEnvelopeUnitName('devkit-scope-test');
      /*
       * The payload outlives nothing on its own: the timeout is the guarantee
       * that a failed assertion leaves no writer behind on the machine running
       * the suite.
       */
      const payload = [
        `( while true; do printf 'x%.0s' $(seq 1 1024) >> ${written}; sleep 0.02; done ) &`,
        `echo $! > ${pidFile}`,
        'sleep 120',
      ].join('\n');

      const child = spawnUnderTest(
        [
          'systemd-run',
          `--${manager}`,
          '--scope',
          '--quiet',
          '--collect',
          `--unit=${unit}`,
          '--',
          'bash',
          '-c',
          payload,
        ],
        { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
      );
      try {
        await until(
          async () =>
            (await stat(written)
              .then((entry) => entry.size)
              .catch(() => 0)) > 0,
          15_000,
          'the writer began writing',
        );
        const writer = Number((await readFile(pidFile, 'utf8')).trim());
        expect(Number.isInteger(writer)).toBe(true);
        expect(isProcessRunning(writer)).toBe(true);

        expect(await stopRunEnvelopeScope({ unit, manager })).toMatchObject({
          status: 'stopped',
        });

        /* The writer was never our child: it dies because its cgroup died. */
        await until(
          () => !isProcessRunning(writer),
          10_000,
          'the writer died with its cgroup',
        );
        expect(isProcessRunning(writer)).toBe(false);

        /* And the growth the ceiling exists to bound has actually stopped. */
        const after = (await stat(written)).size;
        // sleeps: a quiet window: the stopped writer must not grow its file again.
        await Bun.sleep(500);
        expect((await stat(written)).size).toBe(after);

        /* The unit itself is gone, so nothing is left holding the run open. */
        const { stdout: state } = await runProcess(
          ['systemctl', `--${manager}`, 'show', unit, '--property=ActiveState'],
          process.cwd(),
        );
        expect(state).not.toBe('ActiveState=active');
      } finally {
        await stopProcessGroup(child);
        await stopRunEnvelopeScope({ unit, manager }).catch(() => undefined);
      }
    },
    120_000,
  );
});

/**
 * A scope nobody is watching any more still has to end.
 *
 * The coordinator that opened it can die by a signal nothing catches, and the
 * unit then lives as long as its last process — which for a supervisor left
 * inside it is days. `RuntimeMaxSec` is systemd's own bound on that: the manager
 * stops the unit when the time is up, with no process of ours involved.
 */
describe('a scope with a runtime limit ends by itself', () => {
  async function exitsWithin(
    runtimeMaxSeconds: number | undefined,
    ms: number,
  ): Promise<boolean> {
    const manager = AVAILABLE_RUN_MANAGER ?? 'user';
    const unit = runEnvelopeUnitName('devkit-run-limit-test');
    const child = spawnUnderTest(
      [
        ...runEnvelopeCommand(BUDGET, {
          unit,
          manager,
          ...(runtimeMaxSeconds === undefined ? {} : { runtimeMaxSeconds }),
        }),
        'sleep',
        '120',
      ],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
    );
    try {
      const ended = await Promise.race([
        child.exited.then(() => true),
        // sleeps: the bound of a race that reports a child still running after the stop.
        Bun.sleep(ms).then(() => false),
      ]);
      return ended;
    } finally {
      await stopProcessGroup(child);
      await stopRunEnvelopeScope({ unit, manager }).catch(() => undefined);
    }
  }

  test('a CPU weight reaches the wrapper only when one is asked for', async () => {
    const resolve = (cpuWeight?: number) =>
      resolveRunEnvelope({
        policy: {
          budget: BUDGET,
          concurrentRuns: 1,
          placement: { manager: 'system', slice: 'dev-workload.slice' },
        },
        probe: {
          async scopeLimits() {
            return true;
          },
        },
        machineCpuCount: 8,
        cgroup: null,
        ...(cpuWeight === undefined ? {} : { cpuWeight }),
      });
    const weighted = await resolve(1_000);
    const plain = await resolve();
    if (weighted.status !== 'bounded' || plain.status !== 'bounded')
      throw new Error('a probe that says yes bounds');
    expect(weighted.wrapper).toContain('--property=CPUWeight=1000');
    expect(plain.wrapper.some((argument) => argument.includes('CPUWeight'))).toBe(false);
  });

  /*
   * A release's gates take the larger share of a contended CPU. The kernel's own file for the
   * scope says whether systemd applied the weight; the scope without one reads systemd's 100.
   */
  managedTest('the kernel holds the scope to the weight it was opened with', async () => {
    const manager = AVAILABLE_RUN_MANAGER ?? 'user';
    const weightOf = async (cpuWeight?: number) => {
      const [executable = 'systemd-run', ...wrapper] = runEnvelopeCommand(BUDGET, {
        unit: runEnvelopeUnitName('devkit-run-weight-test'),
        manager,
        ...(cpuWeight === undefined ? {} : { cpuWeight }),
      });
      const { exitCode, stdout, stderr } = await runProcess(
        [
          executable,
          ...wrapper,
          'sh',
          '-c',
          'cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cpu.weight"',
        ],
        process.cwd(),
      );
      expect(exitCode, stderr).toBe(0);
      return stdout.trim();
    };
    expect(await weightOf(1_000)).toBe('1000');
    expect(await weightOf()).toBe('100');
  });

  test('the command names the limit only when one is asked for', () => {
    expect(runEnvelopeCommand(BUDGET, { runtimeMaxSeconds: 7200 })).toContain(
      '--property=RuntimeMaxSec=7200',
    );
    expect(
      runEnvelopeCommand(BUDGET).some((argument) => argument.includes('RuntimeMaxSec')),
    ).toBe(false);
  });

  managedTest(
    'systemd stops the unit when the time is up, and a unit with no limit is still running then',
    async () => {
      /* The control first: with no limit the same payload outlives the window, so the end below is the limit's doing. */
      expect(await exitsWithin(undefined, 6_000)).toBe(false);
      expect(await exitsWithin(2, 30_000)).toBe(true);
    },
    120_000,
  );
});

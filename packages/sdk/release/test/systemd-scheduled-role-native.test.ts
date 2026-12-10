import { expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { systemdTimerOf } from '../src/contract/systemd-schedule.ts';
import { readHostAppSchedule, scheduledState } from '../src/host-apps/scheduled-row.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { readScheduledRuns } from '../src/supervisor/systemd-schedule-units.ts';
import {
  activateProbeRelease,
  type ProbeDeployment,
  prepareProbeRelease,
  probeDeployment,
  unitProperty,
} from './fixtures/real-systemd-release.ts';
import {
  type ProbeSchedule,
  scheduleLines,
  scheduleRuns,
} from './fixtures/real-systemd-schedule.ts';

/*
 * A role with no process between its runs, on the host's real systemd, as an account without
 * root: a release installs its service and timer and arms the timer, systemd runs it on its
 * schedule and never twice at once, a run that fails is recorded with its code by systemd's own
 * `ExecStopPost=`, a release in the middle of a run neither kills nor waits for it, a rollback
 * brings the previous schedule and code back, and a release without the role takes both units
 * away.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

const FIRST = '1'.repeat(40);
const SECOND = '2'.repeat(40);
const THIRD = '3'.repeat(40);
const ROLES = [{ name: 'api' }];

function tick(overrides: Partial<ProbeSchedule> = {}): ProbeSchedule {
  return {
    name: 'tick',
    run: { schedule: { everyMs: 2_000 }, timeoutMs: 30_000 },
    /* Long beside an activation, so a release under load still meets a run in progress. */
    workMs: 15_000,
    exitCode: 0,
    ...overrides,
  };
}

async function finished(deployment: ProbeDeployment, unit: string) {
  return (await readScheduledRuns(path.join(deployment.runtimeRoot, 'state'), unit))
    .finished;
}

const runsOf = async (deployment: ProbeDeployment) =>
  scheduleRuns(await scheduleLines(deployment.runtimeRoot, 'tick'));

/** The node's row of the role: its service, its timer and its records, read as `apps` reads them. */
async function readRow(deployment: ProbeDeployment, unit: string) {
  const driver = createDefaultHostAppsDriver();
  const capturedAt = new Date().toISOString();
  const timer = await driver.observeTimer?.(systemdTimerOf(unit));
  if (!timer) throw new Error('the systemd driver observes no timers');
  const schedule = await readHostAppSchedule({
    stateRoot: path.join(deployment.runtimeRoot, 'state'),
    service: await driver.observe(unit),
    timer,
    capturedAt,
    uptimeSeconds: Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0]),
  });
  return { ...scheduledState(timer, schedule), schedule, capturedAt };
}

/** What systemd and the runs say of a scheduled role, for a refusal that has to name why. */
async function scheduleState(deployment: ProbeDeployment, unit: string): Promise<string> {
  const show = async (name: string, properties: string) =>
    (
      await runProcess(['systemctl', 'show', `--property=${properties}`, '--', name], '/')
    ).stdout.replaceAll('\n', ' ');
  return [
    `timer: ${await show(systemdTimerOf(unit), 'ActiveState,SubState,NextElapseUSecMonotonic,LastTriggerUSecMonotonic')}`,
    `service: ${await show(unit, 'ActiveState,SubState,Result,InactiveExitTimestampMonotonic,ExecMainStartTimestampMonotonic')}`,
    `runs: ${JSON.stringify(await runsOf(deployment))}`,
  ].join('; ');
}

const installed = (unit: string) =>
  readFile(path.join('/etc/systemd/system', unit), 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });

nativeTest(
  'a scheduled role is armed by a release, runs on its schedule alone, records a failed run, survives a release mid-run, comes back with a rollback and leaves with its role',
  async () => {
    const parent = await roots.under('/run', 'devkit-probe-runtime-');
    const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const first = await probeDeployment(parent, probe, ROLES, { schedules: [tick()] });
    const unit = first.unitOf('tick');
    const timer = systemdTimerOf(unit);
    await adoptProbeUnits([first.unitOf('api'), unit, timer]);
    try {
      const firstRelease = await prepareProbeRelease(first, FIRST);
      await activateProbeRelease(first, firstRelease);
      expect(await unitProperty(timer, 'ActiveState')).toBe('active');
      expect(await unitProperty(timer, 'UnitFileState')).toBe('enabled');
      expect(await unitProperty(unit, 'User')).toBe('nobody');

      /* On its schedule, a run of fifteen seconds every two: the next starts only after it ends. */
      const twoRuns = (
        await untilRead(
          () => runsOf(first),
          (runs) => runs.length >= 2,
          60_000,
          'a second run of the first release started',
        ).catch(async (error: unknown) => {
          throw new Error(`${String(error)}; ${await scheduleState(first, unit)}`);
        })
      ).sort((left, right) => left.start - right.start);
      expect(twoRuns[0]?.end).not.toBeNull();
      for (let index = 1; index < twoRuns.length; index += 1)
        expect(twoRuns[index]?.start).toBeGreaterThanOrEqual(
          twoRuns[index - 1]?.end ?? 0,
        );
      expect((await finished(first, unit))?.result).toBe('success');
      const healthy = await readRow(first, unit);
      expect(['scheduled', 'running']).toContain(healthy.state);
      expect(healthy.schedule.armed).toBe(true);
      expect(healthy.schedule.lastRun?.result).toBe('success');
      /* systemd's span of the run covers the program's own, measured by the program itself. */
      const lastRun = healthy.schedule.lastRun;
      const programRun = (await runsOf(first)).find(
        (run) => run.invocation === lastRun?.invocationId,
      );
      if (!programRun || programRun.end === null)
        throw new Error(`the last run ${lastRun?.invocationId} wrote no end line`);
      expect({
        systemd: lastRun?.durationMs ?? null,
        program: programRun.end - programRun.start,
      }).toEqual({
        systemd: expect.any(Number),
        program: expect.any(Number),
      });
      expect(lastRun?.durationMs ?? 0).toBeGreaterThanOrEqual(
        programRun.end - programRun.start,
      );

      /* A release while a run is going: the run ends on its code, the next fails on the new. */
      const second = await probeDeployment(parent, probe, ROLES, {
        schedules: [
          tick({
            run: { schedule: { everyMs: 3_000 }, timeoutMs: 30_000 },
            workMs: 300,
            exitCode: 7,
          }),
        ],
      });
      /* Prepared first, then activated against a run with most of its fifteen seconds ahead. */
      const secondRelease = await prepareProbeRelease(second, SECOND);
      const going = (
        await untilRead(
          () => runsOf(first),
          (runs) =>
            runs.some((run) => run.end === null && Date.now() - run.start < 3_000),
          30_000,
          'a run that started less than three seconds ago',
        )
      ).find((run) => run.end === null);
      if (!going) throw new Error('no run in progress');
      await activateProbeRelease(second, secondRelease);
      const activatedAt = Date.now();
      expect(await installed(timer)).toContain('OnUnitActiveSec=3000ms');
      const goingEnded = (
        await untilRead(
          () => runsOf(first),
          (runs) =>
            runs.some((run) => run.invocation === going.invocation && run.end !== null),
          20_000,
          'the run the release met ended',
        )
      ).find((run) => run.invocation === going.invocation);
      expect(goingEnded?.release).toBe(FIRST);
      expect(goingEnded?.end ?? 0).toBeGreaterThan(activatedAt);

      const failed = (
        await untilRead(
          () => runsOf(second),
          (runs) => runs.some((run) => run.release === SECOND && run.end !== null),
          30_000,
          'a run of the second release ended',
        )
      ).find((run) => run.release === SECOND && run.end !== null);
      const record = await untilRead(
        () => finished(second, unit),
        (value) => value?.invocationId === failed?.invocation,
        15_000,
        'the failed run recorded',
      );
      expect(record).toMatchObject({
        result: 'exit-code',
        exitCode: 'exited',
        exitStatus: '7',
      });
      /* The node reads the failed run as a failure with systemd's verdict, and the next run due. */
      const fallen = await untilRead(
        () => readRow(second, unit),
        (row) => row.state === 'failed',
        15_000,
        'the row reads failed between runs',
      );
      expect(fallen.incident).toBe('scheduled-run-exit-code/exited/7');
      expect(fallen.schedule.lastRun?.exitStatus).toBe('7');
      const nextRunAt = Date.parse(fallen.schedule.nextRunAt ?? '');
      expect(nextRunAt).toBeGreaterThan(Date.parse(fallen.capturedAt) - 1_000);
      expect(nextRunAt).toBeLessThan(Date.parse(fallen.capturedAt) + 4_000);

      /* Rollback: the first release's schedule and code are back. */
      const firstArtifact = await readFile(
        path.join(firstRelease.releaseRoot, '.release/systemd', timer),
        'utf8',
      );
      await activateProbeRelease(first, firstRelease);
      const rolledBackAt = Date.now();
      expect(await installed(timer)).toBe(firstArtifact);
      await untilRead(
        () => runsOf(first),
        (runs) => runs.some((run) => run.release === FIRST && run.start > rolledBackAt),
        40_000,
        'a run of the first release started after the rollback',
      );

      /* A release without the role: both units go, and systemd no longer knows them. */
      const third = await probeDeployment(parent, probe, ROLES);
      await activateProbeRelease(third, await prepareProbeRelease(third, THIRD));
      expect(await installed(timer)).toBeNull();
      expect(await installed(unit)).toBeNull();
      expect(await unitProperty(timer, 'LoadState')).toBe('not-found');
      expect((await readRow(third, unit)).state).toBe('missing');
    } finally {
      await removeProbeUnits([first.unitOf('api'), unit, timer]);
    }
  },
  300_000,
);

nativeTest(
  'a scheduled role that verifies by one run fails the release when the run fails, and the schedule before it stays armed',
  async () => {
    const parent = await roots.under('/run', 'devkit-probe-runtime-');
    const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const verified = (exitCode: number) =>
      tick({
        run: {
          schedule: { calendar: '*-01-01 00:00:00' },
          timeoutMs: 30_000,
          verify: 'run-once',
        },
        workMs: 200,
        exitCode,
      });
    const first = await probeDeployment(parent, probe, ROLES, {
      schedules: [verified(0)],
    });
    const unit = first.unitOf('tick');
    const timer = systemdTimerOf(unit);
    await adoptProbeUnits([first.unitOf('api'), unit, timer]);
    try {
      const firstRelease = await prepareProbeRelease(first, FIRST);
      await activateProbeRelease(first, firstRelease);
      expect((await runsOf(first)).map((run) => run.release)).toEqual([FIRST]);
      const armed = await installed(timer);

      const second = await probeDeployment(parent, probe, ROLES, {
        schedules: [verified(9)],
      });
      const refusal = await activateProbeRelease(
        second,
        await prepareProbeRelease(second, SECOND),
      ).then(
        () => null,
        (error: unknown) => {
          const causes: string[] = [];
          for (let at: unknown = error; at instanceof Error; at = at.cause)
            causes.push(at.message);
          return causes.join(' <- ');
        },
      );
      expect(refusal).toContain('scheduled-run-failed: tick');
      expect(refusal).toContain('exit status 9');
      expect(await installed(timer)).toBe(armed);
      expect(await unitProperty(timer, 'ActiveState')).toBe('active');
    } finally {
      await removeProbeUnits([first.unitOf('api'), unit, timer]);
    }
  },
  300_000,
);

nativeTest(
  'an interval role runs as it is armed and on its interval while the node reloads systemd more often than that',
  async () => {
    const parent = await roots.under('/run', 'devkit-probe-runtime-');
    const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const deployment = await probeDeployment(parent, probe, ROLES, {
      schedules: [
        tick({ run: { schedule: { everyMs: 4_000 }, timeoutMs: 30_000 }, workMs: 200 }),
      ],
    });
    const unit = deployment.unitOf('tick');
    const timer = systemdTimerOf(unit);
    await adoptProbeUnits([deployment.unitOf('api'), unit, timer]);
    /* Every release on a node reloads the manager; here one does every second. */
    const reloading = new AbortController();
    const reloads = (async () => {
      let count = 0;
      while (!reloading.signal.aborted) {
        await requireProcess(['systemctl', 'daemon-reload'], '/');
        count += 1;
        // sleeps: the pace of the reloads, shorter than the interval they must not postpone
        await Bun.sleep(1_000);
      }
      return count;
    })();
    try {
      const release = await prepareProbeRelease(deployment, FIRST);
      const armedAt = Date.now();
      await activateProbeRelease(deployment, release);
      const runs = await untilRead(
        () => runsOf(deployment),
        (seen) => seen.length >= 2,
        20_000,
        'two runs of an interval role under reloads',
      ).catch(async (error: unknown) => {
        throw new Error(`${String(error)}; ${await scheduleState(deployment, unit)}`);
      });
      expect(runs.every((run) => run.start >= armedAt)).toBe(true);
      reloading.abort();
      expect(await reloads).toBeGreaterThan(2);
    } finally {
      reloading.abort();
      await reloads;
      await removeProbeUnits([deployment.unitOf('api'), unit, timer]);
    }
  },
  300_000,
);

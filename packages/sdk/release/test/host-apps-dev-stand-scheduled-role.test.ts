import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
  HostAppsTimerObservation,
} from '../src/host-apps/driver-contract.ts';

const tempRoot = temporaryRoots();
const SERVICE = 'demo-app-sweep-dev.service';
const TIMER = 'demo-app-sweep-dev.timer';

function serviceRun(unit: string, activeState: string): HostAppsSystemdObservation {
  return {
    unit,
    loadState: 'loaded',
    activeState,
    subState: activeState === 'inactive' ? 'dead' : 'start',
    result: 'success',
    pid: 0,
    restarts: 0,
    activeEnterTimestampMonotonic: 0,
    cpuUsageNSec: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    cpuQuotaPercent: null,
    tasksCurrent: null,
  };
}

function timerDriver(
  timer: HostAppsTimerObservation | null,
  serviceState: string,
): HostAppsDriver {
  return {
    ...(timer === null ? {} : { observeTimer: async () => timer }),
    async observe(unit) {
      return serviceRun(unit, serviceState);
    },
    async restart() {},
    async journal() {
      return { status: 'ok', lines: [], cursor: '' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return true;
    },
  };
}

/** A stand with one scheduled role, its service and timer written as the stand renders them. */
async function scheduledStand() {
  const root = await tempRoot('dev-stand-scheduled-row-');
  const repoRoot = path.join(root, 'repo');
  const unitDir = path.join(root, 'units');
  await mkdir(repoRoot, { recursive: true });
  await mkdir(unitDir, { recursive: true });
  const plan = renderDevStandPlan({
    declaration: defineDevStand({
      id: 'demo-app',
      roles: [
        {
          id: 'sweep',
          cwd: '.',
          command: { executable: 'bun', args: ['run', 'sweep'] },
          memoryPause: { mode: 'keep', reason: 'a run a few seconds long' },
          schedule: { schedule: { calendar: '*-*-* 03:00:00' }, timeoutMs: 60_000 },
        },
      ],
    }),
    repoRoot,
    user: 'devuser',
    group: 'devgroup',
    resolvedExecutables: { sweep: '/usr/bin/bun' },
  });
  const [sweep] = plan.units;
  if (!sweep?.timer) throw new Error('fixture: the scheduled role renders a timer');
  await writeFile(path.join(unitDir, sweep.unit), sweep.contents);
  await writeFile(path.join(unitDir, sweep.timer.unit), sweep.timer.contents);
  return { profileFile: path.join(root, 'apps-profile.json'), unitDir };
}

async function sweepRow(
  timer: HostAppsTimerObservation | null,
  serviceState = 'inactive',
  options: { declaredInPolicy?: boolean } = {},
) {
  const stand = await scheduledStand();
  if (options.declaredInPolicy)
    await writeFile(
      path.join(path.dirname(stand.profileFile), 'dev-stands.json'),
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false },
        stands: [
          {
            id: 'demo-app',
            projectId: 'demo-app',
            projectRoot: path.join(path.dirname(stand.profileFile), 'repo'),
            roles: [{ id: 'sweep', kind: 'systemd', unit: SERVICE }],
          },
        ],
      }),
    );
  const operator = withSystemdDevStandsObservation(
    {
      async snapshot() {
        return HostAppsSnapshotSchema.parse({
          schema: 'host-apps-snapshot/v3',
          node: null,
          catalogRevision: 1,
          revisionSha256: 'a'.repeat(64),
          capturedAt: '2026-12-08T18:00:00.000Z',
          outcome: 'ok',
          rows: [],
          errors: [],
        });
      },
    },
    {
      profileFile: stand.profileFile,
      systemdUnitDir: stand.unitDir,
      driver: timerDriver(timer, serviceState),
      now: () => new Date('2026-12-08T18:00:00.000Z'),
      readUptimeSeconds: async () => 1_000,
    },
  );
  const snapshot = await operator.snapshot();
  const row = snapshot.rows.find((entry) => entry.unit === SERVICE);
  return { snapshot, row };
}

const timerOf = (
  overrides: Partial<HostAppsTimerObservation>,
): HostAppsTimerObservation => ({
  timer: TIMER,
  loadState: 'loaded',
  activeState: 'active',
  nextElapseRealtimeUsec: Date.parse('2026-12-09T03:00:00.000Z') * 1_000,
  nextElapseMonotonicUsec: null,
  ...overrides,
});

test('the row of a stand scheduled role reads its timer: scheduled, stopped after down, missing without its file', async () => {
  const armed = await sweepRow(timerOf({}));
  expect(armed.snapshot.outcome).toBe('ok');
  expect(armed.row).toMatchObject({
    state: 'scheduled',
    incident: null,
    schedule: {
      timer: TIMER,
      armed: true,
      nextRunAt: '2026-12-09T03:00:00.000Z',
      running: false,
      lastRun: null,
    },
  });

  /* A run going: the service is activating (a oneshot runs while it starts). */
  const going = await sweepRow(timerOf({}), 'activating');
  expect(going.row).toMatchObject({ state: 'running', schedule: { running: true } });

  const stopped = await sweepRow(
    timerOf({ activeState: 'inactive', nextElapseRealtimeUsec: null }),
  );
  expect(stopped.row).toMatchObject({ state: 'stopped', incident: 'timer-not-armed' });

  const missing = await sweepRow(
    timerOf({
      loadState: 'not-found',
      activeState: 'inactive',
      nextElapseRealtimeUsec: null,
    }),
  );
  expect(missing.row).toMatchObject({ state: 'missing', incident: 'timer-missing' });
});

test('a scheduled role dev-stands.json names reads its timer too: scheduled while armed, not stopped', async () => {
  const armed = await sweepRow(timerOf({}), 'inactive', { declaredInPolicy: true });
  expect(armed.snapshot.outcome).toBe('ok');
  expect(armed.row).toMatchObject({
    state: 'scheduled',
    incident: null,
    schedule: { timer: TIMER, armed: true },
  });
});

test('a stand scheduled role on a driver that reads no timer is not judged', async () => {
  const { snapshot, row } = await sweepRow(null);
  expect(snapshot.outcome).toBe('degraded');
  expect(row).toMatchObject({
    state: 'observer-unknown',
    incident: 'observation-failed',
  });
});

test('a completed Type=oneshot RemainAfterExit=yes DEV job unit is reported as running without looking for a missing timer', async () => {
  const root = await tempRoot('dev-stand-oneshot-job-row-');
  const repoRoot = path.join(root, 'repo');
  const unitDir = path.join(root, 'units');
  await mkdir(repoRoot, { recursive: true });
  await mkdir(unitDir, { recursive: true });
  const plan = renderDevStandPlan({
    declaration: defineDevStand({
      id: 'demo-app',
      roles: [
        {
          id: 'migrate',
          cwd: '.',
          command: { executable: 'bun', args: ['run', 'db:deploy'] },
          memoryPause: { mode: 'keep', reason: 'startup migration job' },
          job: { timeoutMs: 120_000 },
        },
      ],
    }),
    repoRoot,
    user: 'devuser',
    group: 'devgroup',
    resolvedExecutables: { migrate: '/usr/bin/bun' },
  });
  const [jobUnit] = plan.units;
  if (!jobUnit) throw new Error('fixture: expected rendered DEV job unit');
  expect(jobUnit.timer).toBeNull();
  await writeFile(path.join(unitDir, jobUnit.unit), jobUnit.contents);

  let timerLookups = 0;
  const completedJobObservation: HostAppsSystemdObservation = {
    unit: jobUnit.unit,
    loadState: 'loaded',
    activeState: 'active',
    subState: 'exited',
    result: 'success',
    pid: 0,
    restarts: 0,
    activeEnterTimestampMonotonic: 500_000_000,
    cpuUsageNSec: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    cpuQuotaPercent: null,
    tasksCurrent: null,
  };
  const driver: HostAppsDriver = {
    async observeTimer() {
      timerLookups += 1;
      return timerOf({ loadState: 'not-found', activeState: 'inactive' });
    },
    async observe() {
      return completedJobObservation;
    },
    async restart() {},
    async journal() {
      return { status: 'ok', lines: [], cursor: '' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return true;
    },
  };
  const operator = withSystemdDevStandsObservation(
    {
      async snapshot() {
        return HostAppsSnapshotSchema.parse({
          schema: 'host-apps-snapshot/v3',
          node: null,
          catalogRevision: 1,
          revisionSha256: 'a'.repeat(64),
          capturedAt: '2026-12-10T08:00:00.000Z',
          outcome: 'ok',
          rows: [],
          errors: [],
        });
      },
    },
    {
      profileFile: path.join(root, 'apps-profile.json'),
      systemdUnitDir: unitDir,
      driver,
      now: () => new Date('2026-12-10T08:00:00.000Z'),
      readUptimeSeconds: async () => 1_000,
    },
  );
  const snapshot = await operator.snapshot();
  const row = snapshot.rows.find((entry) => entry.unit === jobUnit.unit);
  expect(timerLookups).toBe(0);
  expect(snapshot.outcome).toBe('ok');
  expect(row).toMatchObject({
    unit: jobUnit.unit,
    state: 'running',
    incident: null,
  });
  expect(row?.schedule).toBeUndefined();
});

import { expect, test } from 'bun:test';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { observeSystemdUnit } from '../src/adapters/systemd-host-observe.ts';
import { runStageCommand } from '../src/engine/command.ts';
import { readSystemdResources } from '../src/epochs/systemd-resources.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import {
  createActivationSetIdentity,
  processSnapshotEpochStartMs,
  type ReleaseProcessSnapshot,
  sameProcessStartTime,
} from '../src/process/process-binding.ts';
import { ReleaseLifecycleEventPayloadSchema } from '../src/release/lifecycle-events-contract.ts';

const roots = temporaryRoots();
const linuxTest = testRequiring(needs.linux());
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const milliseconds = Date.parse('2026-10-24T01:46:21Z');
function snapshot(): ReleaseProcessSnapshot {
  return {
    pid: 42,
    restartCount: 0,
    startedAt: 9006453200,
    startTime: {
      status: 'known',
      value: 9006453200,
      domain: 'monotonic',
      unit: 'microseconds',
      bootId: 'de266c80-c72a-41c7-8e30-b0bb59d4eca6',
    },
    status: 'online',
    cwd: '/srv/sample',
    executable: '/srv/sample/app',
    releaseSha: 'a'.repeat(40),
    releaseRoot: `/srv/sample/releases/${'a'.repeat(40)}`,
    definitionCanonical: true,
  };
}

test('historical monotonic starts remain unknown without a measured wall-clock anchor', () => {
  expect(processSnapshotEpochStartMs(snapshot())).toBeNull();
  expect(
    processSnapshotEpochStartMs({
      ...snapshot(),
      epochStart: {
        status: 'known',
        milliseconds,
        source: 'systemd-exec-main-start-timestamp',
      },
    }),
  ).toBe(milliseconds);
  expect(
    processSnapshotEpochStartMs({
      ...snapshot(),
      startTime: {
        status: 'known',
        value: milliseconds,
        domain: 'unix-epoch',
        unit: 'milliseconds',
      },
      startedAt: milliseconds,
    }),
  ).toBe(milliseconds);
  expect(
    processSnapshotEpochStartMs({
      ...snapshot(),
      epochStart: { status: 'unavailable', reason: 'unreadable' },
    }),
  ).toBeNull();
  expect(processSnapshotEpochStartMs({ ...snapshot(), status: 'inactive' })).toBeNull();
  expect(
    processSnapshotEpochStartMs({
      ...snapshot(),
      epochStart: {
        status: 'known',
        milliseconds: 0,
        source: 'systemd-exec-main-start-timestamp',
      },
    }),
  ).toBeNull();
});

function fields(pid: number, extra: Record<string, string> = {}) {
  return Object.entries({
    Id: 'sample.service',
    LoadState: 'loaded',
    ActiveState: 'active',
    SubState: 'running',
    MainPID: String(pid),
    NRestarts: '0',
    ExecMainStartTimestampMonotonic: '9006453200',
    ExecMainStartTimestamp: 'Sat 2026-10-24 01:46:21 UTC',
    ...extra,
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

linuxTest(
  'the native process reader binds both clocks to the same observed PID',
  async () => {
    const root = await roots('systemd-start-clock-');
    for (const changed of [false, true]) {
      let reads = 0;
      const observed = await observeSystemdUnit(
        {
          systemdRoot: root,
          run: async () => {},
          capture: async () => ({
            exitCode: 0,
            stdout: fields(process.pid + (reads++ > 0 && changed ? 1 : 0)),
            stderr: '',
          }),
        },
        'sample.service',
      );
      expect(observed.startTime?.status).toBe('known');
      expect(observed.startedAt).toBe(9006453200);
      expect(observed.epochStart?.status).toBe(changed ? 'unavailable' : 'known');
    }
  },
);

linuxTest('unreported native start clocks remain unavailable', async () => {
  const root = await roots('systemd-start-missing-');
  const missingClocks: Record<string, string>[] = [
    { ExecMainStartTimestamp: '' },
    { MainPID: '0' },
    { ActiveState: 'inactive', SubState: 'dead' },
    { ExecMainStartTimestampMonotonic: '0' },
  ];
  for (const extra of missingClocks) {
    const observed = await observeSystemdUnit(
      {
        systemdRoot: root,
        run: async () => {},
        capture: async () => ({
          exitCode: 0,
          stdout: fields(process.pid, extra),
          stderr: '',
        }),
      },
      'sample.service',
    );
    expect(observed.epochStart?.status).toBe('unavailable');
  }
});

linuxTest(
  'a failed confirmation retains the reason and cannot establish a start',
  async () => {
    const root = await roots('systemd-start-confirmation-');
    let reads = 0;
    const observed = await observeSystemdUnit(
      {
        systemdRoot: root,
        run: async () => {},
        capture: async () => {
          if (reads++ > 0) throw new Error('confirmation canary');
          return { exitCode: 0, stdout: fields(process.pid), stderr: '' };
        },
      },
      'sample.service',
    );
    expect(observed.epochStart?.status).toBe('unavailable');
    if (observed.epochStart?.status !== 'unavailable')
      throw new Error('A failed confirmation was accepted');
    expect(observed.epochStart.reason).toContain('confirmation canary');
  },
);

nativeTest(
  'a real systemd predecessor keeps its measured start across process replacement',
  async () => {
    const unit = `devkit-epoch-${crypto.randomUUID()}.service`;
    const runtime = {
      systemdRoot: '/etc/systemd',
      run: runStageCommand,
      capture: runStageCommand,
    };
    const driver = createDefaultHostAppsDriver();
    try {
      await requireProcess(
        [
          'systemd-run',
          '--unit',
          unit,
          '--collect',
          '--property=Type=simple',
          '--',
          '/usr/bin/sleep',
          '60',
        ],
        process.cwd(),
      );
      await until(
        async () => (await driver.observe(unit)).activeState === 'active',
        5000,
        'owned unit became active',
      );
      const before = await observeSystemdUnit(runtime, unit);
      expect(before.epochStart?.status).toBe('known');
      const preserved = {
        ...snapshot(),
        pid: before.pid,
        startedAt: before.startedAt,
        startTime: before.startTime,
        epochStart: before.epochStart,
      };
      const original = JSON.stringify(preserved);
      const started = processSnapshotEpochStartMs(preserved);
      expect(started).not.toBeNull();
      expect(Date.now() - (started ?? Number.NaN)).toBeGreaterThanOrEqual(0);
      const resources = await readSystemdResources([
        { id: 'worker', unit, logRelativePath: null },
      ]);
      expect(resources.unavailable).toEqual([]);
      expect(resources.rows[0]?.pid).toBe(before.pid);
      expect(resources.rows[0]?.uptimeMs).toBeGreaterThan(0);
      await requireProcess(['systemctl', 'restart', unit], process.cwd());
      const after = await observeSystemdUnit(runtime, unit);
      expect(after.pid).not.toBe(before.pid);
      expect(JSON.stringify(preserved)).toBe(original);
      expect(sameProcessStartTime(preserved, { ...preserved, ...after })).toBe(false);
      // The release event schema carries the exact before snapshot rather than resampling it.
      const activation = {
        schemaVersion: 2,
        planDigest: 'b'.repeat(64),
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['worker'],
        actions: { worker: 'reconcile' },
        decisions: { worker: { action: 'reconcile', reason: 'target-binding-change' } },
        bindings: {},
        activationSet: createActivationSetIdentity({
          logicalReleaseSha: 'a'.repeat(40),
          bindings: {},
        }),
        before: { worker: preserved },
        after: {},
        supervisorStates: {},
        operations: [],
        activatedAt: new Date().toISOString(),
      };
      const shape = ReleaseLifecycleEventPayloadSchema.shape.processActivation.unwrap();
      const carried = shape.safeParse(activation);
      if (!carried.success) throw new Error(carried.error.message);
      expect(carried.success).toBe(true);
      if (carried.data === null) throw new Error('Activation evidence is missing');
      expect(processSnapshotEpochStartMs(carried.data.before.worker)).toBe(started);
    } finally {
      const stopped = await runProcess(['systemctl', 'stop', unit], process.cwd());
      expect(stopped.exitCode).toBe(0);
    }
  },
  20000,
);

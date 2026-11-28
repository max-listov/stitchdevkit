import { describe, expect, test } from 'bun:test';
import {
  createAppsConsoleModel,
  reconcileAppsCollection,
} from '../src/apps/console-model.ts';
import { renderAppsSnapshot } from '../src/apps/presenters.ts';
import type { createPm2HostAppsOperator } from '../src/host-apps/pm2/adapter.ts';
import { createBoundedPm2Observer } from '../src/host-apps/pm2/observer.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { observeHostAppsRestart } from '../src/host-apps/restart-observation.ts';
import {
  fixturePm2Scope,
  pm2ControllerFixture,
  pm2OperatorFixture,
} from './fixtures/pm2-scoped-capture.ts';

const profile = HostAppsProfileSchema.parse({
  schema: 'host-apps-profile/v1',
  mode: 'pm2',
  nodeId: 'NODE-ALPHA',
  environment: 'development',
  stateRoot: '/Users/example-user/Library/Application Support/Example Runtime/apps/state',
});

function processFixture(input: {
  pid?: number;
  restartTime?: number;
  uptime?: number;
  status?: string;
}) {
  return {
    name: 'example-app',
    pid: input.pid ?? 410,
    pm_id: 7,
    monit: { memory: 64 * 1_048_576, cpu: 12.5 },
    pm2_env: {
      status: input.status ?? 'online',
      restart_time: input.restartTime ?? 2,
      pm_uptime: input.uptime ?? Date.parse('2026-08-23T15:00:00.000Z'),
      pm_cwd: '/Users/example-user/work/projects/example-app',
      pm_exec_path: '/opt/homebrew/bin/bun',
    },
  };
}

const RELEASE_SHA = 'a'.repeat(40);
const RELEASE_ROOT = `/srv/example-app/releases/${RELEASE_SHA}`;

function boundProcess(input: Parameters<typeof processFixture>[0] = {}) {
  const fixture = processFixture(input);
  return {
    ...fixture,
    pm2_env: {
      ...fixture.pm2_env,
      DEVKIT_RELEASE_SHA: RELEASE_SHA,
      DEVKIT_RELEASE_ROOT: RELEASE_ROOT,
    },
  };
}

describe('transitional PM2 host apps adapter', () => {
  test('cluster workers keep distinct selectors across reorder and exact control keeps alias ambiguity', async () => {
    let workers = [
      boundProcess({ pid: 410 }),
      { ...boundProcess({ pid: 420 }), pm_id: 8 },
    ];
    const mutations: string[][] = [];
    const operator = pm2OperatorFixture({
      profile,
      sleep: async () => undefined,
      capture: async ({ args }) => {
        if (args[0] === 'restart') {
          mutations.push(args);
          workers = workers.map((worker) =>
            String(worker.pm_id) === args[1]
              ? { ...worker, pid: worker.pid + 1 }
              : worker,
          );
        }
        return { exitCode: 0, stdout: JSON.stringify(workers), stderr: '' };
      },
    });
    const snapshot = await operator.snapshot();
    expect(snapshot.outcome).toBe('ok');
    expect(new Set(snapshot.rows.map((row) => row.selector)).size).toBe(2);
    expect(renderAppsSnapshot(snapshot)).toContain('example-app/main #7');
    expect(renderAppsSnapshot(snapshot)).toContain('example-app/main #8');
    const model = createAppsConsoleModel(80, 24);
    reconcileAppsCollection(model, snapshot);
    const selected = model.collection.selectedKey;
    workers.reverse();
    reconcileAppsCollection(model, await operator.snapshot());
    expect(model.collection.selectedKey).toBe(selected);
    expect((await operator.restart('example-app')).status).toBe('ambiguous-target');
    expect(mutations).toEqual([]);
    if (!selected) throw new Error('Cluster selection absent');
    expect((await operator.restart(selected)).status).toBe('restarted');
    expect(mutations).toEqual([['restart', '7']]);
  });
  test('a malformed neighbour remains visible as an error without hiding valid rows or authorizing control', async () => {
    const calls: string[][] = [];
    const capture = async (input: { args: string[] }) => {
      calls.push(input.args);
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify([
          { ...processFixture({}), pid: undefined },
          { ...processFixture({ pid: 411 }), name: 'worker', pm_id: 8 },
        ]),
      };
    };
    const operator = pm2OperatorFixture({ profile, capture });
    const snapshot = await operator.snapshot();
    expect(snapshot.outcome).toBe('degraded');
    expect(snapshot.errors).toHaveLength(1);
    expect(snapshot.rows.map((row) => row.alias)).toEqual(['worker']);
    const observed = await createBoundedPm2Observer({ capture }).observeMany([
      'worker',
      'example-app',
      'absent',
    ]);
    expect(observed.get('worker')?.status).toBe('running');
    expect(observed.get('example-app')?.status).toBe('unavailable');
    expect(observed.get('absent')?.status).toBe('missing');
    await operator.restart('example-app');
    await pm2ControllerFixture({ capture }).restart({
      processName: 'example-app',
      expectedReleaseSha: RELEASE_SHA,
      expectedReleaseRoot: RELEASE_ROOT,
    });
    expect(calls.every((args) => args[0] === 'jlist')).toBe(true);
  });

  test('a stopped process without a pid does not hide its running neighbours', async () => {
    const stopped = { ...processFixture({ status: 'stopped' }), pid: undefined };
    const running = { ...processFixture({ pid: 411 }), name: 'worker', pm_id: 8 };
    const capture = async () => ({
      exitCode: 0,
      stdout: JSON.stringify([stopped, running]),
      stderr: '',
    });
    const snapshot = await pm2OperatorFixture({ profile, capture }).snapshot();
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.rows).toHaveLength(2);
    expect(snapshot.rows[0]).toMatchObject({
      alias: 'example-app',
      /* PM2 holds it and it does not run; `missing` says the manager has no such process. */
      state: 'stopped',
      pid: null,
    });
    expect(snapshot.rows[1]).toMatchObject({
      alias: 'worker',
      state: 'running',
      pid: 411,
    });
    const observed = await createBoundedPm2Observer({ capture }).observeMany([
      'example-app',
      'worker',
    ]);
    expect(observed.get('example-app')).toMatchObject({ status: 'stopped', pid: null });
    expect(observed.get('worker')).toMatchObject({ status: 'running', pid: 411 });
  });

  test('an online process without a pid remains invalid observation', async () => {
    const operator = pm2OperatorFixture({
      profile,
      capture: async () => ({
        exitCode: 0,
        stdout: JSON.stringify([{ ...processFixture({}), pid: undefined }]),
        stderr: '',
      }),
    });
    expect(await operator.snapshot()).toMatchObject({ outcome: 'degraded', rows: [] });
  });

  test('projects every declared PM2 process from one manager RPC', async () => {
    let captures = 0;
    const observer = createBoundedPm2Observer({
      capture: async () => {
        captures += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            processFixture({}),
            { ...processFixture({ pid: 411 }), name: 'worker' },
          ]),
          stderr: '',
        };
      },
    });
    const observed = await observer.observeMany(['worker', 'example-app', 'example-app']);
    expect(captures).toBe(1);
    expect(observed.get('example-app')).toMatchObject({ status: 'running', pid: 410 });
    expect(observed.get('worker')).toMatchObject({ status: 'running', pid: 411 });
  });

  test('projects real PM2 state and bounds logs and exact restart by current instance', async () => {
    let current = processFixture({});
    const calls: string[][] = [];
    const capture: NonNullable<
      Parameters<typeof createPm2HostAppsOperator>[0]['capture']
    > = async (input) => {
      calls.push([input.command, ...input.args]);
      if (input.args[0] === 'jlist') {
        const moduleProcess = {
          ...processFixture({ pid: 100 }),
          name: 'pm2-logrotate',
          pm_id: 0,
          pm2_env: {
            ...processFixture({ pid: 100 }).pm2_env,
            axm_options: { isModule: true },
          },
        };
        return {
          exitCode: 0,
          stdout: JSON.stringify([moduleProcess, current]),
          stderr: '',
        };
      }
      if (input.args[0] === 'logs') {
        return {
          exitCode: 0,
          stdout:
            '/Users/example-user/.pm2/logs/example-app-out.log last 2 lines:\nfirst\nsecond\n',
          stderr: '',
        };
      }
      if (input.args[0] === 'restart') {
        current = processFixture({
          pid: 411,
          restartTime: 3,
          uptime: Date.parse('2026-08-23T16:00:00.000Z'),
        });
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    };
    const operator = pm2OperatorFixture({
      profile,
      capture,
      now: () => new Date('2026-08-23T16:00:01.000Z'),
      sleep: async () => undefined,
    });
    const snapshot = await operator.snapshot();
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]).toMatchObject({
      alias: 'example-app',
      process: 'main',
      state: 'running',
      pid: 410,
      restarts: 2,
      cpuPercent: 12.5,
      memoryCurrentBytes: 64 * 1_048_576,
      contract: 'pm2',
    });
    expect(snapshot.rows[0]?.metricEvidence).toMatchObject({
      cpuUsageNSec: { status: 'unsupported', source: 'pm2-process' },
      cpuPercent: { status: 'measured', source: 'pm2-process' },
      memoryCurrentBytes: { status: 'measured', source: 'pm2-process' },
      memoryPeakBytes: { status: 'unsupported', source: 'pm2-process' },
    });
    const logs = await operator.logSlice('example-app', 1);
    expect(logs.status).toBe('ok');
    if (logs.status === 'ok') expect(logs.lines).toEqual(['second']);
    expect(await operator.failureEventSlice('example-app')).toEqual({
      schema: 'host-app-failure-event-slice/v1',
      status: 'unavailable',
      reason: 'unsupported-contract',
    });
    expect((await operator.restart('example-app')).status).toBe('restarted');
    expect(calls).toContainEqual(['pm2', 'restart', '7']);
    expect(calls.every((call) => call[0] === 'pm2')).toBe(true);
  });

  test('refuses restart when PM2 instance changes between selection and mutation', async () => {
    let reads = 0;
    let mutations = 0;
    const capture: NonNullable<
      Parameters<typeof createPm2HostAppsOperator>[0]['capture']
    > = async (input) => {
      if (input.args[0] === 'jlist') {
        reads += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            processFixture({
              pid: reads === 1 ? 410 : 999,
              uptime: reads === 1 ? undefined : Date.parse('2026-08-23T16:00:00.000Z'),
            }),
          ]),
          stderr: '',
        };
      }
      mutations += 1;
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const operator = pm2OperatorFixture({ profile, capture });
    expect(await operator.restart('example-app')).toEqual({ status: 'stale-revision' });
    expect(mutations).toBe(0);
  });

  test('reports a typed degraded snapshot when PM2 is unavailable', async () => {
    const operator = pm2OperatorFixture({
      profile,
      capture: async () => ({ exitCode: 127, stdout: '', stderr: 'not found' }),
    });
    expect(await operator.snapshot()).toMatchObject({
      outcome: 'degraded',
      rows: [],
      errors: [{ deployment: 'NODE-ALPHA', outcome: 'adapter-unavailable' }],
    });
  });

  /*
   * The positive half of the refusal above. A degraded snapshot with no rows only
   * means something if a healthy snapshot with no rows looks different: read alone,
   * `rows: []` is the same page whether PM2 is silent or simply running nothing, and
   * an operator would read "the fleet is empty" off a node whose supervisor is down.
   * The two answers are separated by `outcome` and by the error list, and this is
   * where that separation is asserted rather than assumed.
   */
  test('an empty PM2 is an ok snapshot, not the same page as an unavailable one', async () => {
    const operator = pm2OperatorFixture({
      profile,
      capture: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
    });
    expect(await operator.snapshot()).toMatchObject({
      outcome: 'ok',
      rows: [],
      errors: [],
    });
  });

  test('a target read says whether PM2 was silent or the target is simply not there', async () => {
    const silent = pm2OperatorFixture({
      profile,
      capture: async () => ({ exitCode: 127, stdout: '', stderr: 'not found' }),
    });
    const running = pm2OperatorFixture({
      profile,
      capture: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
    });
    expect(await silent.logSlice('example-app')).toMatchObject({
      status: 'unavailable',
      reason: 'inventory-unavailable',
    });
    expect(await silent.failureEventSlice('example-app')).toMatchObject({
      status: 'unavailable',
      reason: 'inventory-unavailable',
    });
    expect(await running.logSlice('example-app')).toMatchObject({
      status: 'unavailable',
      reason: 'target-unavailable',
    });
    expect(await running.failureEventSlice('example-app')).toMatchObject({
      status: 'unavailable',
      reason: 'target-unavailable',
    });
  });

  test('does not invent zero when PM2 omits live counters', async () => {
    const unmonitored = { ...processFixture({}), monit: {} };
    const operator = pm2OperatorFixture({
      profile,
      capture: async () => ({
        exitCode: 0,
        stdout: JSON.stringify([unmonitored]),
        stderr: '',
      }),
    });
    const snapshot = await operator.snapshot();
    expect(snapshot.rows[0]).toMatchObject({
      cpuPercent: null,
      memoryCurrentBytes: null,
      metricEvidence: {
        cpuPercent: { status: 'unavailable', source: 'pm2-process' },
        memoryCurrentBytes: { status: 'unavailable', source: 'pm2-process' },
      },
    });
  });
});

describe('bounded PM2 control adapter', () => {
  test('the final restart fence refuses release drift with an unchanged native process instance', async () => {
    const drifts: Array<'sha' | 'root' | 'neighbour'> = ['sha', 'root', 'neighbour'];
    for (const drift of drifts) {
      let reads = 0;
      let mutations = 0;
      const operator = pm2OperatorFixture({
        profile,
        sleep: async () => undefined,
        capture: async ({ args }) => {
          if (args[0] === 'restart') mutations++;
          reads++;
          const fixture = boundProcess();
          const changed = reads >= 3;
          const child = {
            ...fixture,
            pm2_env: {
              ...fixture.pm2_env,
              DEVKIT_RELEASE_SHA:
                changed && drift === 'sha' ? 'b'.repeat(40) : RELEASE_SHA,
              DEVKIT_RELEASE_ROOT:
                changed && drift === 'root' ? '/other/release' : RELEASE_ROOT,
            },
          };
          const rows =
            changed && drift === 'neighbour'
              ? [child, { ...boundProcess(), name: 'new-worker', pm_id: 8 }]
              : [child];
          return { exitCode: 0, stdout: JSON.stringify(rows), stderr: '' };
        },
      });
      const snapshot = await operator.snapshot();
      const row = snapshot.rows[0];
      if (!row) throw new Error('Fixture row absent');
      expect(
        (
          await operator.restart(
            row.selector,
            observeHostAppsRestart(snapshot, row) ?? undefined,
          )
        ).status,
      ).toBe('stale-revision');
      expect(mutations).toBe(0);
    }
  });
  test('replacement readiness cannot report a different release as the accepted restart', async () => {
    let mutated = false;
    const operator = pm2OperatorFixture({
      profile,
      sleep: async () => undefined,
      capture: async ({ args }) => {
        if (args[0] === 'restart') mutated = true;
        const fixture = boundProcess({ pid: mutated ? 411 : 410 });
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify([
            {
              ...fixture,
              pm2_env: {
                ...fixture.pm2_env,
                DEVKIT_RELEASE_SHA: mutated ? 'b'.repeat(40) : RELEASE_SHA,
              },
            },
          ]),
        };
      },
    });
    expect((await operator.restart('example-app')).status).toBe('not-ready');
    expect(mutated).toBe(true);
  });
  test('the observation accepted by a person rejects PID reuse and changed start before mutation', async () => {
    let current = boundProcess({ pid: 410, uptime: 100 });
    let mutations = 0;
    const capture = async (input: { args: string[] }) => {
      if (input.args[0] === 'restart') {
        mutations += 1;
        current = boundProcess({ pid: 411, uptime: 200 });
      }
      return { exitCode: 0, stdout: JSON.stringify([current]), stderr: '' };
    };
    const operator = pm2OperatorFixture({
      profile,
      capture,
      sleep: async () => undefined,
    });
    const snapshot = await operator.snapshot();
    const row = snapshot.rows[0];
    if (!row) throw new Error('Fixture row absent');
    const expected = observeHostAppsRestart(snapshot, row);
    if (!expected) throw new Error('Fixture process identity absent');
    current = boundProcess({ pid: 410, uptime: 101 });
    expect(await operator.restart(row.selector, expected)).toEqual({
      status: 'stale-revision',
    });
    expect(mutations).toBe(0);
    expect(
      await pm2ControllerFixture({ capture }).restart({
        processName: current.name,
        expectedReleaseSha: RELEASE_SHA,
        expectedReleaseRoot: RELEASE_ROOT,
        expectedInstance: expected.instance,
      }),
    ).toEqual({ status: 'stale-revision' });
    expect(mutations).toBe(0);
    current = boundProcess({ pid: 410, uptime: 100 });
    expect((await operator.restart(row.selector, expected)).status).toBe('restarted');
    expect(mutations).toBe(1);
  });
  test('restarts only the exact declared instance and waits for its replacement', async () => {
    let selected = boundProcess({});
    const neighbour = { ...boundProcess({ pid: 777 }), name: 'neighbour', pm_id: 8 };
    const calls: string[][] = [];
    const controller = pm2ControllerFixture({
      capture: async (input) => {
        calls.push([input.command, ...input.args]);
        if (input.args[0] === 'jlist') {
          return {
            exitCode: 0,
            stdout: JSON.stringify([selected, neighbour]),
            stderr: '',
          };
        }
        if (input.args[0] === 'restart') {
          selected = boundProcess({ pid: 411, restartTime: 3, uptime: 2 });
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
      sleep: async () => undefined,
    });

    expect(
      await controller.restart({
        processName: 'example-app',
        expectedReleaseSha: RELEASE_SHA,
        expectedReleaseRoot: RELEASE_ROOT,
        expectedInstance: {
          kind: 'pm2',
          scope: fixturePm2Scope(),
          managerId: selected.pm_id,
          pid: selected.pid,
          startedAt: selected.pm2_env.pm_uptime,
          restarts: selected.pm2_env.restart_time,
        },
      }),
    ).toEqual({ status: 'restarted' });
    expect(calls.filter((call) => call[1] === 'restart')).toEqual([
      ['pm2', 'restart', '7'],
    ]);
    expect(neighbour.pid).toBe(777);
    expect(neighbour.pm2_env.restart_time).toBe(2);
  });

  test('refuses stale or ambiguous instances before mutation', async () => {
    let reads = 0;
    let mutations = 0;
    const stale = pm2ControllerFixture({
      capture: async (input) => {
        if (input.args[0] === 'jlist') {
          reads += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              boundProcess({ pid: reads === 1 ? 410 : 999, uptime: reads }),
            ]),
            stderr: '',
          };
        }
        mutations += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(
      await stale.restart({
        processName: 'example-app',
        expectedReleaseSha: RELEASE_SHA,
        expectedReleaseRoot: RELEASE_ROOT,
      }),
    ).toEqual({ status: 'stale-revision' });
    expect(mutations).toBe(0);

    const ambiguous = pm2ControllerFixture({
      capture: async () => ({
        exitCode: 0,
        stdout: JSON.stringify([boundProcess({ pid: 410 }), boundProcess({ pid: 411 })]),
        stderr: '',
      }),
    });
    expect(
      await ambiguous.restart({
        processName: 'example-app',
        expectedReleaseSha: RELEASE_SHA,
        expectedReleaseRoot: RELEASE_ROOT,
      }),
    ).toEqual({ status: 'ambiguous-target' });
  });

  test('reports readiness timeout after a successful bounded mutation', async () => {
    const bound = boundProcess({});
    let restarts = 0;
    const controller = pm2ControllerFixture({
      capture: async (input) => {
        if (input.args[0] === 'restart') {
          restarts += 1;
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        return { exitCode: 0, stdout: JSON.stringify([bound]), stderr: '' };
      },
      sleep: async () => undefined,
    });
    expect(
      await controller.restart({
        processName: 'example-app',
        expectedReleaseSha: RELEASE_SHA,
        expectedReleaseRoot: RELEASE_ROOT,
      }),
    ).toEqual({ status: 'not-ready', reason: 'readiness-timeout' });
    expect(restarts).toBe(1);
  });
});

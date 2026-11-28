import { describe, expect, test } from 'bun:test';
import {
  RuntimeDefinitionSchema,
  RuntimeObservedIdentitySchema,
  type RuntimeTarget,
} from '../src/contract/runtime-owner.ts';
import { createContainerRuntimeAdapter } from '../src/runtime/driver/container-driver.ts';
import { createDarwinApplicationAdapter } from '../src/runtime/driver/darwin-app.ts';
import type { RuntimeTargetAdapter } from '../src/runtime/driver/drivers.ts';
import { createLaunchdRuntimeAdapter } from '../src/runtime/driver/launchd-driver.ts';
import { createPm2RuntimeAdapter } from '../src/runtime/driver/pm2-driver.ts';
import {
  startedAtFromEpochMs,
  startedAtFromEpochSeconds,
  startedAtFromTimestamp,
} from '../src/runtime/driver/start-time.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const FIRST = '2026-09-30T01:00:00.000Z';
const NEXT = '2026-09-30T02:00:00.000Z';
const fixtureNode = { nodeId: 'fixture-node', bootId: async () => 'fixture-boot' };
const signal = new AbortController().signal;

function declaration(target: RuntimeTarget) {
  const definition = RuntimeDefinitionSchema.parse({
    schema: 'runtime-definition/v1',
    id: 'start-time',
    revision: 1,
    label: 'Start time',
    actions: [
      {
        id: 'target',
        target,
        role: 'primary',
        ownership: 'owned',
        desired: 'running',
        readiness: { kind: 'none' },
      },
    ],
  });
  const action = definition.actions[0];
  if (!action) throw new Error('fixture action missing');
  return { action, definition };
}

async function read<T extends RuntimeTarget>(
  adapter: RuntimeTargetAdapter<T>,
  target: T,
) {
  if (!adapter.observe) throw new Error('observation required');
  const result = await adapter.observe({
    target,
    action: declaration(target).action,
    signal,
  });
  if (result.status !== 'running')
    throw new Error(`expected running, got ${result.status}`);
  return RuntimeObservedIdentitySchema.parse(result.identity);
}

describe('target-owned start times share one UTC ISO representation', () => {
  test('seconds, milliseconds and native timestamps agree without decoding a token', () => {
    expect(startedAtFromEpochMs(1790730000000)).toBe(FIRST);
    expect(startedAtFromEpochSeconds('1790730000.5673451')).toBe(
      '2026-09-30T01:00:00.567Z',
    );
    expect(startedAtFromTimestamp('Wed 2026-09-30 01:00:00 UTC')).toBe(FIRST);
    expect(startedAtFromTimestamp('2026-09-30T08:00:00.000+07:00')).toBe(FIRST);
    expect(startedAtFromTimestamp('2026-09-30T01:00:00.123456789Z')).toBe(
      '2026-09-30T01:00:00.123Z',
    );
  });

  test('missing, malformed, zero and engine zero-date times are null, never now', () => {
    for (const value of [undefined, '', 'unknown', '0001-01-01T00:00:00Z']) {
      expect(startedAtFromTimestamp(value)).toBeNull();
    }
    for (const value of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e30]) {
      expect(startedAtFromEpochMs(value)).toBeNull();
    }
    expect(startedAtFromEpochSeconds('opaque-birth')).toBeNull();
  });

  test('a historical identity is not rewritten on parse; a new ISO value is validated', () => {
    const historical = {
      nodeId: 'node',
      bootId: 'boot',
      targetIdentity: 'target',
      startToken: 'opaque',
      managerInvocation: null,
    };
    expect(RuntimeObservedIdentitySchema.parse(historical)).toEqual(historical);
    expect(
      RuntimeObservedIdentitySchema.parse({ ...historical, startedAt: null }).startedAt,
    ).toBeNull();
    expect(
      RuntimeObservedIdentitySchema.safeParse({ ...historical, startedAt: 'opaque' })
        .success,
    ).toBe(false);
  });
});

test('systemd reports its main process start, not activation completion or manager birth', async () => {
  const target: Extract<RuntimeTarget, { kind: 'systemd' }> = {
    kind: 'systemd',
    domain: 'system',
    osUid: null,
    unit: 'fixture.service',
  };
  let timestamp: string | undefined = 'Wed 2026-09-30 01:00:00 UTC';
  const adapter = createSystemdRuntimeAdapter({
    ...fixtureNode,
    command: hostCommandStub(async (request) => {
      expect(request.args).toContain(
        '--property=ActiveState,InvocationID,MainPID,ExecMainStartTimestamp,ActiveEnterTimestamp',
      );
      expect(request.env).toMatchObject({ LC_ALL: 'C', TZ: 'UTC' });
      return {
        exitCode: 0,
        stderr: '',
        stdout: `MainPID=42\nExecMainStartTimestamp=${timestamp ?? ''}\nActiveEnterTimestamp=Wed 2026-09-30 01:59:00 UTC\nInvocationID=opaque\nActiveState=active\n`,
      };
    }),
  });
  expect((await read(adapter, target)).startedAt).toBe(FIRST);
  expect((await read(adapter, target)).startedAt).toBe(FIRST);
  timestamp = 'Wed 2026-09-30 02:00:00 UTC';
  expect((await read(adapter, target)).startedAt).toBe(NEXT);
  timestamp = undefined;
  expect((await read(adapter, target)).startedAt).toBeNull();
  expect((await read(adapter, { ...target, unit: 'fixture.socket' })).startedAt).toBe(
    '2026-09-30T01:59:00.000Z',
  );
});

test('PM2 stop then start advances target uptime; repeated reads are stable', async () => {
  const target: Extract<RuntimeTarget, { kind: 'pm2' }> = {
    kind: 'pm2',
    managerScope: '/opt/fixture-pm2',
    osUid: 501,
    pmId: 0,
  };
  let running = true;
  let uptime = Date.parse(FIRST);
  const adapter = createPm2RuntimeAdapter({
    ...fixtureNode,
    pm2Command: '/opt/fixture-pm2/bin/pm2',
    command: hostCommandStub(async (request) => {
      if (request.args[0] === 'stop') running = false;
      if (request.args[0] === 'start') {
        running = true;
        uptime = Date.parse(NEXT);
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify([
          {
            pm_id: 0,
            pid: 42,
            pm2_env: { status: running ? 'online' : 'stopped', pm_uptime: uptime },
          },
        ]),
      };
    }),
  });
  const first = await read(adapter, target);
  expect(first.startedAt).toBe(FIRST);
  expect((await read(adapter, target)).startedAt).toBe(FIRST);
  const { action, definition } = declaration(target);
  expect(
    (await adapter.stop({ action, target, identity: first, force: false, signal }))
      .status,
  ).toBe('stopped');
  expect(
    (
      await adapter.start({
        action,
        target,
        definition,
        definitionId: definition.id,
        actionId: action.id,
        operationId: crypto.randomUUID(),
        signal,
      })
    ).identity?.startedAt,
  ).toBe(NEXT);
  expect((await read(adapter, target)).startedAt).toBe(NEXT);
});

test('container State.StartedAt is normalized without altering its opaque birth token', async () => {
  const target: Extract<RuntimeTarget, { kind: 'container' }> = {
    kind: 'container',
    engine: 'docker',
    managerScope: 'default',
    containerId: 'a'.repeat(64),
  };
  let timestamp = '2026-09-30T01:00:00.123456789Z';
  const adapter = createContainerRuntimeAdapter({
    ...fixtureNode,
    command: hostCommandStub(async () => ({
      exitCode: 0,
      stderr: '',
      stdout: `true ${timestamp}`,
    })),
  });
  const first = await read(adapter, target);
  expect(first.startedAt).toBe('2026-09-30T01:00:00.123Z');
  expect(first.startToken).toBe(timestamp);
  expect((await read(adapter, target)).startedAt).toBe(first.startedAt);
  timestamp = NEXT;
  expect((await read(adapter, target)).startedAt).toBe(NEXT);
  timestamp = '0001-01-01T00:00:00Z';
  expect((await read(adapter, target)).startedAt).toBeNull();
});

test('launchd reads target PID birth in UTC and admits unavailable ps as null', async () => {
  const target: Extract<RuntimeTarget, { kind: 'launchd' }> = {
    kind: 'launchd',
    domain: 'gui',
    osUid: 501,
    label: 'fixture',
  };
  let birth = 'Wed Sep 30 01:00:00 2026';
  let psExit = 0;
  const adapter = createLaunchdRuntimeAdapter({
    ...fixtureNode,
    command: hostCommandStub(async (request) => {
      if (request.command === '/bin/ps') {
        expect(request.args).toEqual(['-o', 'lstart=', '-p', '42']);
        expect(request.env).toMatchObject({ LC_ALL: 'C', TZ: 'UTC' });
        return { exitCode: psExit, stderr: '', stdout: birth };
      }
      return { exitCode: 0, stderr: '', stdout: 'pid = 42\nruns = 99\n' };
    }),
  });
  expect((await read(adapter, target)).startedAt).toBe(FIRST);
  expect((await read(adapter, target)).startedAt).toBe(FIRST);
  birth = 'Wed Sep 30 02:00:00 2026';
  expect((await read(adapter, target)).startedAt).toBe(NEXT);
  psExit = 1;
  expect((await read(adapter, target)).startedAt).toBeNull();
});

test('native app launchDate supplies both observed and started identity times', async () => {
  const target: Extract<RuntimeTarget, { kind: 'macos-app' }> = {
    kind: 'macos-app',
    bundleId: 'org.fixture.app',
    applicationPath: '/opt/fixture.app',
    guiSessionUid: 501,
    supportsAdditionalInstances: false,
  };
  let launchToken = String(Date.parse(FIRST) / 1_000);
  const adapter = createDarwinApplicationAdapter({
    ...fixtureNode,
    command: hostCommandStub(async () => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        status: 'reused',
        pid: 42,
        bundleId: target.bundleId,
        path: target.applicationPath,
        launchToken,
      }),
    })),
  });
  expect((await read(adapter, target)).startedAt).toBe(FIRST);
  expect((await read(adapter, target)).startedAt).toBe(FIRST);
  launchToken = String(Date.parse(NEXT) / 1_000);
  const { action, definition } = declaration(target);
  expect(
    (
      await adapter.start({
        action,
        target,
        definition,
        definitionId: definition.id,
        actionId: action.id,
        operationId: crypto.randomUUID(),
        signal,
      })
    ).identity?.startedAt,
  ).toBe(NEXT);
  launchToken = 'unknown';
  expect((await read(adapter, target)).startedAt).toBeNull();
});

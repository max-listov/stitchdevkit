import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import {
  DEFAULT_SYSTEMD_START_LIMIT,
  type SystemdManagedPolicy,
  SystemdManagedPolicySchema,
  systemdMemoryHighBytes,
} from '../src/contract/systemd-policy.ts';
import type { HostAppsSystemdObservation } from '../src/host-apps/driver-contract.ts';
import { systemdManagedPolicyMatches } from '../src/host-apps/systemd-observation.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/**
 * What a memory ceiling actually does, and what the unit is allowed to say
 * about what happens next.
 *
 * The reported shape was that `OOMPolicy=stop` suppresses `Restart=`, so a
 * spike ends as a permanent outage. Measured on systemd 255 with `MemoryMax`
 * and `MemorySwapMax=0`, that is not what happens: a cgroup kill sets
 * `Result=oom-kill`, the unit enters `failed`, and `Restart=on-failure`
 * restarts it. What ends the service is the start rate limit — the unit stopped
 * with `Start request repeated too quickly` after three restarts inside its
 * window and never moved again — and until now no part of that limit was
 * declared, rendered or compared. It came from the host's
 * `DefaultStartLimitIntervalSec`/`DefaultStartLimitBurst`, which is the one
 * place a revision-bound unit is not allowed to get its reboot semantics from.
 */
const basePolicy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'always', delayMs: 2_000 },
  startLimit: DEFAULT_SYSTEMD_START_LIMIT,
} satisfies SystemdManagedPolicy;

function declaration(
  runtimeRoot: string,
  environmentFile: string,
  policy: SystemdManagedPolicy,
): BoundManagedApplicationReleaseInput['application'] {
  return {
    schema: 'managed-application-release/v1',
    id: 'ceiling-worker',
    packageRoot: '.',
    entrypoint: 'build-output',
    inputs: ['scripts/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['build-output'],
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'test:lifecycle',
      build: 'build',
    },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    stateRootEnvironment: ['RUNTIME_DATA_ROOT'],
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    routes: [],
    roles: [],
    runtime: {
      runtimeRoot,
      environmentFile,
      unit: 'ceiling-worker.service',
      launcher: '/usr/bin/bun',
      args: [],
      user: 'example',
      group: 'example',
      policy,
      nodeSockets: [],
      nodeDirectories: [],
      wireServices: [],
      probe: {
        kind: 'http',
        url: ['http:', '', `${['127', '0', '0', '1'].join('.')}:3000`, 'health'].join(
          '/',
        ),
        timeoutMs: 1_000,
      },
    },
  };
}

async function renderUnit(policy: SystemdManagedPolicy): Promise<string> {
  const fixture = await createReleaseFixture();
  const release = boundManagedApplicationRelease({
    application: declaration(fixture.runtimeRoot, fixture.environmentFile, policy),
    project: {
      ...fixture.project,
      /* systemd merges the streams, so the signal names the merged file. */
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    },
    observation: { deploymentId: 'primary', environment: 'production' },
    readiness: { async verify() {} },
  });
  const unit = createRevisionBoundSystemdUnits({
    issuedPorts: undefined,
    project: release.project,
    releaseSha: 'a'.repeat(40),
  })[0];
  if (!unit) throw new Error('Managed systemd unit was not rendered');
  return unit.contents;
}

function observation(
  input: Partial<HostAppsSystemdObservation>,
): HostAppsSystemdObservation {
  return {
    unit: 'ceiling-worker.service',
    loadState: 'loaded',
    activeState: 'active',
    subState: 'running',
    result: 'success',
    pid: 42,
    restarts: 0,
    activeEnterTimestampMonotonic: 1_000,
    cpuUsageNSec: 1n,
    memoryCurrentBytes: 1_024,
    memoryPeakBytes: 2_048,
    memoryHighBytes: 256 * 1_048_576,
    memoryLimitBytes: 256 * 1_048_576,
    memorySwapLimitBytes: 0,
    cpuQuotaPercent: 50,
    tasksCurrent: 3,
    tasksMax: 128,
    oomPolicy: 'stop',
    killMode: 'control-group',
    restart: 'always',
    restartDelayMs: 2_000,
    startLimitIntervalMs: 10_000,
    startLimitBurst: 5,
    ...input,
  };
}

function matches(
  observed: HostAppsSystemdObservation,
  policy: SystemdManagedPolicy,
): boolean {
  return systemdManagedPolicyMatches({
    memoryLimitBytes: 256 * 1_048_576,
    memoryHighBytes: observed.memoryHighBytes,
    memorySwapLimitBytes: observed.memorySwapLimitBytes,
    tasksMax: observed.tasksMax,
    oomPolicy: observed.oomPolicy,
    killMode: observed.killMode,
    restart: observed.restart,
    restartDelayMs: observed.restartDelayMs,
    startLimitIntervalMs: observed.startLimitIntervalMs,
    startLimitBurst: observed.startLimitBurst,
    policy,
  });
}

describe('a memory ceiling that comes back', () => {
  test('a policy written before the field parses to systemd own limit', () => {
    const legacy = SystemdManagedPolicySchema.parse({
      memoryHigh: 'memory-max',
      memorySwap: 'disabled',
      tasksMax: 128,
      oomPolicy: 'stop',
      killMode: 'control-group',
      restart: { condition: 'always', delayMs: 2_000 },
    });
    /*
     * The default is systemd's own, so nothing a manifest already declares
     * changes meaning. The point of the field is not a new behaviour: it is
     * that the behaviour stops being inherited from a host file.
     */
    expect(legacy.startLimit).toEqual({ intervalMs: 10_000, burst: 5 });
  });

  test('the declaration that never gives up is expressible and the schema keeps it', () => {
    const always = SystemdManagedPolicySchema.parse({
      ...basePolicy,
      startLimit: { intervalMs: 0, burst: 0 },
    });
    expect(always.startLimit).toEqual({ intervalMs: 0, burst: 0 });
    expect(() =>
      SystemdManagedPolicySchema.parse({
        ...basePolicy,
        startLimit: { intervalMs: -1, burst: 5 },
      }),
    ).toThrow();
    expect(() =>
      SystemdManagedPolicySchema.parse({
        ...basePolicy,
        startLimit: { intervalMs: 10_000, burst: 5, retries: 3 },
      }),
    ).toThrow();
  });

  test('the rendered unit carries the restart budget in its own bytes', async () => {
    const contents = await renderUnit(basePolicy);
    expect(contents).toContain('StartLimitIntervalSec=10000ms');
    expect(contents).toContain('StartLimitBurst=5');
    /* Both are `[Unit]` directives; in `[Service]` systemd ignores them. */
    const unitSection = contents.indexOf('[Unit]');
    const serviceSection = contents.indexOf('[Service]');
    expect(unitSection).toBeGreaterThanOrEqual(0);
    expect(contents.indexOf('StartLimitIntervalSec=')).toBeGreaterThan(unitSection);
    expect(contents.indexOf('StartLimitIntervalSec=')).toBeLessThan(serviceSection);
    expect(contents.indexOf('StartLimitBurst=')).toBeLessThan(serviceSection);
  });

  test('a target that must always come back renders a disabled rate limit', async () => {
    const contents = await renderUnit({
      ...basePolicy,
      startLimit: { intervalMs: 0, burst: 0 },
    });
    expect(contents).toContain('StartLimitBurst=0');
    expect(contents).toContain('StartLimitIntervalSec=0ms');
    /* Restart is still the project's to declare; the limit no longer overrides it. */
    expect(contents).toContain('Restart=always');
  });

  test('a declared throttle sits below the ceiling instead of on it', async () => {
    const ceiling = 256 * 1_048_576;
    expect(systemdMemoryHighBytes('memory-max', ceiling)).toBe(ceiling);
    expect(systemdMemoryHighBytes({ percentOfMax: 80 }, ceiling)).toBe(
      Math.floor(ceiling * 0.8),
    );
    const contents = await renderUnit({
      ...basePolicy,
      memoryHigh: { percentOfMax: 80 },
    });
    expect(contents).toContain(`MemoryHigh=${Math.floor(ceiling * 0.8)}`);
    expect(contents).toContain('MemoryMax=256M');
    /* Reclaim before the kill is the whole point: equal values reclaim nothing. */
    expect(Math.floor(ceiling * 0.8)).toBeLessThan(ceiling);
  });

  test('the ceiling declaration without headroom renders exactly what it did', async () => {
    const contents = await renderUnit(basePolicy);
    expect(contents).toContain('MemoryHigh=256M');
    expect(contents).toContain('MemoryMax=256M');
  });

  test('a percentage outside a throttle is refused by name', () => {
    for (const percentOfMax of [0, 100, 101, 12.5]) {
      expect(() =>
        SystemdManagedPolicySchema.parse({
          ...basePolicy,
          memoryHigh: { percentOfMax },
        }),
      ).toThrow();
    }
  });

  test('an effective start limit that drifted from the declaration is refused', () => {
    expect(matches(observation({}), basePolicy)).toBe(true);
    /* The host default winning over the declaration is exactly the drift. */
    expect(
      matches(observation({ startLimitBurst: 5 }), {
        ...basePolicy,
        startLimit: { intervalMs: 0, burst: 0 },
      }),
    ).toBe(false);
    expect(matches(observation({ startLimitIntervalMs: 30_000 }), basePolicy)).toBe(
      false,
    );
    /* A unit systemd could not report the limit for is not a match either. */
    expect(matches(observation({ startLimitBurst: null }), basePolicy)).toBe(false);
  });

  test('a declared throttle is compared against the bytes it declared', () => {
    const throttled = SystemdManagedPolicySchema.parse({
      ...basePolicy,
      memoryHigh: { percentOfMax: 80 },
    });
    const ceiling = 256 * 1_048_576;
    expect(
      matches(observation({ memoryHighBytes: Math.floor(ceiling * 0.8) }), throttled),
    ).toBe(true);
    /* A throttle sitting on the ceiling is the drift this catches. */
    expect(matches(observation({ memoryHighBytes: ceiling }), throttled)).toBe(false);
  });
});

describe('the unit path this proof depends on', () => {
  test('the fixture renders one managed systemd unit for the declared process', async () => {
    const contents = await renderUnit(basePolicy);
    expect(contents).toContain('[Service]');
    expect(contents).toContain('OOMPolicy=stop');
    expect(contents).toContain('MemorySwapMax=0');
    expect(path.isAbsolute('/usr/bin/bun')).toBe(true);
  });
});

test("a declared restart backoff is compared with the unit, the default one is the release renderer's", () => {
  const declared = SystemdManagedPolicySchema.parse({
    memoryHigh: 'memory-max',
    memorySwap: 'disabled',
    tasksMax: 128,
    oomPolicy: 'stop',
    killMode: 'control-group',
    restart: {
      condition: 'always',
      delayMs: 2_000,
      backoff: { maxDelayMs: 30_000, steps: 4 },
    },
  });
  const unit = (restartSteps: number, restartMaxDelayMs: number | null) =>
    systemdManagedPolicyMatches({
      memoryLimitBytes: 256 * 1_048_576,
      memoryHighBytes: 256 * 1_048_576,
      memorySwapLimitBytes: 0,
      tasksMax: 128,
      oomPolicy: 'stop',
      killMode: 'control-group',
      restart: 'always',
      restartDelayMs: 2_000,
      startLimitIntervalMs: 10_000,
      startLimitBurst: 5,
      restartSteps,
      restartMaxDelayMs,
      policy: declared,
    });
  expect(unit(4, 30_000)).toBe(true);
  expect(unit(5, 30_000)).toBe(false);
  expect(unit(4, 60_000)).toBe(false);
  /* Without a declared backoff a unit of an older release, which has none, is not drift. */
  const undeclared = SystemdManagedPolicySchema.parse({
    ...declared,
    restart: { condition: 'always', delayMs: 2_000 },
  });
  expect(
    systemdManagedPolicyMatches({
      memoryLimitBytes: 256 * 1_048_576,
      memoryHighBytes: 256 * 1_048_576,
      memorySwapLimitBytes: 0,
      tasksMax: 128,
      oomPolicy: 'stop',
      killMode: 'control-group',
      restart: 'always',
      restartDelayMs: 2_000,
      startLimitIntervalMs: 10_000,
      startLimitBurst: 5,
      restartSteps: 0,
      restartMaxDelayMs: null,
      policy: undeclared,
    }),
  ).toBe(true);
});

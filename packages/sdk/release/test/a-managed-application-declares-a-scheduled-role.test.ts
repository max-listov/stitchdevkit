import { beforeAll, describe, expect, test } from 'bun:test';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import type { ApplicationRole } from '../src/managed-application/application-role.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { managedLogNamespace } from '../src/supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnitsOf } from '../src/supervisor/systemd-schedule-units.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const policy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;

const readiness: ManagedBootProbe = { kind: 'application-state', timeoutMs: 5_000 };

const WORKER: ApplicationRole = {
  id: 'worker',
  entrypoint: 'build-output/worker.js',
  readiness,
  unit: 'shop-worker.service',
};
const TICK_RUN = {
  schedule: { calendar: '*-*-* 03:00:00', catchUp: true },
  timeoutMs: 600_000,
  verify: 'none',
} satisfies NonNullable<ApplicationRole['schedule']>;
const TICK: ApplicationRole = {
  id: 'tick',
  entrypoint: 'build-output/tick.js',
  unit: 'shop-tick.service',
  args: ['--once'],
  resourceBudget: { memoryMb: 128, cpuPercent: 12.5 },
  schedule: TICK_RUN,
};

function declaration(roles: readonly ApplicationRole[]) {
  return {
    schema: 'managed-application-release/v1',
    id: 'shop',
    packageRoot: '.',
    entrypoint: 'build-output/worker.js',
    inputs: ['scripts/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['build-output'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    stateRootEnvironment: [],
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    routes: [],
    roles,
    runtime: {
      unit: 'shop.service',
      launcher: '/usr/bin/bun',
      args: [],
      user: 'shop',
      group: 'shop',
      policy,
      probe: readiness,
    },
  };
}

/** The messages a declaration is refused with, or `[]` when it is accepted. */
function refusals(value: unknown): string[] {
  const parsed = ManagedApplicationReleaseDeclarationSchema.safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
}

let shared: Awaited<ReturnType<typeof createReleaseFixture>> | null = null;
beforeAll(async () => {
  shared = await createReleaseFixture();
});

describe('a scheduled role of a managed application', () => {
  test('becomes a schedule of the systemd supervisor and a scheduled target, not a process', () => {
    if (!shared) throw new Error('the shared fixture project is not built yet');
    const release = boundManagedApplicationRelease(
      {
        application: ManagedApplicationReleaseDeclarationSchema.parse(
          declaration([WORKER, TICK]),
        ),
        project: {
          ...shared.project,
          runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        },
        observation: { deploymentId: 'primary', environment: 'production' },
      },
      { runtimeRoot: '/srv/shop', environmentFile: '/etc/shop.env' },
    );
    const { project } = release;
    expect(project.processes.map((process) => process.name)).toEqual(['shop-worker']);
    const bindings = project.processSupervisor.runtimeBindings;
    if (bindings?.kind !== 'systemd') throw new Error('the supervisor is not systemd');
    expect(Object.keys(bindings.processes)).toEqual(['shop-worker']);
    expect(bindings.schedules).toEqual({
      'shop-tick': {
        unit: 'shop-tick.service',
        launcher: '/usr/bin/bun',
        launcherArgs: [],
        entrypoint: 'build-output/tick.js',
        args: ['--once'],
        cwd: '.',
        user: 'shop',
        group: 'shop',
        memoryMb: 128,
        cpuPercent: 13,
        policy,
        logNamespace: managedLogNamespace('shop-worker.service'),
        nodeSockets: [],
        nodeDirectories: [],
        run: TICK_RUN,
      },
    });
    const tick = project.runtimeManifest?.targets.find((target) => target.id === 'tick');
    expect(tick).toMatchObject({
      kind: 'systemd',
      unit: 'shop-tick.service',
      lifecycle: 'scheduled',
      probes: [],
      operator: { app: 'shop', process: 'shop-tick' },
    });
    const units = createScheduledSystemdUnitsOf({ project, releaseSha: 'a'.repeat(40) });
    expect(units.map((unit) => [unit.service.unit, unit.timer.unit])).toEqual([
      ['shop-tick.service', 'shop-tick.timer'],
    ]);
    expect(units[0]?.service.contents).toContain('Type=oneshot');
    expect(units[0]?.service.contents).toContain(
      `ExecStart=@"/srv/shop/releases/${'a'.repeat(40)}/.release/systemd/process-names/shop-tick" "/usr/bin/bun" "/srv/shop/releases/${'a'.repeat(40)}/build-output/tick.js" "--once"`,
    );
    /* The run is held to the application's policy and writes into its first role's journal namespace. */
    const service = units[0]?.service.contents.split('\n') ?? [];
    for (const directive of [
      'KillMode=control-group',
      'OOMPolicy=stop',
      'MemoryHigh=128M',
      'MemoryMax=128M',
      'MemorySwapMax=0',
      'CPUQuota=13%',
      'TasksMax=128',
      `LogNamespace=${managedLogNamespace('shop-worker.service')}`,
      'StandardOutput=journal',
    ])
      expect(service).toContain(directive);
    expect(units[0]?.timer.contents).toContain('OnCalendar=*-*-* 03:00:00');
    expect(units[0]?.timer.contents).toContain('Persistent=true');
    /*
     * The manifest tells a reader the journal the run writes into: `apps logs` asks that
     * namespace, where the run's own lines are, not the host journal with systemd's alone.
     */
    const manifest = createProductionRuntimeManifest({
      project,
      repositoryId: 'shop',
      placements: [],
      releaseSha: 'a'.repeat(40),
      previousSha: null,
    });
    const logOf = (id: string) => {
      const target = manifest?.targets.find((entry) => entry.id === id);
      return target?.kind === 'systemd' ? target.operator?.log : undefined;
    };
    expect(logOf('tick')).toEqual({
      kind: 'journal',
      namespace: managedLogNamespace('shop-worker.service'),
    });
    expect(logOf('tick')).toEqual(logOf('worker'));
  });

  test("reaches the application's node sockets only by the node's grant, as its roles do", () => {
    if (!shared) throw new Error('the shared fixture project is not built yet');
    const { project } = shared;
    const withSockets = declaration([WORKER, TICK]);
    const application = ManagedApplicationReleaseDeclarationSchema.parse({
      ...withSockets,
      runtime: { ...withSockets.runtime, nodeSockets: ['project-metrics'] },
    });
    const releaseOn = (grants: Record<string, string>) =>
      boundManagedApplicationRelease(
        {
          application,
          project: {
            ...project,
            runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
            nodeSocketGrants: grants,
          },
          observation: { deploymentId: 'primary', environment: 'production' },
        },
        { runtimeRoot: '/srv/shop', environmentFile: '/etc/shop.env' },
      ).project;
    /* The node answered, and offers no such socket. */
    const ungranted = releaseOn({});
    const bindings = ungranted.processSupervisor.runtimeBindings;
    if (bindings?.kind !== 'systemd') throw new Error('the supervisor is not systemd');
    expect(bindings.schedules?.['shop-tick']?.nodeSockets).toEqual(['project-metrics']);
    expect(() =>
      createScheduledSystemdUnitsOf({ project: ungranted, releaseSha: 'a'.repeat(40) }),
    ).toThrow('node-socket-capability-unavailable: project-metrics');
    const granted = releaseOn({ 'project-metrics': '/run/node-metrics/metrics.sock' });
    expect(
      createScheduledSystemdUnitsOf({ project: granted, releaseSha: 'a'.repeat(40) }).map(
        (unit) => unit.service.unit,
      ),
    ).toEqual(['shop-tick.service']);
  });

  test('refuses what only a running process has, being first, a route and a dependant', () => {
    expect(refusals(declaration([WORKER, TICK]))).toEqual([]);
    expect(refusals(declaration([TICK, WORKER]))).toContain(
      "role tick is scheduled and is the application's first role, the one process its passport binds; declare a continuous role first",
    );
    expect(
      refusals(
        declaration([WORKER, { ...TICK, portEnvironmentName: 'TICK_PORT', readiness }]),
      ),
    ).toEqual([
      'role tick is scheduled and declares a port, and nothing listens between its runs',
      'role tick is scheduled and declares readiness, and a run proves itself by ending with code 0, which systemd records',
    ]);
    expect(refusals(declaration([WORKER, { ...TICK, successExitCodes: [143] }]))).toEqual(
      [
        'role tick is scheduled and declares exit codes of a stop, and a run proves itself by ending with code 0',
      ],
    );
    expect(
      refusals(declaration([WORKER, { ...TICK, previousBuildAssets: ['dist/static'] }])),
    ).toEqual([
      'role tick is scheduled and declares assets of the previous build, which only a running server answers for',
    ]);
    expect(
      refusals({
        ...declaration([WORKER, TICK]),
        routes: [{ id: 'tick', targetId: 'tick' }],
      }).some(
        (message) =>
          message === 'route target tick is a scheduled role, which listens on nothing',
      ),
    ).toBe(true);
    expect(refusals(declaration([{ ...WORKER, dependsOn: ['tick'] }, TICK]))).toContain(
      'role worker depends on the scheduled role tick, which has no process to start before it',
    );
  });
});

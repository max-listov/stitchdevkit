import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisorWithHandoff } from '../src/adapters/systemd.ts';
import {
  SystemdManagedBootBindingSchema,
  type SystemdProcessBinding,
  type SystemdUnitInstallCheckpoint,
  type SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import { readAttachedFailedRoleLogs } from '../src/cli/failed-role-logs.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import type { ReleaseProcessAction } from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { managedLogNamespace } from '../src/supervisor/systemd-boot-binding.ts';
import { standbySystemdUnit } from '../src/supervisor/systemd-standby-names.ts';
import { causeTree } from '../src/terminal/cause-tree.ts';
import {
  type TrafficSwitchClient,
  TrafficSwitchRefusal,
} from '../src/traffic-switch/client.ts';
import {
  CANONICAL_PORTS,
  HandoffSystemdDriver,
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  seedStandbyUnits,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const roots = temporaryRoots();
const STANDBY_PORTS = { API_PORT: '4901', WEB_PORT: '3901' };
const LOG_LIFECYCLE = {
  schema: 'managed-log-lifecycle/v1',
  authority: 'systemd-journal-namespace',
  maxUseBytes: 50_000_000,
  maxRetentionSec: 604_800,
  retainedGenerations: 2,
  compression: true,
};
const CANARY_TOKEN = 'handoff-standby-secret-778899';

function unhealthy(service: string, target: string): TrafficSwitchRefusal {
  return new TrafficSwitchRefusal({
    code: 'candidate-unhealthy',
    status: 422,
    message: `target ${target} of "${service}" did not answer healthy`,
    action: 'fix the health endpoint and retry',
  });
}

function findSwitchRefusal(error: unknown): TrafficSwitchRefusal | null {
  for (const entry of causeTree(error, 64)) {
    if (entry instanceof TrafficSwitchRefusal) return entry;
  }
  return null;
}

class RecordingSwitchedDriver extends HandoffSystemdDriver {
  readonly events: string[] = [];
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;
  reportExitFor = new Set<string>();

  async captureJournalCursor(unit: string, namespace: string): Promise<string> {
    this.events.push(`captureJournalCursor:${unit}:${namespace}`);
    return 's=cursor-before-start';
  }

  async scanJournalSince(
    unit: string,
    namespace: string,
    cursor: string,
    visit: (page: string) => boolean | undefined,
  ): Promise<void> {
    this.events.push(`scanJournalSince:${unit}:${namespace}:${cursor}`);
    visit(`crash in ${unit}: token=${CANARY_TOKEN}\n`);
  }

  override async start(unit: string): Promise<void> {
    this.events.push(`start:${unit}`);
    this.reportExitFor.delete(unit);
    const target = ['api', 'web'].find((name) => unit === `${name}-standby.service`);
    if (target && this.standbyContext) {
      seedStandbyUnits({
        driver: this,
        ...this.standbyContext,
        standbyPorts: STANDBY_PORTS,
        targets: [
          target === 'api' ? ['api', 'API_PORT', 8101] : ['web', 'WEB_PORT', 8102],
        ],
        startedAt: 500_000,
      });
      return;
    }
    await super.start(unit);
  }

  override async observe(unit: string): Promise<SystemdUnitObservation> {
    if (this.reportExitFor.has(unit)) {
      this.events.push(`observe:${unit}`);
      return {
        unit,
        state: 'failed',
        loadState: 'loaded',
        activeState: 'failed',
        subState: 'failed',
        result: 'exit-code',
        exitCode: 'exited',
        exitStatus: 1,
        pid: 0,
        restartCount: 5,
        startedAt: 0,
        runtime: null,
      };
    }
    return await super.observe(unit);
  }

  override async stop(unit: string): Promise<void> {
    this.events.push(`stop:${unit}`);
    await super.stop(unit);
  }

  override async restoreUnit(checkpoint: SystemdUnitInstallCheckpoint): Promise<void> {
    this.events.push(`restoreUnit:${checkpoint.unit}`);
    await super.restoreUnit(checkpoint);
  }
}

async function setupHandoff(options: {
  routes: ReadonlyArray<{ id: string; targetId: string }>;
  singleInstance?: Partial<Record<'api' | 'web', true>>;
  client: TrafficSwitchClient;
  withLogLifecycle?: boolean;
}) {
  const runtimeRoot = await roots('diag-handoff-');
  const stateRoot = path.join(runtimeRoot, 'state');
  const driver = new RecordingSwitchedDriver();
  const sites = [
    {
      domain: 'api.example.invalid',
      environment: 'production',
      target: 'api',
      port: 4000,
    },
    {
      domain: 'web.example.invalid',
      environment: 'production',
      target: 'web',
      port: 3000,
    },
  ].filter((site) => options.routes.some((route) => route.targetId === site.target));
  const through = createSwitchTargetBindingHandoff({
    client: options.client,
    installedRoutes: async () => {
      const identity = resolveReleaseObservationIdentity(project);
      if (!identity) throw new Error('missing identity');
      return options.routes.map((route) => ({
        identity,
        routeId: route.id,
        upstream: 'http://127.0.0.1:8080',
      }));
    },
  });
  const baseProject = makeHandoffProject(runtimeRoot, driver, through.handoff, {
    probe: { kind: 'http', url: 'http://127.0.0.1:4000/ready', timeoutMs: 2_000 },
    routes: options.routes,
    ...(options.singleInstance ? { singleInstance: options.singleInstance } : {}),
  });
  const baseProcesses = baseProject.processSupervisor.runtimeBindings?.processes ?? {};
  const processes: Record<string, SystemdProcessBinding> = Object.fromEntries(
    Object.entries(baseProcesses).map(([name, binding]) => [
      name,
      options.withLogLifecycle && binding.boot
        ? {
            ...binding,
            boot: SystemdManagedBootBindingSchema.parse({
              ...binding.boot,
              logLifecycle: LOG_LIFECYCLE,
            }),
          }
        : binding,
    ]),
  );
  const project = {
    ...baseProject,
    processSupervisor: createSystemdSupervisorWithHandoff(
      { driver, processes },
      through.handoff,
    ),
  };
  const prev = await seedHandoffReleaseTree(
    runtimeRoot,
    PREVIOUS_SHA,
    project,
    CANONICAL_PORTS,
  );
  const next = await seedHandoffReleaseTree(
    runtimeRoot,
    TARGET_SHA,
    project,
    CANONICAL_PORTS,
  );
  const manifest = createProductionRuntimeManifest({
    project,
    repositoryId: 'owner/app',
    placements: placementsFromPassport({ domain: { sites } }, '.passport.json'),
    issuedPorts: CANONICAL_PORTS,
    releaseSha: TARGET_SHA,
    previousSha: PREVIOUS_SHA,
  });
  await mkdir(path.join(next.releaseRoot, '.release'), { recursive: true });
  await writeFile(
    path.join(next.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
    JSON.stringify(manifest),
  );
  driver.standbyContext = { releaseRoot: next.releaseRoot, stateRoot };
  seedActiveCanonicalUnits({
    driver,
    sha: PREVIOUS_SHA,
    releaseRoot: prev.releaseRoot,
    stateRoot,
    ports: CANONICAL_PORTS,
    unitShaByProcess: prev.unitShaByProcess,
  });
  const context: ReleaseProcessContext = {
    project,
    sha: TARGET_SHA,
    releaseRoot: next.releaseRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    stateRoot,
    issuedPorts: CANONICAL_PORTS,
    issuedStandbyPorts: STANDBY_PORTS,
  };
  const before = await project.processSupervisor.inspect(context);
  const prevBindings = makeHandoffBindings({
    sha: PREVIOUS_SHA,
    releaseRoot: prev.releaseRoot,
    unitShaByProcess: prev.unitShaByProcess,
  });
  const nextBindings = makeHandoffBindings({
    sha: TARGET_SHA,
    releaseRoot: next.releaseRoot,
    unitShaByProcess: next.unitShaByProcess,
  });
  const bindingsFor = (actions: Record<string, ReleaseProcessAction>) =>
    Object.fromEntries(
      Object.keys(nextBindings).map((name) => {
        const entry = actions[name] === 'skip' ? prevBindings[name] : nextBindings[name];
        if (!entry) throw new Error(`missing binding ${name}`);
        return [name, entry];
      }),
    );
  return {
    driver,
    project,
    runtime: {
      driver,
      processes,
      schedules: {},
      stabilityWindowMs: 100,
      pollIntervalMs: 10,
    },
    through,
    context,
    before,
    bindingsFor,
  };
}

describe('candidate-unhealthy diagnostics wired across all five handoff call sites', () => {
  test('overlap standby captures redacted journal tail before cleanupCandidate stops standby', async () => {
    const base = switchInMemory({
      'zero-downtime-systemd-primary-production-web': '127.0.0.1:3000',
    }).client;
    const standbyUnit = standbySystemdUnit('web.service');
    const namespace = managedLogNamespace('web.service');
    let driverRef: RecordingSwitchedDriver | null = null;
    const client: TrafficSwitchClient = {
      ...base,
      async deploy(name, request) {
        if (request.target.endsWith(':3901')) {
          driverRef?.reportExitFor.add(standbyUnit);
          throw unhealthy(name, request.target);
        }
        return await base.deploy(name, request);
      },
    };
    const env = await setupHandoff({
      routes: [{ id: 'web', targetId: 'web' }],
      client,
      withLogLifecycle: true,
    });
    driverRef = env.driver;
    const actions: Record<string, ReleaseProcessAction> = {
      api: 'skip',
      worker: 'skip',
      web: 'reconcile',
    };
    let caught: unknown;
    try {
      await env.project.processSupervisor.activate(env.context, {
        privateEnvironment: { APP_TOKEN: CANARY_TOKEN },
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['web'],
        bindings: env.bindingsFor(actions),
        actions,
        before: env.before,
        async switchCurrent() {},
      });
    } catch (error) {
      caught = error;
    }
    const refusal = findSwitchRefusal(caught);
    expect(refusal, String(caught)).not.toBeNull();
    expect(refusal?.message).toContain(`unit ${standbyUnit}: failed/failed`);
    expect(refusal?.message).toContain(`--namespace=${namespace} -u ${standbyUnit}`);
    const tails = readAttachedFailedRoleLogs(caught);
    expect(tails[0]?.lines.join('\n')).toContain(
      `crash in ${standbyUnit}: token=[REDACTED]`,
    );
    expect(tails[0]?.lines.join('\n')).not.toContain(CANARY_TOKEN);

    const idx = (prefix: string) =>
      env.driver.events.findIndex((e) => e.startsWith(prefix));
    expect(idx('captureJournalCursor:web.service')).toBeGreaterThanOrEqual(0);
    expect(idx(`start:${standbyUnit}`)).toBeGreaterThan(
      idx('captureJournalCursor:web.service'),
    );
    expect(idx(`observe:${standbyUnit}`)).toBeGreaterThan(idx(`start:${standbyUnit}`));
    expect(idx(`scanJournalSince:${standbyUnit}:${namespace}`)).toBeGreaterThan(
      idx(`observe:${standbyUnit}`),
    );
    expect(idx(`stop:${standbyUnit}`)).toBeGreaterThan(
      idx(`scanJournalSince:${standbyUnit}:${namespace}`),
    );
    expect(idx(`restoreUnit:${standbyUnit}`)).toBeGreaterThan(idx(`stop:${standbyUnit}`));
  });

  test('mixed overlap+pause, pause-only executeSystemdSwitchPause, routeUpstreams, and prepareDisruptivePause all enrich refusals', async () => {
    /* 1. Mixed overlap+pause: resume of single-instance api fails before final switch. */
    const mixedBase = switchInMemory({
      'zero-downtime-systemd-primary-production-api': '127.0.0.1:4000',
      'zero-downtime-systemd-primary-production-web': '127.0.0.1:3000',
    }).client;
    let mixedResumeCount = 0;
    let mixedDriver: RecordingSwitchedDriver | null = null;
    const mixedClient: TrafficSwitchClient = {
      ...mixedBase,
      async resume(name, request) {
        mixedResumeCount += 1;
        if (mixedResumeCount === 1) {
          mixedDriver?.reportExitFor.add('api.service');
          throw unhealthy(name, '127.0.0.1:4000');
        }
        mixedDriver?.reportExitFor.delete('api.service');
        return await mixedBase.resume(name, request);
      },
    };
    const mixed = await setupHandoff({
      routes: [
        { id: 'api', targetId: 'api' },
        { id: 'web', targetId: 'web' },
      ],
      singleInstance: { api: true },
      client: mixedClient,
      withLogLifecycle: true,
    });
    mixedDriver = mixed.driver;
    let mixedErr: unknown;
    try {
      await mixed.project.processSupervisor.activate(mixed.context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['api', 'web'],
        bindings: mixed.bindingsFor({
          api: 'reconcile',
          worker: 'skip',
          web: 'reconcile',
        }),
        actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
        before: mixed.before,
        async switchCurrent() {},
      });
    } catch (error) {
      mixedErr = error;
    }
    const mixedRefusal = findSwitchRefusal(mixedErr);
    expect(mixedRefusal, String(mixedErr)).not.toBeNull();
    expect(mixedRefusal?.message).toContain('unit api.service: failed/failed');
    expect(mixedRefusal?.message).toContain('exit=exited/1');

    /* 2. Pause-only executeSystemdSwitchPause (use leaf role `web`, since `web` dependsOn `api`). */
    const pauseBase = switchInMemory({
      'zero-downtime-systemd-primary-production-web': '127.0.0.1:3000',
    }).client;
    let pauseResumeCount = 0;
    let pauseDriver: RecordingSwitchedDriver | null = null;
    const pauseClient: TrafficSwitchClient = {
      ...pauseBase,
      async resume(name, request) {
        pauseResumeCount += 1;
        if (pauseResumeCount === 1) {
          pauseDriver?.reportExitFor.add('web.service');
          throw unhealthy(name, '127.0.0.1:3000');
        }
        pauseDriver?.reportExitFor.delete('web.service');
        return await pauseBase.resume(name, request);
      },
    };
    const pauseEnv = await setupHandoff({
      routes: [{ id: 'web', targetId: 'web' }],
      singleInstance: { web: true },
      client: pauseClient,
      withLogLifecycle: true,
    });
    pauseDriver = pauseEnv.driver;
    let pauseErr: unknown;
    try {
      await pauseEnv.project.processSupervisor.activate(pauseEnv.context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['web'],
        bindings: pauseEnv.bindingsFor({ api: 'skip', worker: 'skip', web: 'reconcile' }),
        actions: { api: 'skip', worker: 'skip', web: 'reconcile' },
        before: pauseEnv.before,
        async switchCurrent() {},
      });
    } catch (error) {
      pauseErr = error;
    }
    const pauseRefusal = findSwitchRefusal(pauseErr);
    if (!pauseRefusal) throw pauseErr;
    expect(pauseRefusal.message).toContain('unit web.service: failed/failed');

    /* 3. Disruptive routeUpstreams. */
    const settleBase = switchInMemory({}).client;
    const settleEnv = await setupHandoff({
      routes: [{ id: 'api', targetId: 'api' }],
      client: {
        ...settleBase,
        async deploy(name, request) {
          throw unhealthy(name, request.target);
        },
      },
      withLogLifecycle: true,
    });
    settleEnv.driver.reportExitFor.add('api.service');
    await expect(
      settleEnv.through.handoff.routeUpstreams?.(settleEnv.context, settleEnv.runtime),
    ).rejects.toThrow('unit api.service: failed/failed');

    /* 4. Disruptive prepareDisruptivePause -> resume failure. */
    const disruptiveBase = switchInMemory({
      'zero-downtime-systemd-primary-production-api': '127.0.0.1:4000',
    }).client;
    const disruptiveEnv = await setupHandoff({
      routes: [{ id: 'api', targetId: 'api' }],
      singleInstance: { api: true },
      client: {
        ...disruptiveBase,
        async resume(name) {
          throw unhealthy(name, '127.0.0.1:4000');
        },
      },
      withLogLifecycle: true,
    });
    const session = await disruptiveEnv.through.handoff.prepareDisruptivePause?.(
      disruptiveEnv.context,
      {
        actions: { api: 'reconcile', worker: 'skip', web: 'skip' },
      },
      disruptiveEnv.runtime,
    );
    expect(session).not.toBeNull();
    await session?.pause();
    disruptiveEnv.driver.reportExitFor.add('api.service');
    await expect(session?.resume()).rejects.toThrow('unit api.service: failed/failed');
  });
});

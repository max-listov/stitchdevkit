import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ApplicationSnapshotSchema } from 'stitchkit/application';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalJson } from '../../src/canonical-serialization.ts';
import { bunApi, bunWorker, defineApp, telegramBot } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import {
  DeclaredBootProbeSchema,
  type ManagedBootProbe,
  ManagedBootProbeSchema,
} from '../src/contract/boot-probe.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { createHostAppsReadiness } from '../src/host-apps/readiness.ts';
import { hostAppsSnapshotV2 } from '../src/host-apps/snapshot-v2.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { createManagedApplicationRuntimePassport } from '../src/managed-application/managed-application-runtime-preset.ts';
import { createManagedApplicationRuntimeSnapshotState } from '../src/managed-application/managed-application-runtime-snapshot-state.ts';

const tempRoot = temporaryRoots();

const managedPolicy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'mixed',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;

function buildManifest(input: {
  projectId: string;
  releaseSha: string;
  targets: Array<
    | {
        kind: 'systemd';
        id: string;
        unit: string;
        probe: ManagedBootProbe;
      }
    | {
        kind: 'static';
        id: string;
      }
  >;
  managedApplicationRuntime?: ProductionRuntimeManifest['managedApplicationRuntime'];
}): ProductionRuntimeManifest {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: input.projectId,
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: input.releaseSha,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: input.targets.map((target) =>
      target.kind === 'static'
        ? {
            id: target.id,
            kind: 'static',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            serving: { root: 'public' },
          }
        : {
            id: target.id,
            kind: 'systemd',
            unit: target.unit,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: {
              app: input.projectId,
              process: target.id,
              log: { kind: 'journal' },
              boot: {
                unitFragmentSha256: 'f'.repeat(64),
                executable: 'dist/index.js',
                cwd: '.',
                environmentFile: 'runtime/systemd/app.environment',
                policy: managedPolicy,
                probe: target.probe,
              },
            },
          },
    ),
    ...(input.managedApplicationRuntime
      ? { managedApplicationRuntime: input.managedApplicationRuntime }
      : {}),
  });
}

async function installActiveManifest(input: {
  root: string;
  catalogFile: string;
  manifest: ProductionRuntimeManifest;
}): Promise<string> {
  const runtimeRoot = path.join(input.root, input.manifest.identity.projectId);
  const artifact = path.join(
    runtimeRoot,
    'releases',
    input.manifest.releaseSha,
    '.release/runtime-manifest.json',
  );
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify(input.manifest));
  await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: input.manifest.identity,
          releaseSha: input.manifest.releaseSha,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(input.manifest))
            .digest('hex'),
          activatedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      transitions: [],
    }),
  );
  await registerHostAppsDeployment({
    catalogFile: input.catalogFile,
    runtimeRoot,
    manifest: input.manifest,
    registeredAt: '2026-12-14T00:00:00.000Z',
  });
  return runtimeRoot;
}

type FakeUnitState = 'active' | 'inactive' | 'failed' | 'activating';

function createFakeDriver(
  states: Map<string, FakeUnitState>,
  options?: {
    onStart?: (unit: string) => void;
    onRestart?: (unit: string) => void;
    throwOnObserveAfter?: number;
  },
): HostAppsDriver {
  let observeCalls = 0;
  return {
    async observe(unit) {
      observeCalls += 1;
      if (
        options?.throwOnObserveAfter !== undefined &&
        observeCalls > options.throwOnObserveAfter
      ) {
        throw new Error('systemd bus disconnected');
      }
      const state = states.get(unit) ?? 'inactive';
      return {
        unit,
        loadState: 'loaded',
        activeState: state,
        subState:
          state === 'active' ? 'running' : state === 'activating' ? 'start-pre' : 'dead',
        result: state === 'failed' ? 'exit-code' : 'success',
        pid: state === 'active' ? 1234 : null,
        restarts: state === 'failed' ? 1 : 0,
        activeEnterTimestampMonotonic: state === 'active' ? 1_000_000 : null,
        cpuUsageNSec: state === 'active' ? 500n : null,
        memoryCurrentBytes: state === 'active' ? 4_096 : null,
        memoryPeakBytes: state === 'active' ? 8_192 : null,
        memoryHighBytes: 256 * 1_048_576,
        memoryLimitBytes: 256 * 1_048_576,
        memorySwapLimitBytes: 0,
        cpuQuotaPercent: 50,
        tasksCurrent: state === 'active' ? 2 : null,
        tasksMax: 128,
        oomPolicy: 'stop',
        killMode: 'mixed',
        restart: 'on-failure',
        restartDelayMs: 5_000,
        startLimitIntervalMs: 10_000,
        startLimitBurst: 5,
      };
    },
    async restart(unit) {
      options?.onRestart?.(unit);
    },
    async journal() {
      return { status: 'ok', lines: [], cursor: 'cursor' };
    },
    async proveBoot() {
      return true;
    },
    async start(unit) {
      options?.onStart?.(unit);
    },
    async probe() {
      throw new Error('HTTP probe must not be called for non-HTTP targets');
    },
  };
}

describe('process boot probes and legacy undeclared application-state readiness', () => {
  test('ManagedBootProbeSchema and DeclaredBootProbeSchema accept kind: process and reject invalid inputs', () => {
    expect(ManagedBootProbeSchema.parse({ kind: 'process', timeoutMs: 5_000 })).toEqual({
      kind: 'process',
      timeoutMs: 5_000,
    });
    expect(DeclaredBootProbeSchema.parse({ kind: 'process', timeoutMs: 2_000 })).toEqual({
      kind: 'process',
      timeoutMs: 2_000,
    });
    expect(
      ManagedBootProbeSchema.safeParse({ kind: 'process', timeoutMs: 50 }).success,
    ).toBe(false);
    expect(
      ManagedBootProbeSchema.safeParse({
        kind: 'process',
        timeoutMs: 5_000,
        extra: true,
      }).success,
    ).toBe(false);
  });

  test('defineApp defaults non-HTTP boot probe to process unless primary role declares stateExporter', async () => {
    const root = await tempRoot('devkit-boot-probe-derive-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'sample-app',
        private: true,
        scripts: {
          check: 'tsc --noEmit',
          test: 'bun test',
          build: 'bun build src/index.ts --outdir dist',
        },
      }),
    );

    const botWithoutExporter = await expandApp(
      defineApp({
        id: 'quiet-bot',
        roles: {
          bot: telegramBot({ apiRoot: 'https://api.telegram.org' }),
        },
      }),
      root,
    );
    const botWithExporter = await expandApp(
      defineApp({
        id: 'reporting-bot',
        stateExporter: 'stitchkit-application-snapshot/v1',
        roles: {
          bot: telegramBot({ apiRoot: 'https://api.telegram.org' }),
        },
      }),
      root,
    );

    await mkdir(path.join(root, 'apps/api'), { recursive: true });
    await mkdir(path.join(root, 'apps/worker'), { recursive: true });
    await writeFile(
      path.join(root, 'apps/api/package.json'),
      JSON.stringify({ name: 'api', scripts: { build: 'echo ok' } }),
    );
    await writeFile(
      path.join(root, 'apps/worker/package.json'),
      JSON.stringify({ name: 'worker', scripts: { build: 'echo ok' } }),
    );
    const multiRoleWithExporter = await expandApp(
      defineApp({
        id: 'multi-service',
        stateExporter: 'stitchkit-application-snapshot/v1',
        roles: {
          api: bunApi({ dir: 'apps/api' }),
          worker: bunWorker({ dir: 'apps/worker' }),
        },
      }),
      root,
    );

    const probeOf = (
      expanded: Awaited<ReturnType<typeof expandApp>>,
      processName: string,
    ) => {
      const bindings = expanded.project.processSupervisor.runtimeBindings;
      if (bindings?.kind !== 'systemd') {
        throw new Error('expected systemd runtimeBindings');
      }
      return bindings.processes[processName]?.boot?.probe;
    };

    expect(probeOf(botWithoutExporter, 'quiet-bot-bot')).toEqual({
      kind: 'process',
      timeoutMs: 5_000,
    });
    expect(probeOf(botWithExporter, 'reporting-bot-bot')).toEqual({
      kind: 'application-state',
      timeoutMs: 5_000,
    });
    expect(probeOf(multiRoleWithExporter, 'multi-service-api')).toEqual({
      kind: 'http',
      path: '/health',
      timeoutMs: 5_000,
    });
    expect(probeOf(multiRoleWithExporter, 'multi-service-worker')).toEqual({
      kind: 'process',
      timeoutMs: 5_000,
    });
  });

  test('reconcile and restart verify kind: process liveness with positive and negative controls', async () => {
    const root = await tempRoot('devkit-reconcile-process-');
    const catalogFile = path.join(root, 'catalog.json');
    await installActiveManifest({
      root,
      catalogFile,
      manifest: buildManifest({
        projectId: 'worker-suite',
        releaseSha: 'a'.repeat(40),
        targets: [
          {
            kind: 'systemd',
            id: 'worker',
            unit: 'worker-suite-worker.service',
            probe: { kind: 'process', timeoutMs: 300 },
          },
        ],
      }),
    });

    const states = new Map<string, FakeUnitState>([
      ['worker-suite-worker.service', 'inactive'],
    ]);
    let clock = 0;
    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(root, 'events.jsonl'),
      driver: createFakeDriver(states, {
        onStart: (unit) => states.set(unit, 'active'),
        onRestart: (unit) => states.set(unit, 'active'),
      }),
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      readUptimeSeconds: async () => 10,
    });

    const started = await operator.reconcile();
    expect(started.outcome).toBe('ok');
    expect(started.targets).toEqual([
      {
        identity: {
          schemaVersion: 1,
          projectId: 'worker-suite',
          deploymentId: 'primary',
          environment: 'production',
          targetId: 'worker',
        },
        status: 'started',
      },
    ]);

    const alreadyRunning = await operator.reconcile();
    expect(alreadyRunning.outcome).toBe('ok');
    expect(alreadyRunning.targets[0]?.status).toBe('already-running');

    expect(
      await operator.restart('worker-suite/primary/production/worker'),
    ).toMatchObject({ status: 'restarted' });

    /* Negative control: a unit that stays failed must time out rather than pass. */
    states.set('worker-suite-worker.service', 'failed');
    const failingOperator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(root, 'events-fail.jsonl'),
      driver: createFakeDriver(states),
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      readUptimeSeconds: async () => 10,
    });
    const failedReconcile = await failingOperator.reconcile();
    expect(failedReconcile.outcome).toBe('degraded');
    expect(failedReconcile.targets[0]?.status).toBe('readiness-timeout');

    expect(
      await failingOperator.restart('worker-suite/primary/production/worker'),
    ).toMatchObject({ status: 'not-ready', reason: 'readiness-timeout' });

    /* Negative control: driver observation failure during readiness surfaces probe-failed with cause. */
    states.set('worker-suite-worker.service', 'active');
    const brokenObserveOperator = createHostAppsOperator({
      catalogFile,
      driver: createFakeDriver(states, { throwOnObserveAfter: 1 }),
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const brokenReconcile = await brokenObserveOperator.reconcile();
    expect(brokenReconcile.outcome).toBe('degraded');
    expect(brokenReconcile.targets[0]).toMatchObject({
      status: 'probe-failed',
      cause: 'systemd bus disconnected',
    });

    /* Negative control: waitForReadiness without a bound unit fails closed. */
    const readiness = createHostAppsReadiness({
      driver: createFakeDriver(states),
      now: () => new Date('2026-12-14T00:00:00.000Z'),
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(await readiness.waitForReadiness({ kind: 'process', timeoutMs: 200 })).toEqual(
      { outcome: 'probe-failed' },
    );
    expect(
      await readiness.waitForReadiness({ kind: 'application-state', timeoutMs: 200 }),
    ).toEqual({ outcome: 'probe-failed' });
  });

  test('legacy sealed manifests with application-state probe and no stateExporter verify unit liveness without weakening declared exporters', async () => {
    const root = await tempRoot('devkit-reconcile-legacy-probe-');
    const catalogFile = path.join(root, 'catalog.json');
    const releaseSha = 'b'.repeat(40);

    /* Case 1: low-level release manifest with no managedApplicationRuntime (api + worker). */
    await installActiveManifest({
      root,
      catalogFile,
      manifest: buildManifest({
        projectId: 'legacy-multi',
        releaseSha,
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'legacy-multi-api.service',
            probe: { kind: 'application-state', timeoutMs: 200 },
          },
          {
            kind: 'systemd',
            id: 'worker',
            unit: 'legacy-multi-worker.service',
            probe: { kind: 'application-state', timeoutMs: 200 },
          },
        ],
      }),
    });

    /* Case 2: managed application manifest without stateExporter. */
    const undeclaredPassport = createManagedApplicationRuntimePassport({
      identity: {
        schemaVersion: 1,
        projectId: 'legacy-bot',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha,
      declaration: {
        schema: 'managed-application-runtime-declaration/v1',
        applicationId: 'legacy-bot',
        componentId: 'legacy-bot',
        processName: 'legacy-bot-bot',
        packageRoot: '.',
        entrypoint: 'dist/index.js',
        artifactPaths: ['dist'],
        inputs: ['src/**'],
        scripts: { check: 'check', test: 'test', build: 'build' },
        readinessProbeId: 'bot-readiness',
        roles: [
          {
            id: 'bot',
            processName: 'legacy-bot-bot',
            entrypoint: 'dist/index.js',
            unit: 'legacy-bot-bot.service',
          },
        ],
        shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
        runtime: { targetId: 'bot' },
      },
    });
    await installActiveManifest({
      root,
      catalogFile,
      manifest: buildManifest({
        projectId: 'legacy-bot',
        releaseSha,
        targets: [
          {
            kind: 'systemd',
            id: 'bot',
            unit: 'legacy-bot-bot.service',
            probe: { kind: 'application-state', timeoutMs: 200 },
          },
        ],
        managedApplicationRuntime: undeclaredPassport,
      }),
    });

    /* Case 3 (negative control): managed application WITH stateExporter keeps strict state verification. */
    const declaredPassport = createManagedApplicationRuntimePassport({
      identity: {
        schemaVersion: 1,
        projectId: 'strict-exporter',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha,
      declaration: {
        schema: 'managed-application-runtime-declaration/v1',
        applicationId: 'strict-exporter',
        componentId: 'strict-exporter',
        processName: 'strict-exporter-bot',
        packageRoot: '.',
        entrypoint: 'dist/index.js',
        artifactPaths: ['dist'],
        inputs: ['src/**'],
        scripts: { check: 'check', test: 'test', build: 'build' },
        readinessProbeId: 'bot-readiness',
        stateExporter: 'stitchkit-application-snapshot/v1',
        roles: [
          {
            id: 'bot',
            processName: 'strict-exporter-bot',
            entrypoint: 'dist/index.js',
            unit: 'strict-exporter-bot.service',
          },
        ],
        shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
        runtime: { targetId: 'bot' },
      },
    });
    const strictRuntimeRoot = await installActiveManifest({
      root,
      catalogFile,
      manifest: buildManifest({
        projectId: 'strict-exporter',
        releaseSha,
        targets: [
          {
            kind: 'systemd',
            id: 'bot',
            unit: 'strict-exporter-bot.service',
            probe: { kind: 'application-state', timeoutMs: 200 },
          },
        ],
        managedApplicationRuntime: declaredPassport,
      }),
    });

    const states = new Map<string, FakeUnitState>([
      ['legacy-multi-api.service', 'active'],
      ['legacy-multi-worker.service', 'active'],
      ['legacy-bot-bot.service', 'active'],
      ['strict-exporter-bot.service', 'active'],
    ]);
    let clock = Date.parse('2026-12-14T06:00:00.000Z');
    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(root, 'events.jsonl'),
      driver: createFakeDriver(states),
      now: () => new Date(clock),
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      readUptimeSeconds: async () => 10,
    });

    /* While strict-exporter has no state file, it MUST still fail even though its unit is running. */
    const withMissingState = await operator.reconcile();
    expect(withMissingState.outcome).toBe('degraded');
    expect(
      Object.fromEntries(
        withMissingState.targets.map((entry) => [
          `${entry.identity.projectId}/${entry.identity.targetId}`,
          entry.status,
        ]),
      ),
    ).toEqual({
      'legacy-bot/bot': 'already-running',
      'legacy-multi/api': 'already-running',
      'legacy-multi/worker': 'already-running',
      'strict-exporter/bot': 'readiness-timeout',
    });

    /* Corrupt state file on strict-exporter fails fast with state-unreadable. */
    const stateFile = path.join(
      strictRuntimeRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
    );
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, '{ corrupt json');
    const withCorruptState = await operator.reconcile();
    expect(
      withCorruptState.targets.find(
        (entry) => entry.identity.projectId === 'strict-exporter',
      )?.status,
    ).toBe('state-unreadable');

    /* Valid fresh state on strict-exporter brings the whole host reconcile to outcome: ok. */
    const publishedState = createManagedApplicationRuntimeSnapshotState({
      passport: declaredPassport,
      reportedAt: new Date(clock).toISOString(),
      snapshot: ApplicationSnapshotSchema.parse({
        id: 'strict-exporter',
        epoch: '00000000-0000-4000-8000-000000000001',
        revision: 1,
        lifecycle: 'ready',
        health: 'healthy',
        ready: true,
        capturedAt: new Date(clock).toISOString(),
        changedAt: new Date(clock).toISOString(),
        admission: { accepting: true, accepted: 1, completed: 1, pending: 0 },
        restarting: [],
        resources: [],
      }),
    });
    await writeFile(stateFile, JSON.stringify(publishedState));
    const healthy = await operator.reconcile();
    expect(healthy.outcome).toBe('ok');
    expect(healthy.targets.every((entry) => entry.status === 'already-running')).toBe(
      true,
    );

    /* Negative control: a stopped legacy unit still fails reconcile instead of false green. */
    states.set('legacy-multi-worker.service', 'failed');
    const degradedLegacy = await operator.reconcile();
    expect(degradedLegacy.outcome).toBe('degraded');
    expect(
      degradedLegacy.targets.find(
        (entry) =>
          entry.identity.projectId === 'legacy-multi' &&
          entry.identity.targetId === 'worker',
      )?.status,
    ).toBe('readiness-timeout');
  });
});

describe('multi-role managed application snapshot projection', () => {
  test('attaches sealed not-declared projection to secondary systemd roles while keeping static and non-passport targets undefined', async () => {
    const root = await tempRoot('devkit-secondary-role-projection-');
    const catalogFile = path.join(root, 'catalog.json');
    const releaseSha = 'c'.repeat(40);

    const multiPassport = createManagedApplicationRuntimePassport({
      identity: {
        schemaVersion: 1,
        projectId: 'multi-portal',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha,
      declaration: {
        schema: 'managed-application-runtime-declaration/v1',
        applicationId: 'multi-portal',
        componentId: 'multi-portal',
        processName: 'multi-portal-backend',
        packageRoot: '.',
        entrypoint: 'apps/backend/dist/index.js',
        artifactPaths: ['apps/backend/dist', 'apps/frontend/.next'],
        inputs: ['apps/**'],
        scripts: { check: 'check', test: 'test', build: 'build' },
        readinessProbeId: 'backend-readiness',
        roles: [
          {
            id: 'backend',
            processName: 'multi-portal-backend',
            entrypoint: 'apps/backend/dist/index.js',
            portEnvironmentName: 'PORT',
            unit: 'multi-portal-backend.service',
          },
          {
            id: 'frontend',
            processName: 'multi-portal-frontend',
            entrypoint: 'apps/frontend/server.js',
            portEnvironmentName: 'PORT',
            unit: 'multi-portal-frontend.service',
          },
        ],
        shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
        runtime: { targetId: 'backend' },
      },
    });
    await installActiveManifest({
      root,
      catalogFile,
      manifest: buildManifest({
        projectId: 'multi-portal',
        releaseSha,
        targets: [
          {
            kind: 'systemd',
            id: 'backend',
            unit: 'multi-portal-backend.service',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:41010/health',
              timeoutMs: 1_000,
            },
          },
          {
            kind: 'systemd',
            id: 'frontend',
            unit: 'multi-portal-frontend.service',
            probe: { kind: 'http', url: 'http://127.0.0.1:41011/', timeoutMs: 1_000 },
          },
          {
            kind: 'static',
            id: 'assets',
          },
        ],
        managedApplicationRuntime: multiPassport,
      }),
    });

    await installActiveManifest({
      root,
      catalogFile,
      manifest: buildManifest({
        projectId: 'plain-service',
        releaseSha,
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'plain-service-api.service',
            probe: { kind: 'process', timeoutMs: 1_000 },
          },
        ],
      }),
    });

    const states = new Map<string, FakeUnitState>([
      ['multi-portal-backend.service', 'active'],
      ['multi-portal-frontend.service', 'active'],
      ['plain-service-api.service', 'active'],
    ]);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: createFakeDriver(states),
      readUptimeSeconds: async () => 10,
    });

    const snapshot = HostAppsSnapshotSchema.parse(await operator.snapshot());
    const bySelector = new Map(snapshot.rows.map((row) => [row.selector, row]));

    expect(
      bySelector.get('multi-portal/primary/production/backend')?.application,
    ).toEqual({
      schema: 'managed-application-runtime-projection/v1',
      applicationId: 'multi-portal',
      runtimeMode: 'systemd',
      passportSha256: multiPassport.declarationSha256,
      state: { status: 'unknown', reason: 'not-declared' },
    });
    expect(
      bySelector.get('multi-portal/primary/production/frontend')?.application,
    ).toEqual({
      schema: 'managed-application-runtime-projection/v1',
      applicationId: 'multi-portal',
      runtimeMode: 'systemd',
      passportSha256: multiPassport.declarationSha256,
      state: { status: 'unknown', reason: 'not-declared' },
    });
    expect(
      bySelector.get('multi-portal/primary/production/assets')?.application,
    ).toBeUndefined();
    expect(
      bySelector.get('plain-service/primary/production/api')?.application,
    ).toBeUndefined();

    /* Strict v2 compatibility remains intact for rolling readers. */
    const v2 = hostAppsSnapshotV2(snapshot);
    expect(v2.schema).toBe('host-apps-snapshot/v2');
    expect(
      v2.rows.find((row) => row.selector === 'multi-portal/primary/production/frontend')
        ?.application?.state,
    ).toEqual({ status: 'unknown', reason: 'not-declared' });
  });
});

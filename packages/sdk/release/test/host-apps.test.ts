import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { ApplicationSnapshotSchema } from 'stitchkit/application';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { splitTerminalKeyChunk } from '../src/apps/terminal-keys.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import { releaseDeploymentReservations } from '../src/deployment/reservation-release.ts';
import { retireDeployment } from '../src/deployment/retirement.ts';
import {
  convergeHostAppsDeploymentReleases,
  readHostAppsCatalog,
  registerHostAppsDeployment,
} from '../src/host-apps/catalog.ts';
import { HostAppRowSchema } from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  describeHostAppsOwnership,
  readHostAppsOwnership,
} from '../src/host-apps/ownership.ts';
import { observeHostAppsRestart } from '../src/host-apps/restart-observation.ts';
import { withHostAppsCpuWarmup } from '../src/host-apps/runtime.ts';
import { systemdOperatorRow } from '../src/host-apps/snapshot-rows.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import {
  systemdDurationUsec,
  systemdEffectiveBindingMatches,
} from '../src/host-apps/systemd-observation.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { createManagedApplicationRuntimePassport } from '../src/managed-application/managed-application-runtime-preset.ts';
import { createManagedApplicationRuntimeSnapshotState } from '../src/managed-application/managed-application-runtime-snapshot-state.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { withRuntimeManifestRegistryLock } from '../src/runtime/manifest-registry.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

const tempRoot = temporaryRoots();

const managedPolicy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;

function manifest(input: {
  projectId: string;
  deploymentId: string;
  releaseSha: string;
  targets: Array<{
    id: string;
    unit: string;
    app: string;
    log?: 'journal' | string;
    boot?: boolean;
    cwd?: string;
    probeUrl?: string;
    probeTimeoutMs?: number;
  }>;
  managedApplicationRuntime?: ProductionRuntimeManifest['managedApplicationRuntime'];
}): ProductionRuntimeManifest {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: input.projectId,
      deploymentId: input.deploymentId,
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
    targets: input.targets.map((target) => ({
      id: target.id,
      kind: 'systemd',
      unit: target.unit,
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: ['health'],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      operator: {
        app: target.app,
        process: target.id,
        log:
          target.log && target.log !== 'journal'
            ? { kind: 'file', relativePath: target.log }
            : { kind: 'journal' },
        boot:
          target.boot === false
            ? undefined
            : {
                unitFragmentSha256: 'f'.repeat(64),
                executable: 'dist/server.js',
                cwd: target.cwd ?? 'apps/api',
                environmentFile: 'runtime/systemd/web.environment',
                policy: managedPolicy,
                probe: {
                  kind: 'http',
                  url: target.probeUrl ?? ['http:', '//127.0.0.1:3000/health'].join(''),
                  timeoutMs: target.probeTimeoutMs ?? 1_000,
                },
              },
      },
    })),
    ...(input.managedApplicationRuntime
      ? { managedApplicationRuntime: input.managedApplicationRuntime }
      : {}),
  });
}

async function installManifest(input: {
  root: string;
  catalogFile: string;
  manifest: ProductionRuntimeManifest;
}) {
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
          activatedAt: '2026-08-23T00:00:00.000Z',
        },
      ],
      transitions: [],
    }),
  );
  await registerHostAppsDeployment({
    catalogFile: input.catalogFile,
    runtimeRoot,
    manifest: input.manifest,
    registeredAt: '2026-08-23T00:00:00.000Z',
  });
  return runtimeRoot;
}

function driver(
  states: Map<string, 'active' | 'inactive' | 'failed'>,
  restarts: string[],
): HostAppsDriver {
  return {
    async observe(unit) {
      const state = states.get(unit) ?? 'inactive';
      return {
        unit,
        loadState: 'loaded',
        activeState: state,
        subState: state === 'active' ? 'running' : 'dead',
        result: state === 'failed' ? 'oom-kill' : 'success',
        pid: state === 'active' ? 42 : null,
        restarts: state === 'active' ? 2 : 0,
        activeEnterTimestampMonotonic: state === 'active' ? 5_000_000 : null,
        cpuUsageNSec: state === 'active' ? 900n : null,
        memoryCurrentBytes: state === 'active' ? 1_024 : null,
        memoryPeakBytes: state === 'active' ? 2_048 : null,
        memoryHighBytes: 256 * 1_048_576,
        memoryLimitBytes: 256 * 1_048_576,
        memorySwapLimitBytes: 0,
        cpuQuotaPercent: 50,
        tasksCurrent: state === 'active' ? 3 : 0,
        tasksMax: 128,
        oomPolicy: 'stop',
        killMode: 'control-group',
        restart: 'on-failure',
        restartDelayMs: 5_000,
        startLimitIntervalMs: 10_000,
        startLimitBurst: 5,
      };
    },
    async restart(unit) {
      restarts.push(unit);
    },
    async journal(unit, lines, cursor) {
      return {
        status: 'ok',
        lines: cursor ? [] : [`${unit}:old`, `${unit}:new`].slice(-lines),
        cursor: 'journal-cursor',
      };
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

describe('host apps operator', () => {
  test('separates a systemd target binding from the logical active release and fails drift closed', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const activeSha = 'a'.repeat(40);
    const retainedSha = 'b'.repeat(40);
    const retainedRoot = path.join(root, 'alpha', 'releases', retainedSha);
    const runtimeRoot = await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: activeSha,
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    await writeFile(
      path.join(runtimeRoot, 'releases', activeSha, '.release.json'),
      JSON.stringify({
        processActivation: {
          bindings: {
            web: {
              sha: retainedSha,
              releaseRoot: retainedRoot,
              outputs: { 'dist/server.js': 'c'.repeat(64) },
            },
          },
        },
      }),
    );
    let workingDirectory = path.join(retainedRoot, 'apps/api');
    const base = driver(new Map([['alpha.service', 'active']]), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async observe(unit) {
          return { ...(await base.observe(unit)), workingDirectory };
        },
      },
      readUptimeSeconds: async () => 1,
    });

    expect((await operator.snapshot()).rows[0]).toMatchObject({
      state: 'running',
      incident: null,
      releaseSha: activeSha,
      activeReleaseSha: activeSha,
      binding: { status: 'verified', releaseSha: retainedSha, releaseRoot: retainedRoot },
    });
    workingDirectory = path.join(root, 'unexpected');
    expect((await operator.snapshot()).rows[0]).toMatchObject({
      state: 'degraded',
      incident: 'process-binding-drift',
      binding: { status: 'drift', releaseSha: retainedSha },
    });
  });

  test('verifies monorepo relative boot.cwd against releaseRoot/<cwd> and flags drift on bare releaseRoot or sibling cwd', async () => {
    const root = await tempRoot('devkit-host-apps-monorepo-cwd-');
    const catalogFile = path.join(root, 'catalog.json');
    const activeSha = 'd'.repeat(40);
    const runtimeRoot = await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'workspace-app',
        deploymentId: 'primary',
        releaseSha: activeSha,
        targets: [
          {
            id: 'backend',
            unit: 'workspace-app-backend.service',
            app: 'workspace-app',
            cwd: 'packages/backend',
          },
          {
            id: 'client-web',
            unit: 'workspace-app-client-web.service',
            app: 'workspace-app',
            cwd: 'packages/client-web',
          },
          {
            id: 'client-tma',
            unit: 'workspace-app-client-tma.service',
            app: 'workspace-app',
            cwd: 'packages/client-tma',
          },
          {
            id: 'frontend',
            unit: 'workspace-app-frontend.service',
            app: 'workspace-app',
            cwd: 'packages/frontend',
          },
          {
            id: 'worker',
            unit: 'workspace-app-worker.service',
            app: 'workspace-app',
            cwd: '.',
          },
        ],
      }),
    });
    const releaseRoot = path.join(runtimeRoot, 'releases', activeSha);
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({
        processActivation: {
          bindings: {
            backend: {
              sha: activeSha,
              releaseRoot,
              outputs: { 'dist/server.js': '1'.repeat(64) },
            },
            'client-web': {
              sha: activeSha,
              releaseRoot,
              outputs: { 'dist/web.js': '2'.repeat(64) },
            },
            'client-tma': {
              sha: activeSha,
              releaseRoot,
              outputs: { 'dist/tma.js': '3'.repeat(64) },
            },
            frontend: {
              sha: activeSha,
              releaseRoot,
              outputs: { 'dist/front.js': '4'.repeat(64) },
            },
            worker: {
              sha: activeSha,
              releaseRoot,
              outputs: { 'dist/worker.js': '5'.repeat(64) },
            },
          },
        },
      }),
    );

    const observedCwd = new Map<string, string | null>([
      ['workspace-app-backend.service', path.join(releaseRoot, 'packages/backend')],
      ['workspace-app-client-web.service', path.join(releaseRoot, 'packages/client-web')],
      ['workspace-app-client-tma.service', path.join(releaseRoot, 'packages/client-tma')],
      ['workspace-app-frontend.service', path.join(releaseRoot, 'packages/frontend')],
      ['workspace-app-worker.service', releaseRoot],
    ]);
    const activeStates = new Map<string, 'active' | 'inactive' | 'failed'>();
    for (const unit of observedCwd.keys()) activeStates.set(unit, 'active');
    const base = driver(activeStates, []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async observe(unit) {
          return {
            ...(await base.observe(unit)),
            workingDirectory: observedCwd.get(unit) ?? null,
          };
        },
      },
      readUptimeSeconds: async () => 1,
    });

    /* Positive control: every monorepo relative cwd and root '.' cwd verify cleanly. */
    const verified = await operator.snapshot();
    for (const row of verified.rows) {
      expect(row).toMatchObject({
        state: 'running',
        incident: null,
        binding: { status: 'verified', releaseSha: activeSha, releaseRoot },
      });
    }

    /* Negative controls: bare releaseRoot (missing <cwd>), sibling package, and null WorkingDirectory. */
    observedCwd.set('workspace-app-backend.service', releaseRoot);
    observedCwd.set(
      'workspace-app-frontend.service',
      path.join(releaseRoot, 'packages/other'),
    );
    observedCwd.set(
      'workspace-app-worker.service',
      path.join(releaseRoot, 'packages/worker'),
    );
    const drifted = await operator.snapshot();
    const byProcess = new Map(drifted.rows.map((row) => [row.process, row]));
    for (const name of ['backend', 'frontend', 'worker']) {
      expect(byProcess.get(name)).toMatchObject({
        state: 'degraded',
        incident: 'process-binding-drift',
        binding: { status: 'drift', releaseSha: activeSha, releaseRoot },
      });
    }
    expect(byProcess.get('client-web')).toMatchObject({
      state: 'running',
      incident: null,
      binding: { status: 'verified' },
    });

    /* Negative control: cwd escaping releaseRoot (.. or absolute path) always fails closed as drift. */
    const activeManifest = manifest({
      projectId: 'workspace-app',
      deploymentId: 'primary',
      releaseSha: activeSha,
      targets: [
        { id: 'backend', unit: 'workspace-app-backend.service', app: 'workspace-app' },
      ],
    });
    const baseTarget = activeManifest.targets[0];
    if (baseTarget?.kind !== 'systemd' || !baseTarget.operator?.boot) {
      throw new Error('Expected systemd operator boot target');
    }
    const [catalogDeployment] = (await readHostAppsCatalog(catalogFile)).deployments;
    if (!catalogDeployment) throw new Error('Expected catalog deployment');
    const baseObservation = await base.observe('workspace-app-backend.service');
    for (const escapingCwd of ['../outside', '/etc']) {
      const escapedRow = systemdOperatorRow({
        deployment: catalogDeployment,
        target: {
          ...baseTarget,
          operator: {
            ...baseTarget.operator,
            boot: { ...baseTarget.operator.boot, cwd: escapingCwd },
          },
        },
        active: {
          activatedAt: '2026-12-13T08:00:00.000Z',
          manifestSha256: '0'.repeat(64),
          activationSet: null,
          rollbackReleaseSha: null,
          manifest: activeManifest,
        },
        declaredBinding: {
          status: 'verified',
          releaseSha: activeSha,
          releaseRoot,
          outputs: {},
        },
        observation: {
          ...baseObservation,
          workingDirectory: path.resolve(releaseRoot, escapingCwd),
        },
        cpu: {
          value: null,
          evidence: {
            status: 'unavailable',
            source: 'systemd-cgroup',
            capturedAt: '2026-12-13T08:00:00.000Z',
            sampleWindowMs: null,
          },
        },
        uptimeMs: 1_000,
        application: undefined,
        capturedAt: '2026-12-13T08:00:00.000Z',
      });
      expect(escapedRow).toMatchObject({
        state: 'degraded',
        incident: 'process-binding-drift',
        binding: { status: 'drift' },
      });
    }
  });

  test('preserves systemd metric provenance when observation fails', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const base = driver(new Map(), []);
    const snapshot = await createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async observe() {
          throw new Error('systemd unavailable');
        },
      },
      now: () => new Date('2026-08-24T07:00:00.000Z'),
    }).snapshot();
    expect(snapshot.rows[0]?.metricEvidence.cpuPercent).toEqual({
      status: 'observer-failed',
      source: 'systemd-cgroup',
      capturedAt: '2026-08-24T07:00:00.000Z',
      sampleWindowMs: null,
    });
  });

  test('normalizes bounded systemd CPU quota durations without accepting unknown values', () => {
    expect(systemdDurationUsec('500000')).toBe(500_000);
    expect(systemdDurationUsec('500ms')).toBe(500_000);
    expect(systemdDurationUsec('1.5s')).toBe(1_500_000);
    expect(systemdDurationUsec('1min 500ms')).toBe(60_500_000);
    expect(systemdDurationUsec('infinity')).toBeNull();
    expect(systemdDurationUsec('0.1us')).toBeNull();
    expect(systemdDurationUsec('1fortnight')).toBeNull();
    expect(systemdDurationUsec('9007199254740992us')).toBeNull();
  });

  test('uses duration quota normalization for live observation and boot proof', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const fragment = path.join(root, 'alpha.service');
    const fragmentContents = '[Service]\nCPUQuota=50%\n';
    await writeFile(fragment, fragmentContents);
    const fragmentSha256 = createHash('sha256').update(fragmentContents).digest('hex');
    let effectiveTasksMax = 128;
    let effectiveStopTimeout = '30s';
    const driver = createDefaultHostAppsDriver({
      async capture(input) {
        if (input.args.includes('--property=FragmentPath')) {
          return {
            exitCode: 0,
            stdout: [
              `FragmentPath=${fragment}`,
              'ExecStart={ path=/srv/alpha/server ; argv[]=/srv/alpha/server ; }',
              'WorkingDirectory=/srv/alpha',
              'EnvironmentFiles=/srv/alpha/runtime/app.environment (ignore_errors=no)',
              `MemoryMax=${256 * 1_048_576}`,
              `MemoryHigh=${256 * 1_048_576}`,
              'MemorySwapMax=0',
              'CPUQuotaPerSecUSec=500ms',
              `TasksMax=${effectiveTasksMax}`,
              'OOMPolicy=stop',
              'KillMode=control-group',
              'Restart=on-failure',
              'RestartUSec=5s',
              'StartLimitIntervalUSec=10s',
              'StartLimitBurst=5',
              `TimeoutStopUSec=${effectiveStopTimeout}`,
            ].join('\n'),
            stderr: '',
          };
        }
        return {
          exitCode: 0,
          stdout: [
            'Id=alpha.service',
            'LoadState=loaded',
            'ActiveState=active',
            'SubState=running',
            'Result=success',
            'CPUUsageNSec=9007199254741091',
            'MemoryMax=268435456',
            'MemoryHigh=268435456',
            'MemorySwapMax=0',
            'CPUQuotaPerSecUSec=500ms',
            `TasksMax=${effectiveTasksMax}`,
            'OOMPolicy=stop',
            'KillMode=control-group',
            'Restart=on-failure',
            'RestartUSec=5s',
            'StartLimitIntervalUSec=10s',
            'StartLimitBurst=5',
          ].join('\n'),
          stderr: '',
        };
      },
    });

    const observed = await driver.observe('alpha.service');
    expect(observed.cpuQuotaPercent).toBe(50);
    expect(observed.cpuUsageNSec).toBe(9_007_199_254_741_091n);
    expect(
      await driver.proveBoot({
        unit: 'alpha.service',
        unitFragmentSha256: fragmentSha256,
        executable: '/srv/alpha/server',
        cwd: '/srv/alpha',
        environmentFile: '/srv/alpha/runtime/app.environment',
        memoryLimitBytes: 256 * 1_048_576,
        cpuPercent: 50,
        stopTimeoutMs: 30_000,
        policy: managedPolicy,
      }),
    ).toBe(true);
    effectiveTasksMax = 129;
    expect(
      await driver.proveBoot({
        unit: 'alpha.service',
        unitFragmentSha256: fragmentSha256,
        executable: '/srv/alpha/server',
        cwd: '/srv/alpha',
        environmentFile: '/srv/alpha/runtime/app.environment',
        memoryLimitBytes: 256 * 1_048_576,
        cpuPercent: 50,
        stopTimeoutMs: 30_000,
        policy: managedPolicy,
      }),
    ).toBe(false);
    effectiveTasksMax = 128;
    effectiveStopTimeout = '29s';
    expect(
      await driver.proveBoot({
        unit: 'alpha.service',
        unitFragmentSha256: fragmentSha256,
        executable: '/srv/alpha/server',
        cwd: '/srv/alpha',
        environmentFile: '/srv/alpha/runtime/app.environment',
        memoryLimitBytes: 256 * 1_048_576,
        cpuPercent: 50,
        stopTimeoutMs: 30_000,
        policy: managedPolicy,
      }),
    ).toBe(false);

    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const snapshot = await createHostAppsOperator({
      catalogFile,
      driver,
      readUptimeSeconds: async () => 0,
    }).snapshot();
    expect(snapshot.rows[0]?.state).toBe('running');
    expect(snapshot.rows[0]?.incident).toBeNull();
  });

  test('reads every declared systemd unit through one manager RPC', async () => {
    const calls: string[][] = [];
    const driver = createDefaultHostAppsDriver({
      async capture(input) {
        calls.push([input.command, ...input.args]);
        return {
          exitCode: 0,
          stdout: [
            'Id=alpha.service',
            'LoadState=loaded',
            'ActiveState=active',
            'SubState=running',
            'Result=success',
            '',
            'Id=beta.service',
            'LoadState=loaded',
            'ActiveState=inactive',
            'SubState=dead',
            'Result=success',
          ].join('\n'),
          stderr: '',
        };
      },
    });
    const observed = await driver.observeMany?.([
      'beta.service',
      'alpha.service',
      'alpha.service',
    ]);
    expect([...(observed ?? new Map()).keys()]).toEqual([
      'alpha.service',
      'beta.service',
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 4)).toEqual([
      'systemctl',
      'show',
      'alpha.service',
      'beta.service',
    ]);
  });

  test('boot proof preserves every ordered EnvironmentFiles property', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const fragment = path.join(root, 'alpha.service');
    const fragmentContents =
      '[Service]\nEnvironmentFile=project\nEnvironmentFile=release\n';
    await writeFile(fragment, fragmentContents);
    const projectEnvironmentFile = '/srv/alpha/project.environment';
    const environmentFile = '/srv/alpha/runtime/app.environment';
    let environmentLines = [
      `EnvironmentFiles=${projectEnvironmentFile} (ignore_errors=no)`,
      `EnvironmentFiles=${environmentFile} (ignore_errors=no)`,
    ];
    const driver = createDefaultHostAppsDriver({
      async capture() {
        return {
          exitCode: 0,
          stdout: [
            `FragmentPath=${fragment}`,
            'ExecStart={ path=/srv/alpha/server ; argv[]=/srv/alpha/server ; }',
            'WorkingDirectory=/srv/alpha',
            ...environmentLines,
            `MemoryMax=${256 * 1_048_576}`,
            'CPUQuotaPerSecUSec=500ms',
            'TimeoutStopUSec=30s',
          ].join('\n'),
          stderr: '',
        };
      },
    });
    const proof = {
      unit: 'alpha.service',
      unitFragmentSha256: createHash('sha256').update(fragmentContents).digest('hex'),
      executable: '/srv/alpha/server',
      cwd: '/srv/alpha',
      environmentFile,
      projectEnvironmentFile,
      memoryLimitBytes: 256 * 1_048_576,
      cpuPercent: 50,
      stopTimeoutMs: 30_000,
    };

    expect(await driver.proveBoot(proof)).toBe(true);
    environmentLines = environmentLines.slice(1);
    expect(await driver.proveBoot(proof)).toBe(false);
    environmentLines = [
      `EnvironmentFiles=${projectEnvironmentFile} (ignore_errors=no)`,
      `EnvironmentFiles=${environmentFile} (ignore_errors=no)`,
      'EnvironmentFiles=/srv/alpha/extra.environment (ignore_errors=no)',
    ];
    expect(await driver.proveBoot(proof)).toBe(false);
    environmentLines = [environmentLines[1] ?? '', environmentLines[0] ?? ''];
    expect(await driver.proveBoot(proof)).toBe(false);
    environmentLines = [
      `EnvironmentFiles=${projectEnvironmentFile} (ignore_errors=no)`,
      'EnvironmentFiles=/srv/alpha/runtime/substituted.environment (ignore_errors=no)',
    ];
    expect(await driver.proveBoot(proof)).toBe(false);
  });

  test('derives bounded systemd cgroup CPU utilization during installed warm-up', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    let clockMs = 1_000;
    let cpuUsageNSec = 1_000_000_000n;
    const base = driver(new Map([['alpha.service', 'active']]), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async observe(unit) {
          return { ...(await base.observe(unit)), cpuUsageNSec };
        },
      },
      cpuNowMs: () => clockMs,
    });
    const intervals: number[] = [];
    const sampled = withHostAppsCpuWarmup(operator, {
      intervalMs: 250,
      async sleep(milliseconds) {
        intervals.push(milliseconds);
        clockMs += milliseconds;
        cpuUsageNSec += 500_000_000n;
      },
    });

    expect((await sampled.snapshot()).rows[0]?.cpuPercent).toBe(200);
    expect(intervals).toEqual([250]);
    clockMs += 1_000;
    cpuUsageNSec += 250_000_000n;
    expect((await sampled.snapshot()).rows[0]?.cpuPercent).toBe(25);
    expect(intervals).toEqual([250]);
  });

  test('preserves adjacent CPU counter deltas above the safe-integer boundary', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    let clockMs = 1_000;
    let cpuUsageNSec = BigInt(Number.MAX_SAFE_INTEGER) + 100n;
    const base = driver(new Map([['alpha.service', 'active']]), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async observe(unit) {
          return { ...(await base.observe(unit)), cpuUsageNSec };
        },
      },
      cpuNowMs: () => clockMs,
      now: () => new Date('2026-08-24T07:00:00.000Z'),
    });

    const warming = (await operator.snapshot()).rows[0];
    expect(warming?.cpuUsageNSec).toBeNull();
    expect(warming?.cpuUsageNSecExact).toBe(cpuUsageNSec.toString());
    expect(warming?.metricEvidence.cpuPercent.status).toBe('warming');

    clockMs += 0.001;
    cpuUsageNSec += 1n;
    const measured = (await operator.snapshot()).rows[0];
    expect(measured?.cpuPercent).toBe(0.1);
    expect(measured?.cpuUsageNSecExact).toBe(cpuUsageNSec.toString());
    expect(measured?.metricEvidence.cpuPercent).toEqual({
      status: 'measured',
      source: 'systemd-cgroup',
      capturedAt: '2026-08-24T07:00:00.000Z',
      sampleWindowMs: 0.001,
    });
    expect(JSON.stringify(measured)).not.toContain('BigInt');
  });

  test('rejects negative and overflowing exact CPU counter projections', () => {
    const base = {
      identity: {
        schemaVersion: 1,
        projectId: 'alpha',
        deploymentId: 'api',
        environment: 'production',
        targetId: 'backend',
      },
      management: 'release',
      selector: 'alpha-api-backend',
      alias: 'alpha',
      process: 'backend',
      state: 'running',
      incident: null,
      releaseSha: 'a'.repeat(40),
      unit: 'alpha.service',
      pid: 1,
      uptimeMs: 1,
      restarts: 0,
      cpuUsageNSec: null,
      cpuPercent: null,
      memoryCurrentBytes: null,
      memoryPeakBytes: null,
      memoryHighBytes: null,
      memoryLimitBytes: null,
      tasksCurrent: null,
      contract: 'operator-v1',
    };
    expect(() => HostAppRowSchema.parse({ ...base, cpuUsageNSecExact: '-1' })).toThrow();
    expect(() =>
      HostAppRowSchema.parse({
        ...base,
        cpuUsageNSecExact: '18446744073709551616',
      }),
    ).toThrow();
    expect(() =>
      HostAppRowSchema.parse({
        ...base,
        cpuUsageNSec: 1.5,
        cpuUsageNSecExact: '1',
      }),
    ).toThrow();
    expect(() =>
      HostAppRowSchema.parse({
        ...base,
        cpuUsageNSec: Number.MAX_SAFE_INTEGER + 1,
        cpuUsageNSecExact: '9007199254740992',
      }),
    ).toThrow();
  });

  test('resets systemd CPU baseline across process identity and counter changes', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    let clockMs = 1_000;
    let pid = 42;
    let activeEnterTimestampMonotonic = 5_000_000;
    let cpuUsageNSec: bigint | null = 1_000_000_000n;
    const base = driver(new Map([['alpha.service', 'active']]), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async observe(unit) {
          return {
            ...(await base.observe(unit)),
            pid,
            activeEnterTimestampMonotonic,
            cpuUsageNSec,
          };
        },
      },
      cpuNowMs: () => clockMs,
    });

    expect((await operator.snapshot()).rows[0]?.metricEvidence.cpuPercent.status).toBe(
      'warming',
    );
    clockMs += 500;
    cpuUsageNSec = 1_500_000_000n;
    expect((await operator.snapshot()).rows[0]?.cpuPercent).toBe(100);

    clockMs += 500;
    pid = 43;
    activeEnterTimestampMonotonic = 6_000_000;
    cpuUsageNSec = 100_000_000n;
    expect((await operator.snapshot()).rows[0]?.metricEvidence.cpuPercent.status).toBe(
      'reset',
    );
    clockMs += 500;
    cpuUsageNSec = 350_000_000n;
    expect((await operator.snapshot()).rows[0]?.cpuPercent).toBe(50);

    clockMs += 10_001;
    cpuUsageNSec = 360_000_000n;
    expect((await operator.snapshot()).rows[0]?.metricEvidence.cpuPercent.status).toBe(
      'stale',
    );

    clockMs += 500;
    cpuUsageNSec = 10_000_000n;
    expect((await operator.snapshot()).rows[0]?.metricEvidence.cpuPercent.status).toBe(
      'reset',
    );
    clockMs += 500;
    cpuUsageNSec = null;
    expect((await operator.snapshot()).rows[0]?.metricEvidence.cpuPercent.status).toBe(
      'unavailable',
    );
    clockMs += 500;
    cpuUsageNSec = 20_000_000n;
    expect((await operator.snapshot()).rows[0]?.metricEvidence.cpuPercent.status).toBe(
      'warming',
    );
  });

  test('effective systemd proof rejects executable and environment prefix tricks', () => {
    const exact = {
      execStart: '{ path=/srv/app/server ; argv[]=/srv/app/server ; }',
      environmentFiles: ['/srv/state/runtime/app.environment (ignore_errors=no)'],
      executable: '/srv/app/server',
      environmentFile: '/srv/state/runtime/app.environment',
    };
    expect(systemdEffectiveBindingMatches(exact)).toBe(true);
    expect(
      systemdEffectiveBindingMatches({
        ...exact,
        execStart: '{ path=/srv/app/server-evil ; argv[]=/srv/app/server-evil ; }',
      }),
    ).toBe(false);
    expect(
      systemdEffectiveBindingMatches({
        ...exact,
        environmentFiles: ['/srv/state/runtime/app.environment-evil (ignore_errors=no)'],
      }),
    ).toBe(false);
  });
  test('projects two unrelated services and keeps missing/OOM rows visible', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'beta',
        deploymentId: 'worker',
        releaseSha: 'b'.repeat(40),
        targets: [
          { id: 'jobs', unit: 'beta-jobs.service', app: 'beta' },
          { id: 'cron', unit: 'beta-cron.service', app: 'beta' },
        ],
      }),
    });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(
        new Map([
          ['alpha.service', 'active'],
          ['beta-jobs.service', 'failed'],
        ]),
        [],
      ),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
      readUptimeSeconds: async () => 7_200,
    });
    const snapshot = await operator.snapshot();
    expect(snapshot.rows.map((row) => [row.alias, row.process, row.state])).toEqual([
      ['alpha', 'web', 'running'],
      ['beta', 'cron', 'missing'],
      ['beta', 'jobs', 'failed'],
    ]);
    /*
     * What killed it and that nothing is coming. `failed` under a declared
     * restart condition is systemd having given up: while a restart is still
     * owed the unit reads `activating`, never `failed`.
     */
    expect(snapshot.rows[2]?.incident).toBe('oom-kill/not-restarting');
    /* A unit somebody stopped is not an incident and never reads as one. */
    expect(snapshot.rows[1]?.incident).toBe(null);
    expect(snapshot.rows[0]?.memoryLimitBytes).toBe(256 * 1_048_576);
  });

  test('attaches exact managed-application-runtime state and never promotes missing evidence', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: 'alpha',
      deploymentId: 'api',
      environment: 'production',
    });
    const passport = createManagedApplicationRuntimePassport({
      identity,
      releaseSha: 'a'.repeat(40),
      declaration: {
        schema: 'managed-application-runtime-declaration/v1',
        roles: [],
        applicationId: 'alpha-service',
        componentId: 'service',
        processName: 'web',
        packageRoot: '.',
        entrypoint: 'dist/server.js',
        artifactPaths: ['dist'],
        inputs: ['src/**'],
        runtime: { mode: 'systemd', targetId: 'web' },
        scripts: {
          check: 'check',
          test: 'test',
          lifecycle: 'test:lifecycle',
          build: 'build',
        },
        readinessProbeId: 'health',
        stateExporter: 'stitchkit-application-snapshot/v1',
        shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
      },
    });
    const release = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      managedApplicationRuntime: passport,
    });
    const runtimeRoot = await installManifest({ root, catalogFile, manifest: release });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
      readUptimeSeconds: async () => 1,
    });
    expect((await operator.snapshot()).rows[0]?.application?.state).toEqual({
      status: 'unknown',
      reason: 'missing',
    });
    const state = createManagedApplicationRuntimeSnapshotState({
      passport,
      reportedAt: '2026-08-23T01:00:00.000Z',
      snapshot: ApplicationSnapshotSchema.parse({
        id: 'alpha-service',
        epoch: '00000000-0000-4000-8000-000000000002',
        revision: 2,
        lifecycle: 'ready',
        health: 'healthy',
        ready: true,
        capturedAt: '2026-08-23T01:00:00.000Z',
        changedAt: '2026-08-23T01:00:00.000Z',
        admission: { accepting: true, accepted: 4, completed: 4, pending: 0 },
        restarting: [],
        resources: [],
      }),
    });
    const stateFile = path.join(
      runtimeRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
    );
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(state));
    const application = (await operator.snapshot()).rows[0]?.application;
    expect(application?.state.status).toBe('observed');
    if (application?.state.status === 'observed') {
      expect(application.state.value.schema).toBe(
        'managed-application-runtime-snapshot-state/v1',
      );
      if (
        application.state.value.schema === 'managed-application-runtime-snapshot-state/v1'
      ) {
        expect(application.state.value.snapshot.ready).toBe(true);
      }
    }
  });

  test('restart is exact, intent-first and refuses an ambiguous alias', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [
          { id: 'web', unit: 'alpha-web.service', app: 'alpha', boot: true },
          { id: 'jobs', unit: 'alpha-jobs.service', app: 'alpha', boot: true },
        ],
      }),
    });
    const restarted: string[] = [];
    const eventsFile = path.join(root, 'events.jsonl');
    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile,
      driver: driver(
        new Map([
          ['alpha-web.service', 'active'],
          ['alpha-jobs.service', 'active'],
        ]),
        restarted,
      ),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
      readUptimeSeconds: async () => 7_200,
    });
    expect(await operator.restart('alpha')).toEqual({ status: 'ambiguous-target' });
    const result = await operator.restart('alpha/web');
    expect(result.status).toBe('restarted');
    expect(restarted).toEqual(['alpha-web.service']);
    const events = (await Bun.file(eventsFile).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.phase)).toEqual([
      'intent',
      'mutated',
      'readiness',
      'succeeded',
    ]);
    if (result.status !== 'restarted') throw new Error('restart did not complete');
    await writeFile(
      path.join(root, 'pending-restarts.json'),
      JSON.stringify({
        schema: 'host-apps-pending-restarts/v1',
        invocationIds: [result.invocationId],
      }),
    );
    expect(await operator.pendingRestartIntents()).toEqual([]);
  });

  test('restart leaves a durable pending marker when intent event persistence fails', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', boot: true }],
      }),
    });
    const eventsFile = path.join(root, 'event-directory');
    await mkdir(eventsFile);
    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
    });
    await expect(operator.restart('alpha/web')).rejects.toThrow();
    const pending = JSON.parse(
      await readFile(path.join(root, 'pending-restarts.json'), 'utf8'),
    );
    expect(pending.invocationIds).toHaveLength(1);
  });

  test('restart never follows a symlinked operator event journal', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', boot: true }],
      }),
    });
    const outside = path.join(root, 'outside-events.jsonl');
    await writeFile(outside, 'untouched\n');
    const eventsFile = path.join(root, 'events.jsonl');
    await symlink(outside, eventsFile);
    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
    });
    await expect(operator.restart('alpha/web')).rejects.toThrow();
    expect(await readFile(outside, 'utf8')).toBe('untouched\n');
  });

  test('restart waits for manifest readiness and reports a bounded timeout as non-success', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', boot: true }],
      }),
    });
    let clock = 0;
    const attempts = [false, false, true];
    const base = driver(new Map([['alpha.service', 'active']]), []);
    const readyOperator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(root, 'ready-events.jsonl'),
      driver: {
        ...base,
        async probe() {
          return attempts.shift() ?? false;
        },
      },
      nowMs: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
    });
    expect((await readyOperator.restart('alpha/web')).status).toBe('restarted');
    expect(attempts).toHaveLength(0);

    clock = 0;
    const timeoutOperator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(root, 'timeout-events.jsonl'),
      driver: {
        ...base,
        async probe() {
          return false;
        },
      },
      nowMs: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
    });
    const timeout = await timeoutOperator.restart('alpha/web');
    expect(timeout.status).toBe('not-ready');
    expect(clock).toBe(1_000);
    expect(await timeoutOperator.pendingRestartIntents()).toEqual([]);
    const phases = (await Bun.file(path.join(root, 'timeout-events.jsonl')).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).phase);
    expect(phases).toEqual(['intent', 'mutated', 'failed']);
  });

  test('doctor reconciliation cannot erase a concurrently owned restart marker', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', boot: true }],
      }),
    });
    let enteredResolve: (() => void) | undefined;
    let restartResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => (enteredResolve = resolve));
    const restartGate = new Promise<void>((resolve) => (restartResolve = resolve));
    const base = driver(new Map([['alpha.service', 'active']]), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async restart() {
          enteredResolve?.();
          await restartGate;
        },
      },
    });
    const restart = operator.restart('alpha/web');
    await entered;
    let doctorResolved = false;
    const pending = operator
      .pendingRestartIntents()
      .finally(() => (doctorResolved = true));
    // sleeps: a quiet window: the pending read must not resolve before the restart does.
    await Bun.sleep(5);
    expect(doctorResolved).toBe(false);
    restartResolve?.();
    expect((await restart).status).toBe('restarted');
    expect(await pending).toEqual([]);
  });

  test('non-TTY and JSON are deterministic and contain no ANSI', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
      cpuNowMs: () => 1,
      readUptimeSeconds: async () => 7_200,
    });
    for (const args of [[], ['--json']]) {
      let first = '';
      let second = '';
      await runHostAppsCli({
        args,
        isTTY: false,
        operator,
        write: (value) => (first += value),
      });
      await runHostAppsCli({
        args,
        isTTY: false,
        operator,
        write: (value) => (second += value),
      });
      expect(first).toBe(second);
      expect(first).not.toContain('\u001b');
    }
  });

  test('the actual CLI list handler reads the resident authority when it is available', async () => {
    const root = await tempRoot('devkit-host-apps-resident-');
    const base = createHostAppsOperator({ catalogFile: path.join(root, 'catalog.json') });
    const residentSnapshot = await base.snapshot();
    let localSnapshots = 0;
    let residentSnapshots = 0;
    let output = '';
    const code = await runHostAppsCli({
      args: ['list', '--json'],
      isTTY: false,
      operator: {
        ...base,
        async snapshot() {
          localSnapshots += 1;
          return base.snapshot();
        },
      },
      residentRead: async (request) => {
        residentSnapshots += 1;
        return ResidentNodeReadResponseSchema.parse({
          schema: 'resident-node-read-response/v1',
          requestId: request.requestId,
          status: 'ok',
          operation: 'host-apps-snapshot',
          result: residentSnapshot,
        });
      },
      write: (value) => {
        output += value;
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual(residentSnapshot);
    expect(residentSnapshots).toBe(1);
    expect(localSnapshots).toBe(0);
  });

  test('StitchKit CLI policy rejects invalid grammar before operator execution', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const base = createHostAppsOperator({ catalogFile: path.join(root, 'catalog.json') });
    let calls = 0;
    const operator = {
      ...base,
      async snapshot() {
        calls += 1;
        return base.snapshot();
      },
      async restart(target: string) {
        calls += 1;
        return base.restart(target);
      },
    };
    const outputs: string[] = [];
    const errors: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['restart'],
        operator,
        isTTY: false,
        write: (value) => outputs.push(value),
        stderr: (value) => errors.push(value),
      }),
    ).toBe(2);
    expect(
      await runHostAppsCli({
        args: ['logs', 'alpha/web', '--lines', 'not-a-number'],
        operator,
        isTTY: false,
        write: (value) => outputs.push(value),
        stderr: (value) => errors.push(value),
      }),
    ).toBe(2);
    /* A value its flag cannot read is a usage error that names the flag, not a validation failure. */
    expect(errors.join('')).toContain(
      '--lines expects a whole number, got "not-a-number"',
    );
    expect(
      await runHostAppsCli({
        args: ['unknown'],
        operator,
        isTTY: false,
        write: (value) => outputs.push(value),
        stderr: (value) => errors.push(value),
      }),
    ).toBe(2);
    expect(calls).toBe(0);
    expect(errors.join('')).toContain('Unknown command');
    expect(outputs).toEqual([]);

    outputs.length = 0;
    expect(
      await runHostAppsCli({
        args: ['--help'],
        operator,
        isTTY: false,
        write: (value) => outputs.push(value),
        stderr: (value) => errors.push(value),
      }),
    ).toBe(0);
    expect(outputs.join('')).toContain('Commands:');
    expect(outputs.join('')).toContain('list');
    expect(calls).toBe(0);
  });

  test('boot reconciliation starts only a fully proven active target and persists receipt', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [
          { id: 'web', unit: 'alpha-web.service', app: 'alpha', boot: true },
          { id: 'jobs', unit: 'alpha-jobs.service', app: 'alpha', boot: true },
        ],
      }),
    });
    const started: string[] = [];
    const base = driver(new Map(), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async proveBoot(input) {
          return input.unit === 'alpha-web.service';
        },
        async start(unit) {
          started.push(unit);
        },
      },
      now: () => new Date('2026-08-23T01:00:00.000Z'),
    });
    const receipt = await operator.reconcile();
    expect(started).toEqual(['alpha-web.service']);
    expect(
      receipt.targets.map((entry) => [entry.identity.targetId, entry.status]),
    ).toEqual([
      ['jobs', 'binding-mismatch'],
      ['web', 'started'],
    ]);
    expect(receipt.outcome).toBe('degraded');
    expect(
      JSON.parse(await Bun.file(path.join(root, 'last-reconcile.json')).text()),
    ).toEqual(receipt);
  });

  test('boot reconciliation converges across multiple slow-start targets and exits successfully', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [
          {
            id: 'web',
            unit: 'alpha-web.service',
            app: 'alpha',
            probeUrl: ['http:', '//127.0.0.1:3001/health'].join(''),
          },
          {
            id: 'jobs',
            unit: 'alpha-jobs.service',
            app: 'alpha',
            probeUrl: ['http:', '//127.0.0.1:3002/health'].join(''),
          },
        ],
      }),
    });
    let clock = 0;
    const attempts = new Map<string, number>();
    const started: string[] = [];
    const base = driver(new Map(), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async start(unit) {
          started.push(unit);
        },
        async probe(url) {
          const count = (attempts.get(url) ?? 0) + 1;
          attempts.set(url, count);
          return count >= (url.includes('3001') ? 3 : 2);
        },
      },
      now: () => new Date('2026-08-24T12:00:00.000Z'),
      nowMs: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
    });
    const receipt = await operator.reconcile();
    expect(started).toEqual(['alpha-web.service', 'alpha-jobs.service']);
    expect(receipt.outcome).toBe('ok');
    expect(receipt.targets.map((entry) => entry.status)).toEqual(['started', 'started']);
    const outputs: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['reconcile', '--json'],
        operator,
        isTTY: false,
        write: (value) => outputs.push(value),
      }),
    ).toBe(0);
    expect(JSON.parse(outputs.join('')).outcome).toBe('ok');
  });

  test('boot reconciliation keeps readiness, start and terminal probe failures typed', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [
          {
            id: 'timeout',
            unit: 'alpha-timeout.service',
            app: 'alpha',
            probeUrl: ['http:', '//127.0.0.1:3001/health'].join(''),
            probeTimeoutMs: 200,
          },
          {
            id: 'start',
            unit: 'alpha-start.service',
            app: 'alpha',
            probeUrl: ['http:', '//127.0.0.1:3002/health'].join(''),
          },
          {
            id: 'probe',
            unit: 'alpha-probe.service',
            app: 'alpha',
            probeUrl: ['http:', '//127.0.0.1:3003/health'].join(''),
          },
        ],
      }),
    });
    let clock = 0;
    const base = driver(new Map(), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async start(unit) {
          if (unit === 'alpha-start.service') throw new Error('start refused');
        },
        async probe(url) {
          if (url.includes('3003')) throw new Error('invalid terminal response');
          return false;
        },
      },
      nowMs: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
    });
    const receipt = await operator.reconcile();
    expect(
      Object.fromEntries(
        receipt.targets.map((entry) => [entry.identity.targetId, entry.status]),
      ),
    ).toEqual({
      probe: 'probe-failed',
      start: 'start-failed',
      timeout: 'readiness-timeout',
    });
    expect(receipt.outcome).toBe('degraded');
    /* A failure keeps its cause in the receipt; a plain timeout has none to keep. */
    expect(
      Object.fromEntries(
        receipt.targets.map((entry) => [entry.identity.targetId, entry.cause]),
      ),
    ).toEqual({
      probe: 'invalid terminal response',
      start: 'start refused',
      timeout: undefined,
    });
    expect(
      JSON.parse(await Bun.file(path.join(root, 'last-reconcile.json')).text()),
    ).toEqual(receipt);
  });

  test('boot reconciliation names the failure behind a target it could not observe', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha-web.service', app: 'alpha', boot: true }],
      }),
    });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...driver(new Map(), []),
        async observe() {
          throw new Error('systemctl unreachable', { cause: new Error('bus closed') });
        },
      },
    });
    const [target] = (await operator.reconcile()).targets;
    expect(target?.status).toBe('failed');
    expect(target?.cause).toBe('systemctl unreachable <- bus closed');
  });

  test('refuses new continuous catalog rows without exact boot binding', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const legacy = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha-web.service', app: 'alpha', boot: false }],
    });
    await expect(
      registerHostAppsDeployment({
        catalogFile,
        runtimeRoot: path.join(root, 'alpha'),
        manifest: legacy,
      }),
    ).rejects.toThrow('requires exact boot binding: web');
    expect((await readHostAppsCatalog(catalogFile)).revision).toBe(0);
  });

  test('keeps legacy catalog readable and reports boot migration without starting it', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const legacy = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha-web.service', app: 'alpha', boot: false }],
    });
    const runtimeRoot = path.join(root, 'alpha');
    const artifact = path.join(
      runtimeRoot,
      'releases',
      legacy.releaseSha,
      '.release/runtime-manifest.json',
    );
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, JSON.stringify(legacy));
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: legacy.identity,
            releaseSha: legacy.releaseSha,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(legacy))
              .digest('hex'),
            activatedAt: '2026-08-23T00:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await writeFile(
      catalogFile,
      JSON.stringify({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: legacy.identity,
            runtimeRoot,
            targets: legacy.targets,
            routes: [],
            releases: [{ releaseSha: legacy.releaseSha, targets: legacy.targets }],
            ownedSystemdTargets: [{ id: 'web', unit: 'alpha-web.service' }],
            registeredAt: '2026-08-23T00:00:00.000Z',
          },
        ],
      }),
    );
    const started: string[] = [];
    const base = driver(new Map(), []);
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async start(unit) {
          started.push(unit);
        },
      },
      now: () => new Date('2026-08-23T01:00:00.000Z'),
    });
    const receipt = await operator.reconcile();
    expect(receipt.targets[0]?.status).toBe('migration-required');
    expect(started).toEqual([]);
  });

  test('file logs stay beneath state root and follow the declared name across rotation', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const release = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', log: 'logs/web.log' }],
    });
    const runtimeRoot = await installManifest({ root, catalogFile, manifest: release });
    await mkdir(path.join(runtimeRoot, 'state/logs'), { recursive: true });
    await writeFile(path.join(runtimeRoot, 'state/logs/web.log'), 'one\ntwo\n');
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
    });
    expect(await operator.logs('alpha/web', 1)).toEqual(['two']);
    await writeFile(path.join(runtimeRoot, 'state/logs/web.log'), 'three\n');
    expect(await operator.logs('alpha/web', 1)).toEqual(['three']);
  });

  test('TTY redraw supports one-key log drill-down and always restores the cursor', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
      readUptimeSeconds: async () => 7_200,
    });
    const keys = [null, 'l'];
    let output = '';
    expect(
      await runHostAppsCli({
        noColor: null,
        env: {},
        args: [],
        isTTY: true,
        term: 'xterm-256color',
        operator,
        readKey: () =>
          output.includes('alpha.service:new') ? 'q' : (keys.shift() ?? null),
        refreshMs: 0,
        maxRefreshes: 20,
        write: (value) => (output += value),
      }),
    ).toBe(0);
    expect(output).toContain('alpha.service:new');
    expect(output).toContain('DEVKIT APPS');
    expect(output).toContain('OK');
    expect(output).toContain('↑↓ move · enter');
    expect(output).toContain('s stop');
    expect(output).toContain('i insp');
    expect(output).toContain('r restart');
    expect(output.startsWith('\u001b[?1049h')).toBe(true);
    expect(output.endsWith('\u001b[?1049l')).toBe(true);
  });

  test('bare apps still enters the TUI when static vendor config variables are set, but stays static under active agent session variables', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
    });

    let interactiveOut = '';
    expect(
      await runHostAppsCli({
        noColor: null,
        env: {
          CODEX_APP_SERVER_USE_LOCAL_DAEMON: '1',
          CODEX_HOME: '/tmp/codex-home',
          ANTIGRAVITY_APP_DATA_DIR: '/tmp/antigravity-data',
        },
        args: [],
        isTTY: true,
        term: 'xterm-256color',
        operator,
        readKey: () => 'q',
        refreshMs: 0,
        maxRefreshes: 5,
        write: (value) => (interactiveOut += value),
      }),
    ).toBe(0);
    expect(interactiveOut.startsWith('\u001b[?1049h')).toBe(true);
    expect(interactiveOut).toContain('DEVKIT APPS');
    expect(interactiveOut.endsWith('\u001b[?1049l')).toBe(true);

    let agentOut = '';
    expect(
      await runHostAppsCli({
        noColor: null,
        env: {
          CODEX_APP_SERVER_USE_LOCAL_DAEMON: '1',
          CODEX_THREAD_ID: 'thread-123',
        },
        args: [],
        isTTY: true,
        term: 'xterm-256color',
        operator,
        readKey: () => {
          throw new Error('non-interactive agent mode must not open the TUI');
        },
        write: (value) => (agentOut += value),
      }),
    ).toBe(0);
    expect(agentOut.includes('\u001b[?1049h')).toBe(false);
    expect(agentOut).not.toContain('\u001b');
    expect(agentOut).not.toMatch(/[\u2500-\u257f]/);
    expect(agentOut).toContain('APP\tSTATE\tPID\tCPU\tMEM\tRESTARTS\tUPTIME\tRELEASE');
    expect(agentOut).toContain('alpha/web\trunning\t');
  });

  test('explicit apps list, piped non-TTY apps, and agent apps share identical compact flat TSV without box-drawing while preserving --json and view flags', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root: path.join(root, 'api'),
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [
          { id: 'web', unit: 'alpha-web.service', app: 'alpha' },
          { id: 'worker', unit: 'alpha-worker.service', app: 'alpha' },
        ],
      }),
    });
    await installManifest({
      root: path.join(root, 'stage'),
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'stage',
        releaseSha: 'b'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha-stage-web.service', app: 'alpha' }],
      }),
    });
    const fixedOperator = createHostAppsOperator({
      catalogFile,
      driver: driver(
        new Map([
          ['alpha-web.service', 'active'],
          ['alpha-worker.service', 'active'],
          ['alpha-stage-web.service', 'active'],
        ]),
        [],
      ),
    });
    const frozenSnapshot = await fixedOperator.snapshot();
    const stableOperator: typeof fixedOperator = {
      ...fixedOperator,
      snapshot: async () => frozenSnapshot,
    };

    const runCapture = async (
      args: string[],
      extra: { isTTY: boolean; env?: Record<string, string> },
    ) => {
      let stdout = '';
      let stderr = '';
      const code = await runHostAppsCli({
        args,
        isTTY: extra.isTTY,
        term: 'xterm-256color',
        noColor: null,
        env: extra.env ?? {},
        operator: stableOperator,
        readKey: () => {
          throw new Error('snapshot/view/json calls must not open the TUI');
        },
        write: (value) => (stdout += value),
        stderr: (value) => (stderr += value),
      });
      return { code, stdout, stderr };
    };

    const ttyList = await runCapture(['list'], { isTTY: true });
    const pipedBare = await runCapture([], { isTTY: false });
    const agentBare = await runCapture([], {
      isTTY: true,
      env: { CODEX_THREAD_ID: 'thread-compact' },
    });
    const agentList = await runCapture(['list'], {
      isTTY: true,
      env: { ANTIGRAVITY_AGENT: '1' },
    });

    expect(ttyList.code).toBe(0);
    expect(pipedBare.code).toBe(0);
    expect(agentBare.code).toBe(0);
    expect(agentList.code).toBe(0);

    // Human `apps list`, piped `apps`, and agent `apps` produce identical compact TSV (never silently JSON)
    expect(pipedBare.stdout).toBe(ttyList.stdout);
    expect(agentBare.stdout).toBe(ttyList.stdout);
    expect(agentList.stdout).toBe(ttyList.stdout);
    expect(ttyList.stdout.trimStart().startsWith('{')).toBe(false);
    expect(ttyList.stdout).not.toContain('DEVKIT APPS');
    expect(ttyList.stdout).not.toContain('\u001b');
    expect(ttyList.stdout).not.toMatch(/[\u2500-\u257f]/);

    const lines = ttyList.stdout.trimEnd().split('\n');
    const headerIdx = lines.indexOf(
      'APP\tSTATE\tPID\tCPU\tMEM\tRESTARTS\tUPTIME\tRELEASE',
    );
    expect(headerIdx).toBeGreaterThan(-1);
    const dataLines = lines.slice(headerIdx + 1, headerIdx + 4);
    expect(dataLines).toHaveLength(3);
    for (const line of dataLines) {
      expect(line.split('\t')).toHaveLength(8);
    }
    // Colliding alias/process (`alpha/web` across two deployments) disambiguates to full selector; unique keeps compact label
    expect(dataLines.some((l) => l.startsWith('alpha/api/production/web\t'))).toBe(true);
    expect(dataLines.some((l) => l.startsWith('alpha/stage/production/web\t'))).toBe(
      true,
    );
    expect(dataLines.some((l) => l.startsWith('alpha/worker\t'))).toBe(true);

    // Explicit --json preserves the exact HostAppsSnapshot contract
    const jsonResult = await runCapture(['--json'], {
      isTTY: true,
      env: { CODEX_THREAD_ID: 'thread-compact' },
    });
    expect(jsonResult.code).toBe(0);
    const parsedJson = JSON.parse(jsonResult.stdout);
    expect(parsedJson.schema).toBe('host-apps-snapshot/v4');
    expect(parsedJson.rows).toHaveLength(3);

    // Global view flags (--table, --count-by, --sort, --top) bypass TUI even on interactive TTY and keep their CLI contract
    for (const viewArgs of [
      ['--table', 'selector,state'],
      ['--count-by', 'state'],
      ['--sort', 'pid'],
      ['--top', '2'],
    ]) {
      const ttyView = await runCapture(viewArgs, { isTTY: true });
      const pipeView = await runCapture(viewArgs, { isTTY: false });
      expect(ttyView.code).toBe(pipeView.code);
      expect(ttyView.stdout).toBe(pipeView.stdout);
      expect(ttyView.stderr).toBe(pipeView.stderr);
    }
  });

  test('TTY input preserves split arrow sequences and redraws at the current width', async () => {
    const first = splitTerminalKeyChunk('', '\u001b');
    expect(first).toEqual({ pending: '\u001b', keys: [] });
    expect(splitTerminalKeyChunk(first.pending, '[A')).toEqual({
      pending: '',
      keys: ['\u001b[A'],
    });

    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'long-process-name', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const writes: string[] = [];
    const widths = [120, 20];
    await runHostAppsCli({
      noColor: null,
      env: {},
      args: [],
      isTTY: true,
      term: 'xterm-256color',
      operator: createHostAppsOperator({
        catalogFile,
        driver: driver(new Map([['alpha.service', 'active']]), []),
      }),
      readKey: () => null,
      columns: () => widths.shift() ?? 20,
      refreshMs: 0,
      maxRefreshes: 2,
      write: (value) => writes.push(value),
    });
    const redraw = writes.findLast((value) => value.includes('\n')) ?? '';
    const visible = redraw.replaceAll(
      new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g'),
      '',
    );
    expect(visible.split('\n').every((line) => line.length <= 20)).toBe(true);
  });

  test('running boot units still require binding proof and probe', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', boot: true }],
      }),
    });
    const base = driver(new Map([['alpha.service', 'active']]), []);
    let proofs = 0;
    let probes = 0;
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        ...base,
        async proveBoot() {
          proofs += 1;
          return false;
        },
        async probe() {
          probes += 1;
          return true;
        },
      },
      now: () => new Date('2026-08-23T01:00:00.000Z'),
    });
    expect((await operator.reconcile()).targets[0]?.status).toBe('binding-mismatch');
    expect(proofs).toBe(1);
    expect(probes).toBe(0);
  });

  test('catalog entry without active authority stays visible and degrades doctor', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const release = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
    });
    const runtimeRoot = path.join(root, 'alpha');
    await registerHostAppsDeployment({ catalogFile, runtimeRoot, manifest: release });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map(), []),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
    });
    const snapshot = await operator.snapshot();
    expect(snapshot.outcome).toBe('degraded');
    expect(snapshot.rows[0]?.state).toBe('missing');
    let output = '';
    expect(
      await runHostAppsCli({
        args: ['doctor', '--json'],
        operator,
        write: (value) => (output += value),
      }),
    ).toBe(1);
    expect(JSON.parse(output).status).toBe('degraded');
  });

  test('completed retention converges catalog history to roots it can still serve', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const runtimeRoot = path.join(root, 'alpha');
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);
    const shas = [shaA, shaB, shaC];
    for (const releaseSha of shas) {
      await registerHostAppsDeployment({
        catalogFile,
        runtimeRoot,
        manifest: manifest({
          projectId: 'alpha',
          deploymentId: 'api',
          releaseSha,
          targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
        }),
      });
    }
    const before = await readHostAppsCatalog(catalogFile);
    const deployment = before.deployments[0];
    if (!deployment) throw new Error('fixture deployment was not registered');
    const result = await convergeHostAppsDeploymentReleases({
      catalogFile,
      runtimeRoot,
      identity: deployment.identity,
      retainedReleaseShas: [shaB, shaC],
    });
    expect(result.removedReleaseShas).toEqual([shaA]);
    expect(result.catalog.revision).toBe(before.revision + 1);
    expect(
      result.catalog.deployments[0]?.releases.map((entry) => entry.releaseSha),
    ).toEqual([shaB, shaC]);

    const idempotent = await convergeHostAppsDeploymentReleases({
      catalogFile,
      runtimeRoot,
      identity: deployment.identity,
      retainedReleaseShas: [shaB, shaC],
    });
    expect(idempotent.removedReleaseShas).toEqual([]);
    expect(idempotent.catalog.revision).toBe(before.revision + 1);
    await expect(
      convergeHostAppsDeploymentReleases({
        catalogFile,
        runtimeRoot: path.join(root, 'other'),
        identity: deployment.identity,
        retainedReleaseShas: [shaC],
      }),
    ).rejects.toThrow('changed runtime root');
  });

  test('doctor reports durable restart intents and corrupt complete event records', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const invocationId = '00000000-0000-4000-8000-000000000001';
    await writeFile(
      path.join(root, 'pending-restarts.json'),
      JSON.stringify({
        schema: 'host-apps-pending-restarts/v1',
        invocationIds: [invocationId],
      }),
    );
    await writeFile(path.join(root, 'events.jsonl'), '{broken}\n');
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
    });
    expect(await operator.eventEvidence()).toEqual({ status: 'corrupt', events: [] });
    let output = '';
    expect(
      await runHostAppsCli({
        args: ['doctor', '--json'],
        operator,
        write: (value) => (output += value),
      }),
    ).toBe(1);
    expect(JSON.parse(output).unresolvedRestartIntents).toEqual([invocationId]);
    expect(JSON.parse(output).metricEvidence).toContainEqual({
      selector: 'alpha/api/production/web',
      metric: 'cpuPercent',
      status: 'warming',
    });
  });

  test('stale catalog and runtime locks recover without overlapping writers', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await writeFile(`${catalogFile}.lock`, '2147483647:abandoned\n');
    await writeFile(`${catalogFile}.lock.recovery`, '');
    await utimes(`${catalogFile}.lock.recovery`, new Date(0), new Date(0));
    const alpha = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
    });
    const beta = manifest({
      projectId: 'beta',
      deploymentId: 'api',
      releaseSha: 'b'.repeat(40),
      targets: [{ id: 'web', unit: 'beta.service', app: 'beta' }],
    });
    await Promise.all([
      registerHostAppsDeployment({
        catalogFile,
        runtimeRoot: path.join(root, 'alpha'),
        manifest: alpha,
      }),
      registerHostAppsDeployment({
        catalogFile,
        runtimeRoot: path.join(root, 'beta'),
        manifest: beta,
      }),
    ]);
    expect((await readHostAppsCatalog(catalogFile)).deployments).toHaveLength(2);

    const runtimeRoot = path.join(root, 'runtime');
    const runtimeLock = path.join(runtimeRoot, 'state/runtime/manifests/.registry.lock');
    await mkdir(path.dirname(runtimeLock), { recursive: true });
    await writeFile(runtimeLock, '2147483647:abandoned\n');
    await writeFile(`${runtimeLock}.recovery`, '');
    await utimes(`${runtimeLock}.recovery`, new Date(0), new Date(0));
    let active = 0;
    let maximum = 0;
    const action = () =>
      withRuntimeManifestRegistryLock(runtimeRoot, async () => {
        active += 1;
        maximum = Math.max(maximum, active);
        // sleeps: holds the registry lock long enough for a second holder to overlap if the lock were broken.
        await Bun.sleep(5);
        active -= 1;
      });
    await Promise.all([action(), action()]);
    expect(maximum).toBe(1);
  });

  test('file follow cursor preserves duplicate lines and crosses inode rotation once', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const release = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', log: 'logs/web.log' }],
    });
    const runtimeRoot = await installManifest({ root, catalogFile, manifest: release });
    const logFile = path.join(runtimeRoot, 'state/logs/web.log');
    await mkdir(path.dirname(logFile), { recursive: true });
    await writeFile(logFile, 'same\n');
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
    });
    const first = await operator.logSlice('alpha/web', 100);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('expected initial log slice');
    await appendFile(logFile, 'same\n');
    const second = await operator.logSlice('alpha/web', 100, first.cursor);
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') throw new Error('expected resumed log slice');
    expect(second.lines).toEqual(['same']);
    await rename(logFile, `${logFile}.1`);
    await writeFile(logFile, 'same\n');
    const rotated = await operator.logSlice('alpha/web', 100, second.cursor);
    expect(rotated).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'gap',
      reason: 'source-rotated',
    });
    const restarted = await operator.logSlice('alpha/web', 100);
    expect(restarted.status).toBe('ok');
    if (restarted.status !== 'ok') throw new Error('expected restarted log slice');
    expect(restarted.lines).toEqual(['same']);
    await appendFile(logFile, 'a\nb\nc\n');
    const bounded = await operator.logSlice('alpha/web', 2, restarted.cursor);
    expect(bounded.status).toBe('ok');
    if (bounded.status !== 'ok') throw new Error('expected bounded log slice');
    expect(bounded.lines).toEqual(['a', 'b']);
    const remainder = await operator.logSlice('alpha/web', 2, bounded.cursor);
    expect(remainder.status).toBe('ok');
    if (remainder.status !== 'ok') throw new Error('expected remainder log slice');
    expect(remainder.lines).toEqual(['c']);
    await writeFile(logFile, 'partial');
    const truncated = await operator.logSlice('alpha/web', 100, remainder.cursor);
    expect(truncated).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'gap',
      reason: 'source-truncated',
    });
    const partial = await operator.logSlice('alpha/web', 100);
    expect(partial.status).toBe('ok');
    if (partial.status !== 'ok') throw new Error('expected partial log slice');
    expect(partial.lines).toEqual([]);
    await appendFile(logFile, '-line\n');
    const completed = await operator.logSlice('alpha/web', 100, partial.cursor);
    expect(completed.status).toBe('ok');
    if (completed.status !== 'ok') throw new Error('expected completed log slice');
    expect(completed.lines).toEqual(['partial-line']);
  });

  test('opaque cursors are identity-bound and return typed unavailable and expired outcomes', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const alphaRoot = await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [
          { id: 'web', unit: 'alpha-web.service', app: 'alpha' },
          { id: 'jobs', unit: 'alpha-jobs.service', app: 'alpha' },
        ],
      }),
    });
    let clock = new Date('2026-08-23T01:00:00.000Z');
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(
        new Map([
          ['alpha-web.service', 'active'],
          ['alpha-jobs.service', 'active'],
        ]),
        [],
      ),
      now: () => clock,
    });
    const first = await operator.logSlice('alpha/web', 1);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('expected initial log slice');
    expect(first.cursor).toMatch(/^hal1_[A-Za-z0-9_-]+$/);
    expect(first.cursor).not.toContain('journal-cursor');
    expect(
      Buffer.from(first.cursor.slice('hal1_'.length), 'base64url').toString(),
    ).not.toContain('alpha-web.service');
    expect(await operator.logSlice('alpha/jobs', 1, first.cursor)).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'gap',
      reason: 'identity-changed',
    });
    expect(await operator.logSlice('retired/process', 1)).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'target-unavailable',
    });
    expect(await operator.logSlice('alpha/web', 1, 'hal1_invalid')).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'cursor-unavailable',
    });
    clock = new Date(clock.getTime() + 16 * 60 * 1_000);
    expect(await operator.logSlice('alpha/web', 1, first.cursor)).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'expired',
    });
    expect(alphaRoot).toContain('/alpha');
  });

  test('CLI exposes structured resume without unit path or command inputs', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    await installManifest({
      root,
      catalogFile,
      manifest: manifest({
        projectId: 'alpha',
        deploymentId: 'api',
        releaseSha: 'a'.repeat(40),
        targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
      }),
    });
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
    });
    let firstOutput = '';
    expect(
      await runHostAppsCli({
        args: ['logs', 'alpha/web', '--lines', '1', '--json'],
        isTTY: false,
        operator,
        write: (value) => (firstOutput += value),
      }),
    ).toBe(0);
    const first = JSON.parse(firstOutput);
    expect(first.schema).toBe('host-apps-log-slice/v1');
    expect(first.status).toBe('ok');
    let resumedOutput = '';
    expect(
      await runHostAppsCli({
        args: ['logs', 'alpha/web', '--cursor', first.cursor, '--json'],
        isTTY: false,
        operator,
        write: (value) => (resumedOutput += value),
      }),
    ).toBe(0);
    expect(JSON.parse(resumedOutput).status).toBe('ok');
    for (const forbidden of ['--unit', '--path', '--command']) {
      let output = '';
      let errors = '';
      expect(
        await runHostAppsCli({
          args: ['logs', 'alpha/web', forbidden, 'value'],
          isTTY: false,
          operator,
          write: (value) => (output += value),
          stderr: (value) => (errors += value),
        }),
      ).not.toBe(0);
      expect(errors).toContain('Unknown option');
      expect(output).toBe('');
    }
  });

  test('intermediate symlink cannot redirect a declared file log outside state', async () => {
    const root = await tempRoot('devkit-host-apps-');
    const catalogFile = path.join(root, 'catalog.json');
    const release = manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha', log: 'logs/web.log' }],
    });
    const runtimeRoot = await installManifest({ root, catalogFile, manifest: release });
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'web.log'), 'secret\n');
    await mkdir(path.join(runtimeRoot, 'state'), { recursive: true });
    await symlink(outside, path.join(runtimeRoot, 'state/logs'));
    const operator = createHostAppsOperator({
      catalogFile,
      driver: driver(new Map([['alpha.service', 'active']]), []),
      now: () => new Date('2026-08-23T01:00:00.000Z'),
    });
    expect(await operator.logSlice('alpha/web')).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'source-unavailable',
    });
    expect(await operator.logs('alpha/web')).toEqual([]);
  });
});

describe('the node shows what it owns', () => {
  /*
   * Each of these facts lived in its own registry and in nothing a person runs.
   * A retired deployment vanished from the snapshot, so "removed on purpose" and
   * "never existed" looked the same; a quarantined port looked free; a
   * certificate three days from expiry looked like one good for a year.
   */
  test('reads tombstones, quarantines and certificate expiry off the registries', async () => {
    const stateRoot = await tempRoot('devkit-ownership-');
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'shop',
      deploymentId: 'primary',
      environment: 'preview',
    };
    await reserveFixtureDeploymentPort({
      stateRoot,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });
    await retireDeployment({
      stateRoot,
      identity,
      reason: 'preview no longer needed',
      driver: {
        removeRoute: async () => undefined,
        stopProcesses: async () => undefined,
        removeUnits: async () => undefined,
        unregister: async () => undefined,
      },
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });

    const ownership = await readHostAppsOwnership({
      stateRoot,
      certificates: [
        {
          identity,
          routeId: 'api',
          state: 'expiring',
          notAfter: '2026-09-01T00:00:00.000Z',
          daysRemaining: 8,
        },
      ],
      now: () => new Date('2026-08-24T06:00:00.000Z'),
    });

    expect(ownership.tombstones[0]).toMatchObject({
      reason: 'preview no longer needed',
      releasedPorts: [41_000],
      stoppedAt: null,
    });
    expect(ownership.quarantinedPorts).toEqual([
      { port: 41_000, until: '2026-08-25T05:00:00.000Z' },
    ]);
    const lines = describeHostAppsOwnership(ownership).join('\n');
    expect(lines).toContain('retired shop/primary/preview');
    expect(lines).toContain('port 41000 quarantined');
    expect(lines).toContain('certificate api: expiring (8d)');
  });

  test('drops a quarantine that has elapsed and says nothing about a valid certificate', async () => {
    const stateRoot = await tempRoot('devkit-ownership-');
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'shop',
      deploymentId: 'primary',
      environment: 'production',
    };
    await reserveFixtureDeploymentPort({
      stateRoot,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });
    await releaseDeploymentReservations({
      stateRoot,
      identity,
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });

    const ownership = await readHostAppsOwnership({
      stateRoot,
      certificates: [
        {
          identity,
          routeId: 'api',
          state: 'valid',
          notAfter: '2027-01-01T00:00:00.000Z',
          daysRemaining: 130,
        },
      ],
      now: () => new Date('2026-08-27T05:00:00.000Z'),
    });

    expect(ownership.quarantinedPorts).toEqual([]);
    expect(describeHostAppsOwnership(ownership)).toEqual([]);
  });

  /* A damaged record is not evidence that a deployment was retired. */
  test('skips a damaged retirement record rather than inventing a tombstone', async () => {
    const stateRoot = await tempRoot('devkit-ownership-');
    await mkdir(path.join(stateRoot, 'retirements'), { recursive: true });
    await writeFile(
      path.join(stateRoot, 'retirements/shop__primary__preview.json'),
      '{ no',
    );

    expect((await readHostAppsOwnership({ stateRoot })).tombstones).toEqual([]);
  });
});

test('confirmed systemd restart rechecks InvocationID under the runtime lease before mutation', async () => {
  const root = await tempRoot('devkit-host-apps-');
  const catalogFile = path.join(root, 'catalog.json');
  await installManifest({
    root,
    catalogFile,
    manifest: manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
    }),
  });
  const mutations: string[] = [];
  const underlying = driver(new Map([['alpha.service', 'active']]), mutations);
  let reads = 0;
  let changeAtFence = true;
  const guarded: HostAppsDriver = {
    ...underlying,
    async observe(unit) {
      reads += 1;
      return {
        ...(await underlying.observe(unit)),
        invocationId: (changeAtFence && reads >= 3 ? 'b' : 'a').repeat(32),
      };
    },
  };
  const operator = createHostAppsOperator({ catalogFile, driver: guarded });
  const before = await operator.snapshot();
  const row = before.rows[0];
  if (!row) throw new Error('Fixture target absent');
  const expected = observeHostAppsRestart(before, row);
  if (!expected) throw new Error('Systemd invocation identity absent');
  expect(await operator.restart(row.selector, expected)).toEqual({
    status: 'stale-revision',
  });
  expect(mutations).toEqual([]);
  changeAtFence = false;
  expect((await operator.restart(row.selector, expected)).status).toBe('restarted');
  expect(mutations).toEqual(['alpha.service']);
});

test('systemd cancellation preserves unknown accepted effect and durable pending intent', async () => {
  const root = await tempRoot('devkit-host-apps-');
  const catalogFile = path.join(root, 'catalog.json');
  await installManifest({
    root,
    catalogFile,
    manifest: manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
    }),
  });
  const mutations: string[] = [];
  const underlying = driver(new Map([['alpha.service', 'active']]), mutations);
  const abort = new AbortController();
  let observations = 0;
  const controlled: HostAppsDriver = {
    ...underlying,
    async observe(unit, options) {
      options?.signal?.throwIfAborted();
      observations++;
      return underlying.observe(unit);
    },
    async restart(unit, options) {
      expect(options?.timeoutMs).toBe(5000);
      await underlying.restart(unit);
    },
    async probe(_url, _timeoutMs, options) {
      abort.abort();
      options?.signal?.throwIfAborted();
      return false;
    },
  };
  const operator = createHostAppsOperator({ catalogFile, driver: controlled });
  const before = new AbortController();
  before.abort();
  expect(await operator.restart('alpha', undefined, { signal: before.signal })).toEqual({
    status: 'cancelled',
    effect: 'not-started',
  });
  expect(observations).toBe(0);
  const result = await operator.restart('alpha', undefined, {
    signal: abort.signal,
    timeoutMs: 5000,
  });
  expect(result).toMatchObject({ status: 'cancelled', effect: 'unknown' });
  expect(mutations).toEqual(['alpha.service']);
  if (result.status !== 'cancelled' || !result.invocationId)
    throw new Error('Accepted cancellation identity absent');
  expect(await operator.pendingRestartIntents()).toEqual([result.invocationId]);
  expect((await operator.events()).at(-1)).toMatchObject({
    phase: 'cancelled',
    outcome: 'operation-cancelled-effect-unknown',
  });
});

test('a cancelled systemd restart request records the same unknown-effect event as every other cancelled step', async () => {
  const root = await tempRoot('devkit-host-apps-');
  const catalogFile = path.join(root, 'catalog.json');
  await installManifest({
    root,
    catalogFile,
    manifest: manifest({
      projectId: 'alpha',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      targets: [{ id: 'web', unit: 'alpha.service', app: 'alpha' }],
    }),
  });
  const underlying = driver(new Map([['alpha.service', 'active']]), []);
  const abort = new AbortController();
  const operator = createHostAppsOperator({
    catalogFile,
    driver: {
      ...underlying,
      async restart() {
        abort.abort();
        throw new Error('the manager request was cut off');
      },
    },
  });
  const result = await operator.restart('alpha', undefined, { signal: abort.signal });
  expect(result).toMatchObject({ status: 'cancelled', effect: 'unknown' });
  expect((await operator.events()).at(-1)).toMatchObject({
    phase: 'cancelled',
    outcome: 'operation-cancelled-effect-unknown',
  });
});

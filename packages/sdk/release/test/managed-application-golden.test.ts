import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { ApplicationSnapshotSchema } from 'stitchkit/application';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import { readDeploymentRootRegistry } from '../src/deployment/roots.ts';
import { RehearsalReceiptSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  readHostAppsCatalog,
  registerHostAppsDeployment,
} from '../src/host-apps/catalog.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  inspectManagedApplicationFirstHost,
  type ManagedApplicationFirstHostDriver,
  runManagedApplicationFirstHostCommand,
} from '../src/managed-application/managed-application-first-host.ts';
import {
  adoptManagedApplicationRelease,
  defineManagedApplicationRelease,
  type ManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import type { ManagedApplicationReleaseDeclaration } from '../src/managed-application/managed-application-release-schema.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { readManagedApplicationRuntimeProjection } from '../src/managed-application/managed-application-runtime-preset.ts';
import { createManagedApplicationRuntimeSnapshotState } from '../src/managed-application/managed-application-runtime-snapshot-state.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { readProductionRuntimeManifest } from '../src/runtime/manifest.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { createReleaseFixture, FIXTURE_REPOSITORY_ID } from './project-fixture.ts';

const LOOPBACK_HOST = '127.0.0.1';

const policy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;

function application(
  runtimeRoot: string | undefined,
  environmentFile: string,
  mode: 'pm2' | 'systemd',
  probe: ManagedBootProbe | undefined = {
    kind: 'http',
    url: ['http:', '', `${LOOPBACK_HOST}:3000`, 'health'].join('/'),
    timeoutMs: 1_000,
  },
): ManagedApplicationReleaseDeclaration {
  const common = {
    schema: 'managed-application-release/v1',
    id: 'example-worker',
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
    stateExporter: 'stitchkit-application-snapshot/v1',
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    routes: [],
    roles: [],
  } satisfies Omit<ManagedApplicationReleaseDeclaration, 'runtime'>;
  return mode === 'pm2'
    ? {
        ...common,
        runtime: {
          mode,
          ...(runtimeRoot ? { runtimeRoot } : {}),
          environmentFile,
        },
      }
    : {
        ...common,
        runtime: {
          mode,
          ...(runtimeRoot ? { runtimeRoot } : {}),
          environmentFile,
          unit: 'example-worker.service',
          launcher: '/usr/bin/bun',
          args: [],
          user: 'example',
          group: 'example',
          policy,
          nodeSockets: [],
          nodeDirectories: [],
          wireServices: [],
          probe,
        },
      };
}

function fixturePm2Supervisor(): ReleaseProcessSupervisor {
  let snapshot: ReleaseProcessSnapshot | null = null;
  return {
    id: 'pm2',
    capabilities: { targetBindingHandoff: false },
    async inspect(): Promise<Record<string, ReleaseProcessSnapshot>> {
      const snapshots: Record<string, ReleaseProcessSnapshot> = {};
      if (snapshot) snapshots['example-worker'] = snapshot;
      return snapshots;
    },
    async plan(_context, input) {
      return {
        'example-worker': input.selectedProcesses.includes('example-worker')
          ? { action: 'reconcile', reason: 'target-binding-change' }
          : { action: 'skip', reason: 'unselected' },
      };
    },
    async activate(_context, input) {
      const binding = input.bindings['example-worker'];
      if (!binding) throw new Error('Fixture process binding is missing');
      snapshot = {
        pid: (snapshot?.pid ?? 40) + 1,
        restartCount: (snapshot?.restartCount ?? -1) + 1,
        startedAt: Date.now(),
        status: 'online',
        cwd: binding.releaseRoot,
        executable: path.join(binding.releaseRoot, 'build-output'),
        releaseSha: binding.sha,
        releaseRoot: binding.releaseRoot,
        definitionCanonical: true,
        releaseEnvironment: binding.releaseEnvironment,
        supervisorDefinitionSha256: binding.supervisorDefinitionSha256,
      };
      if (!input.sameRelease) await input.switchCurrent();
      return {
        actions: { 'example-worker': 'reconcile' },
        after: { 'example-worker': snapshot },
        observation: 'complete',
        operations: [],
        handoff: null,
      };
    },
    async assertHealthy() {},
  };
}

function defineFromFixture(
  fixture: Awaited<ReturnType<typeof createReleaseFixture>>,
  runtimeMode: 'pm2' | 'systemd' = 'pm2',
  probe?: ManagedBootProbe,
): ManagedApplicationRelease {
  return defineManagedApplicationRelease({
    application: application(
      fixture.runtimeRoot,
      fixture.environmentFile,
      runtimeMode,
      probe,
    ),
    project: {
      ...fixture.project,
      /* systemd merges the streams, so the signal names the merged file. */
      ...(runtimeMode === 'systemd'
        ? {
            runtimeErrorSignals: {
              errorLog: [],
              combinedLog: ['\\bReferenceError\\b'],
            },
          }
        : {}),
    },
    observation: { deploymentId: 'primary', environment: 'production' },
    readiness: { async verify() {} },
    ...(runtimeMode === 'pm2' ? { pm2Supervisor: fixturePm2Supervisor() } : {}),
  });
}

function fullPlan(release: ManagedApplicationRelease) {
  const component = release.componentGraph.components[0];
  if (!component) throw new Error('Golden component is missing');
  return ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'full',
    reason: 'golden managed application proof',
    changedPaths: ['package.json'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: [component.id],
    gates: component.gates,
    builds: component.builds,
    outputs: component.outputs,
    reusedOutputs: [],
    processes: component.processes,
    processOutputs: { [component.processes[0] ?? 'missing']: component.outputs },
    probes: release.componentGraph.universalProbes,
    databaseImpact: true,
  });
}

describe('golden managed application release', () => {
  test('derives every repeated identity from one declaration for PM2 and systemd', async () => {
    const fixture = await createReleaseFixture();
    const pm2 = defineFromFixture(fixture);
    expect(pm2.project.id).toBe('example-worker');
    expect(pm2.project.processes.map((process) => process.name)).toEqual([
      'example-worker',
    ]);
    expect(pm2.project.managedApplicationRuntime).toMatchObject({
      applicationId: 'example-worker',
      componentId: 'example-worker',
      processName: 'example-worker',
      readinessProbeId: 'example-worker-readiness',
      runtime: {
        mode: 'pm2',
        targetId: 'example-worker',
        processName: 'example-worker',
      },
    });
    expect(pm2.project.runtimeManifest?.targets[0]).toMatchObject({
      id: 'example-worker',
      kind: 'pm2',
      processName: 'example-worker',
      probes: ['example-worker-readiness'],
    });
    expect(pm2.componentGraph.components[0]).toMatchObject({
      id: 'example-worker',
      outputs: ['build-output'],
      processes: ['example-worker'],
    });
    const deploy = defineReleaseDeployConfig({
      project: pm2.project,
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(fixture.publisherRoot, '.release-artifact'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/build.ts'),
      componentGraph: pm2.componentGraph,
    });
    expect(deploy.componentGraph?.databaseInputs).toEqual(['migrations/**']);

    const systemd = defineFromFixture(fixture, 'systemd');
    expect(systemd.project.processSupervisor.runtimeBindings).toMatchObject({
      kind: 'systemd',
      processes: {
        'example-worker': { unit: 'example-worker.service', boot: { policy } },
      },
    });
    expect(systemd.project.runtimeManifest?.targets[0]).toMatchObject({
      id: 'example-worker',
      kind: 'systemd',
      unit: 'example-worker.service',
    });
    const unit = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: systemd.project,
      releaseSha: 'a'.repeat(40),
    })[0];
    expect(unit?.stopTimeoutMs).toBe(20_000);
    expect(unit?.contents).toContain('TimeoutStopSec=20000ms');
    const manifest = createProductionRuntimeManifest({
      placements: [],
      project: systemd.project,
      repositoryId: 'owner/consumer',
      releaseSha: 'a'.repeat(40),
      previousSha: null,
    });
    const target = manifest?.targets[0];
    if (target?.kind !== 'systemd') throw new Error('Golden systemd target missing');
    expect(target.operator?.boot?.stopTimeoutMs).toBe(20_000);
  });

  test('reports complete typed first-host readiness before transport', async () => {
    const fixture = await createReleaseFixture();
    const release = defineFromFixture(fixture);
    const states = new Map<string, 'file' | 'directory' | 'missing'>([
      [release.project.environmentFile, 'missing'],
      [release.project.repositoryRoot, 'directory'],
      [releaseRuntimeRoot(release.project), 'file'],
      [path.join(releaseRuntimeRoot(release.project), 'state'), 'missing'],
    ]);
    const driver: ManagedApplicationFirstHostDriver = {
      async observePath(target) {
        return { kind: states.get(target) ?? 'missing', symbolicLink: false };
      },
      async executable(name) {
        return name !== 'pm2';
      },
      async bareRepository() {
        return 'bare';
      },
    };
    const result = await inspectManagedApplicationFirstHost({
      release,
      driver,
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });
    expect(result.status).toBe('conflicting');
    expect(result.checks.map((check) => [check.id, check.status])).toEqual([
      ['environment-file', 'missing'],
      ['repository', 'ready'],
      ['runtime-root', 'conflicting'],
      ['state-root', 'missing'],
      ['executables', 'missing'],
      ['git-version', 'ready'],
      ['supervisor-binding', 'ready'],
    ]);
    expect(
      result.checks.every((check) => check.status === 'ready' || check.remediation),
    ).toBeTrue();
    await expect(
      runManagedApplicationFirstHostCommand({ release, args: ['--path', '/tmp'] }),
    ).rejects.toThrow('accepts no paths or commands');
  });

  /*
   * The claim "the node owns the runtime root" was true of the engine and false
   * of the reference application, which carried its root in the declaration —
   * so the one project written to show the whole path was the one project that
   * never used it. A deployment that names no root is given one here, on the release
   * path, and it serves from what it was given.
   */
  test('takes the root the node issued instead of naming its own', async () => {
    const fixture = await createReleaseFixture();
    const nodeState = path.join(fixture.root, 'node-state');
    const rootless = application(undefined, fixture.environmentFile, 'pm2');
    /* The fixture names a root for every other test; this deployment names none. */
    const { runtimeRoot: declaredRoot, ...rootlessProject } = fixture.project;
    expect(declaredRoot).toBeString();
    const release = defineManagedApplicationRelease({
      application: rootless,
      project: rootlessProject,
      observation: { deploymentId: 'primary', environment: 'production' },
      readiness: { async verify() {} },
      pm2Supervisor: fixturePm2Supervisor(),
    });
    expect(release.project.runtimeRoot).toBeUndefined();

    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: {
        ...release.project,
        deployment: { deploymentId: 'primary', environment: 'production' },
      },
      plan: fullPlan(release),
      processMode: 'supervisor',
      nodeStateRoot: nodeState,
      nodeRuntimeBase: path.join(fixture.root, 'deployments'),
    });
    await runRelease(options);

    /* The node handed out exactly one root, and the release used that one. */
    const registry = await readDeploymentRootRegistry(nodeState);
    expect(registry.deployments).toHaveLength(1);
    expect(registry.deployments[0]?.origin).toBe('issued');
    const issued = registry.deployments[0]?.runtimeRoot;
    if (!issued) throw new Error('the node issues a root');
    /*
     * Asserted against the issued root, because that is the point: nothing in
     * the declaration could have told the test where to look.
     */
    expect(
      await createReleaseLayout(
        ReleaseOptionsSchema.parse({
          ...options,
          project: { ...options.project, runtimeRoot: issued },
        }),
      ),
    ).toMatchObject({ releasesRoot: path.join(issued, 'releases') });
    expect(await readFile(path.join(issued, 'current/build-output'), 'utf8')).toBe(
      'built',
    );
  }, 180_000);

  test('proves first release, snapshot observation, next release and rollback', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const release = defineFromFixture(fixture);
    const adoption = await adoptManagedApplicationRelease({
      release,
      projectRoot: fixture.publisherRoot,
    });
    expect(adoption.applicationId).toBe('example-worker');
    /* The adoption is a check: it leaves the tree clean, so the release takes it as it is. */
    expect(await git(fixture.publisherRoot, 'status', '--porcelain')).toBe('');
    const firstSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const firstOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: firstSha,
      project: release.project,
      plan: fullPlan(release),
      processMode: 'supervisor',
    });
    await runRelease(firstOptions);
    const firstLayout = createReleaseLayout(firstOptions);
    const firstManifest = await readProductionRuntimeManifest(firstLayout);
    const passport = firstManifest?.managedApplicationRuntime;
    if (!passport) throw new Error('Golden passport is missing');
    const state = createManagedApplicationRuntimeSnapshotState({
      passport,
      reportedAt: '2026-08-24T05:00:00.000Z',
      snapshot: ApplicationSnapshotSchema.parse({
        id: 'example-worker',
        epoch: '00000000-0000-4000-8000-000000000001',
        revision: 1,
        lifecycle: 'ready',
        health: 'healthy',
        ready: true,
        capturedAt: '2026-08-24T05:00:00.000Z',
        changedAt: '2026-08-24T05:00:00.000Z',
        admission: { accepting: true, accepted: 1, completed: 1, pending: 0 },
        restarting: [],
        resources: [],
      }),
    });
    const stateFile = path.join(
      fixture.runtimeRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
    );
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(state));
    const projection = await readManagedApplicationRuntimeProjection({
      runtimeRoot: fixture.runtimeRoot,
      passport,
    });
    expect(projection.state.status).toBe('observed');

    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'second\n');
    await git(fixture.publisherRoot, 'add', 'second.txt');
    await git(fixture.publisherRoot, 'commit', '-m', 'second release');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const secondSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const rehearsal = ReleaseOptionsSchema.parse({
      ...firstOptions,
      command: 'rehearse',
      sha: secondSha,
    });
    await runRelease(rehearsal);
    const receipt = RehearsalReceiptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
      ),
    );
    const deploy = ReleaseOptionsSchema.parse({
      ...rehearsal,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    });
    await runRelease(deploy);
    const rollback = ReleaseOptionsSchema.parse({
      ...firstOptions,
      command: 'rollback',
      expectedCurrent: secondSha,
    });
    await runRelease(rollback);
    expect(await getActiveReleaseSha(firstLayout)).toBe(firstSha);
    const rollbackSnapshots = await release.project.processSupervisor.inspect({
      project: release.project,
      sha: fixture.sha,
      releaseRoot: firstLayout.releaseRoot,
      currentLink: firstLayout.currentLink,
      stateRoot: firstLayout.stateRoot,
    });
    expect(rollbackSnapshots['example-worker']?.releaseSha).toBe(firstSha);
  });

  /*
   * The catalog is the node's inventory of what it owns, and a deployment under PM2 is owned. The
   * activation registers it, with the repository its passport names, in the catalog of the node it ran
   * on: nobody declares the owner a second time after the deploy, and a redeploy moves the one row.
   */
  test('registers the PM2 deployment in the node catalog at activation and keeps one row through the next release', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const nodeState = path.join(fixture.root, 'node-state');
    const release = defineFromFixture(fixture);
    await adoptManagedApplicationRelease({
      release,
      projectRoot: fixture.publisherRoot,
    });
    const firstSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const firstOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: firstSha,
      project: release.project,
      plan: fullPlan(release),
      processMode: 'supervisor',
      nodeStateRoot: nodeState,
    });
    expect(release.project.hostApps).toEqual({ enabled: true });
    await runRelease(firstOptions);
    const catalogFile = path.join(nodeState, 'catalog.json');
    const first = await readHostAppsCatalog(catalogFile);
    expect(first.deployments).toHaveLength(1);
    expect(first.deployments[0]).toMatchObject({
      identity: {
        projectId: 'example-worker',
        deploymentId: 'primary',
        environment: 'production',
      },
      repositoryId: FIXTURE_REPOSITORY_ID,
      releaseSha: firstSha,
      runtimeRoot: fixture.runtimeRoot,
      targets: [{ kind: 'pm2', id: 'example-worker', processName: 'example-worker' }],
    });

    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'second\n');
    await git(fixture.publisherRoot, 'add', 'second.txt');
    await git(fixture.publisherRoot, 'commit', '-m', 'second release');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const secondSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const rehearsal = ReleaseOptionsSchema.parse({
      ...firstOptions,
      command: 'rehearse',
      sha: secondSha,
    });
    await runRelease(rehearsal);
    const receipt = RehearsalReceiptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
      ),
    );
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...rehearsal,
        command: 'deploy',
        candidateDigest: receipt.candidateDigest,
      }),
    );
    const second = await readHostAppsCatalog(catalogFile);
    expect(second.deployments).toHaveLength(1);
    expect(second.deployments[0]).toMatchObject({
      repositoryId: FIXTURE_REPOSITORY_ID,
      releaseSha: secondSha,
    });
    expect(
      second.deployments[0]?.releases.map((entry) => entry.releaseSha).sort(),
    ).toEqual([firstSha, secondSha].sort());
    expect(second.revision).toBeGreaterThan(first.revision);
  }, 240_000);

  test('projects and restarts the canonical systemd application', async () => {
    const fixture = await createReleaseFixture();
    const release = defineFromFixture(fixture, 'systemd');
    const manifest = createProductionRuntimeManifest({
      placements: [],
      project: release.project,
      repositoryId: 'owner/consumer',
      releaseSha: fixture.sha,
      previousSha: null,
    });
    if (!manifest?.managedApplicationRuntime) throw new Error('Systemd passport missing');
    const catalogFile = path.join(fixture.root, 'apps/catalog.json');
    const artifact = path.join(
      fixture.runtimeRoot,
      'releases',
      fixture.sha,
      '.release/runtime-manifest.json',
    );
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, JSON.stringify(manifest));
    await mkdir(path.join(fixture.runtimeRoot, 'state/runtime/manifests'), {
      recursive: true,
    });
    await writeFile(
      path.join(fixture.runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: manifest.identity,
            releaseSha: manifest.releaseSha,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(manifest))
              .digest('hex'),
            activatedAt: '2026-08-24T05:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: fixture.runtimeRoot,
      manifest,
      registeredAt: '2026-08-24T05:00:00.000Z',
    });
    const state = createManagedApplicationRuntimeSnapshotState({
      passport: manifest.managedApplicationRuntime,
      snapshot: ApplicationSnapshotSchema.parse({
        id: 'example-worker',
        epoch: '00000000-0000-4000-8000-000000000002',
        revision: 2,
        lifecycle: 'ready',
        health: 'healthy',
        ready: true,
        capturedAt: '2026-08-24T05:00:00.000Z',
        changedAt: '2026-08-24T05:00:00.000Z',
        admission: { accepting: true, accepted: 2, completed: 2, pending: 0 },
        restarting: [],
        resources: [],
      }),
    });
    const stateFile = path.join(
      fixture.runtimeRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
    );
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(state));
    const restarts: string[] = [];
    const driver: HostAppsDriver = {
      async observe(unit) {
        return {
          unit,
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          result: 'success',
          pid: 42,
          restarts: restarts.length,
          activeEnterTimestampMonotonic: 1,
          cpuUsageNSec: 100n,
          memoryCurrentBytes: 1_024,
          memoryPeakBytes: 2_048,
          memoryHighBytes: 256 * 1_048_576,
          memoryLimitBytes: 256 * 1_048_576,
          memorySwapLimitBytes: 0,
          cpuQuotaPercent: 50,
          tasksCurrent: 1,
          tasksMax: 128,
          oomPolicy: 'stop',
          killMode: 'control-group',
          restart: 'on-failure',
          restartDelayMs: 5_000,
        };
      },
      async restart(unit) {
        restarts.push(unit);
      },
      async journal() {
        return { status: 'ok', lines: [], cursor: 'cursor' };
      },
      async proveBoot() {
        return true;
      },
      async start() {},
      async probe() {
        return true;
      },
    };
    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(fixture.root, 'apps/events.jsonl'),
      driver,
      readUptimeSeconds: async () => 1,
    });
    await rm(stateFile);
    expect((await operator.snapshot()).rows[0]?.application?.state).toEqual({
      status: 'unknown',
      reason: 'missing',
    });
    await writeFile(stateFile, JSON.stringify(state));
    const snapshot = await operator.snapshot();
    expect(snapshot.rows[0]?.application?.state.status).toBe('observed');
    const selector = snapshot.rows[0]?.selector;
    if (!selector) throw new Error('Golden operator selector missing');
    expect(await operator.restart(selector)).toMatchObject({ status: 'restarted' });
    expect(restarts).toEqual(['example-worker.service']);
  });

  /*
   * A queue worker, bot or scheduled processor has no listener. Before the
   * typed boot probe it had to open a port and serve HTTP for the supervisor
   * alone — a binding smuggled into a repository declaration. Readiness now
   * comes from the canonical application state the engine already owns, and the
   * HTTP driver is never consulted.
   */
  test('proves readiness for an application with no HTTP listener', async () => {
    const fixture = await createReleaseFixture();
    const release = defineFromFixture(fixture, 'systemd', {
      kind: 'application-state',
      timeoutMs: 300,
    });
    const manifest = createProductionRuntimeManifest({
      placements: [],
      project: release.project,
      repositoryId: 'owner/consumer',
      releaseSha: fixture.sha,
      previousSha: null,
    });
    const passport = manifest?.managedApplicationRuntime;
    if (!manifest || !passport) throw new Error('Systemd passport missing');
    const target = manifest.targets[0];
    if (target?.kind !== 'systemd' || !target.operator?.boot) {
      throw new Error('Managed systemd operator boot is missing');
    }
    /* The declared probe kind survives into the sealed runtime manifest. */
    expect(target.operator.boot.probe).toEqual({
      kind: 'application-state',
      timeoutMs: 300,
    });

    const catalogFile = path.join(fixture.root, 'apps/catalog.json');
    await mkdir(path.join(fixture.runtimeRoot, 'releases', fixture.sha, '.release'), {
      recursive: true,
    });
    await writeFile(
      path.join(
        fixture.runtimeRoot,
        'releases',
        fixture.sha,
        '.release/runtime-manifest.json',
      ),
      JSON.stringify(manifest),
    );
    await mkdir(path.join(fixture.runtimeRoot, 'state/runtime/manifests'), {
      recursive: true,
    });
    await writeFile(
      path.join(fixture.runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: manifest.identity,
            releaseSha: manifest.releaseSha,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(manifest))
              .digest('hex'),
            activatedAt: '2026-08-24T05:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: fixture.runtimeRoot,
      manifest,
      registeredAt: '2026-08-24T05:00:00.000Z',
    });

    const stateFile = path.join(
      fixture.runtimeRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
    );
    await mkdir(path.dirname(stateFile), { recursive: true });
    const publish = async (input: {
      reportedAt: string;
      releaseSha?: string;
      ready?: boolean;
    }): Promise<void> => {
      const state = createManagedApplicationRuntimeSnapshotState({
        passport: input.releaseSha
          ? { ...passport, releaseSha: input.releaseSha }
          : passport,
        reportedAt: input.reportedAt,
        snapshot: ApplicationSnapshotSchema.parse({
          id: 'example-worker',
          epoch: '00000000-0000-4000-8000-000000000003',
          revision: 3,
          lifecycle: input.ready === false ? 'starting' : 'ready',
          health: 'healthy',
          ready: input.ready !== false,
          capturedAt: input.reportedAt,
          changedAt: input.reportedAt,
          admission: { accepting: true, accepted: 3, completed: 3, pending: 0 },
          restarting: [],
          resources: [],
        }),
      });
      await writeFile(stateFile, JSON.stringify(state));
    };

    const restarts: string[] = [];
    let httpProbes = 0;
    const driver: HostAppsDriver = {
      async observe(unit) {
        return {
          unit,
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          result: 'success',
          pid: 42,
          restarts: restarts.length,
          activeEnterTimestampMonotonic: 1,
          cpuUsageNSec: 100n,
          memoryCurrentBytes: 1_024,
          memoryPeakBytes: 2_048,
          memoryHighBytes: 256 * 1_048_576,
          memoryLimitBytes: 256 * 1_048_576,
          memorySwapLimitBytes: 0,
          cpuQuotaPercent: 50,
          tasksCurrent: 1,
          tasksMax: 128,
          oomPolicy: 'stop',
          killMode: 'control-group',
          restart: 'on-failure',
          restartDelayMs: 5_000,
        };
      },
      async restart(unit) {
        restarts.push(unit);
      },
      async journal() {
        return { status: 'ok', lines: [], cursor: 'cursor' };
      },
      async proveBoot() {
        return true;
      },
      async start() {},
      async probe() {
        httpProbes += 1;
        throw new Error('a no-HTTP application must never be probed over HTTP');
      },
    };
    const restartAt = new Date('2026-08-24T06:00:00.000Z');
    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(fixture.root, 'apps/events.jsonl'),
      driver,
      now: () => restartAt,
      readUptimeSeconds: async () => 1,
    });

    await publish({ reportedAt: '2026-08-24T06:00:01.000Z' });
    const snapshot = await operator.snapshot();
    const selector = snapshot.rows[0]?.selector;
    if (!selector) throw new Error('Golden operator selector missing');
    expect(await operator.restart(selector)).toMatchObject({ status: 'restarted' });
    expect(restarts).toEqual(['example-worker.service']);
    expect(httpProbes).toBe(0);

    /* A snapshot published before the restart proves nothing about the process
     * that restart produced. */
    await publish({ reportedAt: '2026-08-24T05:59:59.000Z' });
    expect(await operator.restart(selector)).toMatchObject({
      status: 'not-ready',
      reason: 'readiness-timeout',
    });

    /* State left by a previous release can never satisfy this activation. */
    await publish({
      reportedAt: '2026-08-24T06:00:02.000Z',
      releaseSha: 'b'.repeat(40),
    });
    expect(await operator.restart(selector)).toMatchObject({
      status: 'not-ready',
      reason: 'readiness-timeout',
    });

    /* An unready snapshot is a bounded non-success, not a pass. */
    await publish({ reportedAt: '2026-08-24T06:00:03.000Z', ready: false });
    expect(await operator.restart(selector)).toMatchObject({
      status: 'not-ready',
      reason: 'readiness-timeout',
    });
    expect(httpProbes).toBe(0);

    /*
     * The race the freshness marker used to lose.
     *
     * The marker was taken inside the wait, which begins only after `restart`
     * has returned — so an application quick enough to publish in that gap had
     * its own evidence rejected as too old. The faster the application, the
     * likelier the false timeout, which is exactly backwards.
     */
    let tick = 0;
    const clock = () => new Date(Date.parse('2026-08-24T07:00:00.000Z') + tick * 1_000);
    const racing = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(fixture.root, 'apps/events-racing.jsonl'),
      driver: {
        ...driver,
        async restart(unit) {
          restarts.push(unit);
          /* Published between the mark and the first look, as a fast worker would. */
          await publish({ reportedAt: clock().toISOString() });
          tick += 5;
        },
      },
      now: clock,
      readUptimeSeconds: async () => 1,
    });
    const racingSnapshot = await racing.snapshot();
    const racingSelector = racingSnapshot.rows[0]?.selector;
    if (!racingSelector) throw new Error('Golden operator selector missing');

    expect(await racing.restart(racingSelector)).toMatchObject({ status: 'restarted' });
    expect(httpProbes).toBe(0);
  }, 60_000);
});

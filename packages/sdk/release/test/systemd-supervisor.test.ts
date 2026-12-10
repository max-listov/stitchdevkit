import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type {
  SystemdProcessBinding,
  SystemdSupervisorDriver,
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
  SystemdUnitState,
} from '../src/adapters/systemd-host-driver.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import type { ManagedApplicationRuntimeDeclaration } from '../src/contract/managed-application-runtime.ts';
import type { ReleaseObservationDeclaration } from '../src/contract/observation.ts';
import type {
  ProductionRuntimeManifestDeclaration,
  ProductionRuntimeTarget,
} from '../src/contract/runtime-manifest.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import { createManagedApplicationRuntimeComponentPreset } from '../src/managed-application/managed-application-runtime-preset.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import {
  processSnapshotEpochStartMs,
  type ReleaseProcessBinding,
} from '../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import type { RuntimeGeneration } from '../src/runtime/generation-contract.ts';
import { readRuntimeGeneration } from '../src/runtime/generation-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const previousSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);
const previousUnitSha256 = 'c'.repeat(64);
/** The generations are written once at module level and read by every test, so they live as long as the file. */
const fileRoot = temporaryRoots({ lifetime: 'file' });
const generationFixtureRoot = await fileRoot('systemd-generations-');
const previousRoot = path.join(generationFixtureRoot, previousSha);
const targetRoot = path.join(generationFixtureRoot, targetSha);
const managedPolicy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;
const tempRoot = temporaryRoots();

function processForUnit(unit: string) {
  if (unit === 'example-api.service') {
    return {
      name: 'example-api',
      cwd: 'services/api',
      executable: 'services/api/dist/index.js',
    };
  }
  if (unit === 'example-web.service') {
    return {
      name: 'example-web',
      cwd: 'services/web',
      executable: 'services/web/server.js',
    };
  }
  throw new Error(`Unexpected unit: ${unit}`);
}

function runtimeObservation(
  unit: string,
  environment: Readonly<Record<string, string>>,
  pid: number,
  definitionSha256?: string,
): SystemdUnitObservation {
  const bound = processForUnit(unit);
  const releaseRoot = environment.DEVKIT_RELEASE_ROOT;
  if (!releaseRoot) throw new Error('Fixture release root is missing');
  return {
    unit,
    state: 'active',
    loadState: 'loaded',
    activeState: 'active',
    subState: 'running',
    pid,
    restartCount: 0,
    startedAt: pid * 100,
    startTime: {
      status: 'known',
      value: pid * 100,
      domain: 'monotonic',
      unit: 'microseconds',
      bootId: '11111111-1111-4111-8111-111111111111',
    },
    ...(definitionSha256 ? { definitionSha256 } : {}),
    runtime: {
      environment,
      cwd: path.join(releaseRoot, bound.cwd),
      argv: ['bun', path.join(releaseRoot, bound.executable)],
      executable: '/usr/local/bin/bun',
    },
  };
}

class FakeSystemdDriver implements SystemdSupervisorDriver {
  readonly calls: string[] = [];
  readonly observations = new Map<string, SystemdUnitObservation>();
  readonly bootGenerations = new Map<string, RuntimeGeneration>();
  readonly pendingEnvironment = new Map<string, Readonly<Record<string, string>>>();
  failRestartOnce: string | null = null;
  failEveryRestart = false;
  staleRestartOnce: string | null = null;
  private nextPid = 100;
  private unitRevision = new Map<string, string>();

  constructor() {
    for (const unit of ['example-api.service', 'example-web.service']) {
      this.unitRevision.set(unit, previousUnitSha256);
      this.observations.set(
        unit,
        runtimeObservation(
          unit,
          {
            DEVKIT_RELEASE_SHA: previousSha,
            DEVKIT_RELEASE_ROOT: previousRoot,
            DEVKIT_RELEASE_STATE_ROOT: '/srv/example-service/state',
            ...(unit === 'example-api.service'
              ? { RUNTIME_DATA_ROOT: '/srv/example-service/state' }
              : {}),
          },
          this.nextPid++,
          previousUnitSha256,
        ),
      );
    }
  }

  async observe(unit: string): Promise<SystemdUnitObservation> {
    this.calls.push(`show:${unit}`);
    const observation = this.observations.get(unit);
    if (!observation) throw new Error(`Missing observation: ${unit}`);
    const root = observation.runtime?.environment.DEVKIT_RELEASE_ROOT;
    const sha = observation.runtime?.environment.DEVKIT_RELEASE_SHA;
    if (
      root &&
      sha &&
      sha === previousSha &&
      !existsSync(path.join(root, '.release.json'))
    ) {
      mkdirSync(root, { recursive: true });
      const context: ReleaseProcessContext = {
        project: portableProject,
        sha,
        releaseRoot: root,
        stateRoot: '/srv/example-service/state',
        currentLink: '/srv/example-service/current',
      };
      writeFileSync(
        path.join(root, '.release.json'),
        JSON.stringify({
          sha,
          runtimeGenerations: Object.fromEntries(
            portableProject.processes.map((entry) => [
              entry.name,
              createRuntimeGeneration(context, entry.name),
            ]),
          ),
        }),
      );
    }
    return observation;
  }

  async writeBinding(
    context: ReleaseProcessContext,
    processName: string,
    environment: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.calls.push(`write:${processName}`);
    this.pendingEnvironment.set(processName, environment);
    const sha = environment.DEVKIT_RELEASE_SHA;
    const releaseRoot = environment.DEVKIT_RELEASE_ROOT;
    if (!sha || !releaseRoot) throw new Error('Fixture binding missing');
    const generation =
      sha === targetSha && sha === context.sha && releaseRoot === context.releaseRoot
        ? createRuntimeGeneration(context, processName)
        : await readRuntimeGeneration(context, processName, { sha, releaseRoot });
    this.bootGenerations.set(processName, generation);
    if (sha === targetSha) {
      mkdirSync(releaseRoot, { recursive: true });
      writeFileSync(
        path.join(releaseRoot, '.release.json'),
        JSON.stringify({
          sha,
          runtimeGenerations: Object.fromEntries(
            context.project.processes.map((entry) => [
              entry.name,
              createRuntimeGeneration(context, entry.name),
            ]),
          ),
        }),
      );
    }
  }

  async installUnit(
    _context: ReleaseProcessContext,
    unit: string,
    expectedSha256: string,
  ): Promise<SystemdUnitInstallCheckpoint> {
    this.calls.push(`install:${unit}:${expectedSha256}`);
    const previous = this.unitRevision.get(unit) ?? 'previous-unit';
    this.unitRevision.set(unit, expectedSha256);
    return {
      unit,
      previousContents: new TextEncoder().encode(previous),
      wasEnabled: true,
    };
  }

  async commitUnits(checkpoints: readonly SystemdUnitInstallCheckpoint[]): Promise<void> {
    this.calls.push(
      `commit:${checkpoints.map((checkpoint) => checkpoint.unit).join(',')}`,
    );
  }

  async restoreUnit(checkpoint: SystemdUnitInstallCheckpoint): Promise<void> {
    this.calls.push(`restore:${checkpoint.unit}`);
    this.unitRevision.set(
      checkpoint.unit,
      new TextDecoder().decode(checkpoint.previousContents ?? new Uint8Array()),
    );
  }

  async restart(unit: string): Promise<void> {
    this.calls.push(`restart:${unit}`);
    if (this.failEveryRestart || this.failRestartOnce === unit) {
      this.failRestartOnce = null;
      this.observations.set(unit, {
        unit,
        state: 'failed',
        loadState: 'loaded',
        activeState: 'failed',
        subState: 'failed',
        pid: 0,
        restartCount: 1,
        startedAt: 0,
        startTime: { status: 'unknown', reason: 'not-reported' },
        runtime: null,
      });
      throw new Error(`Restart failed: ${unit}`);
    }
    const bound = processForUnit(unit);
    const environment = this.pendingEnvironment.get(bound.name);
    if (!environment) throw new Error(`Environment was not written: ${bound.name}`);
    const actualEnvironment =
      this.staleRestartOnce === unit
        ? { ...environment, DEVKIT_RELEASE_SHA: previousSha }
        : environment;
    this.staleRestartOnce = null;
    const next = runtimeObservation(
      unit,
      actualEnvironment,
      this.nextPid++,
      this.unitRevision.get(unit),
    );
    const generation = this.bootGenerations.get(bound.name);
    if (generation && next.runtime) {
      const interpreter = generation.boot.interpreter;
      next.runtime.executable = interpreter ?? generation.boot.executable;
      next.runtime.argv = interpreter
        ? [interpreter, generation.boot.executable, ...generation.boot.args]
        : [generation.boot.executable, ...generation.boot.args];
      next.runtime.cwd = generation.boot.cwd;
    }
    this.observations.set(unit, next);
  }

  async stop(unit: string): Promise<void> {
    this.calls.push(`stop:${unit}`);
    this.observations.set(unit, {
      unit,
      state: 'inactive',
      loadState: 'loaded',
      activeState: 'inactive',
      subState: 'dead',
      pid: 0,
      restartCount: 0,
      startedAt: 0,
      startTime: { status: 'unknown', reason: 'not-reported' },
      runtime: null,
    });
  }
}

function bindings(
  api: { sha: string; releaseRoot: string },
  web: { sha: string; releaseRoot: string },
): Record<string, ReleaseProcessBinding> {
  return {
    'example-api': { ...api, outputs: { 'services/api/dist': '1'.repeat(64) } },
    'example-web': { ...web, outputs: { 'services/web/.next': '2'.repeat(64) } },
  };
}

function createFixture(driver: FakeSystemdDriver) {
  const supervisor = createSystemdSupervisor({
    processes: {
      'example-api': { unit: 'example-api.service' },
      'example-web': { unit: 'example-web.service' },
    },
    driver,
    stabilityWindowMs: 0,
  });
  const project = boundReleaseProject({
    ...portableProject,
    /* Merged streams: the signal lives in the field that names the file. */
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: supervisor,
  });
  const context: ReleaseProcessContext = {
    project,
    sha: targetSha,
    releaseRoot: targetRoot,
    currentLink: '/srv/example-service/current',
    stateRoot: '/srv/example-service/state',
  };
  return { supervisor, project, context };
}

function createManagedFixture(driver: FakeSystemdDriver) {
  const probeUrl = ['http', '://', ['127', '0', '0', '1'].join('.'), ':3000/health'].join(
    '',
  );
  const managed: NonNullable<SystemdProcessBinding['boot']> = {
    user: 'example',
    group: 'example',
    launcher: '/opt/example/bin/bun',
    policy: managedPolicy,
    probe: { url: probeUrl, timeoutMs: 1_000 },
  };
  const supervisor = createSystemdSupervisor({
    processes: {
      'example-api': { unit: 'example-api.service', boot: managed },
      'example-web': {
        unit: 'example-web.service',
        boot: { ...managed, args: ['--production'] },
      },
    },
    driver,
    stabilityWindowMs: 0,
  });
  const target = (unit: string, id: string): ProductionRuntimeTarget => ({
    kind: 'systemd',
    id,
    unit,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: ['local-readiness'],
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    operator: { app: 'example-service', process: id },
  });
  const project = boundReleaseProject({
    ...portableProject,
    /* Merged streams: the signal lives in the field that names the file. */
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: supervisor,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    hostApps: { enabled: true },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        target('example-api.service', 'api'),
        target('example-web.service', 'web'),
      ],
    },
  });
  const context: ReleaseProcessContext = {
    project,
    sha: targetSha,
    releaseRoot: targetRoot,
    currentLink: '/srv/example-service/current',
    stateRoot: '/srv/example-service/state',
  };
  return { supervisor, project, context };
}

function createManagedApplicationFixture(driver: FakeSystemdDriver) {
  const base = createManagedFixture(driver);
  const declaration: ManagedApplicationRuntimeDeclaration = {
    schema: 'managed-application-runtime-declaration/v1',
    roles: [],
    applicationId: 'example-service',
    componentId: 'api',
    processName: 'example-api',
    packageRoot: 'services/api',
    entrypoint: 'services/api/dist/index.js',
    artifactPaths: ['services/api/dist'],
    inputs: ['services/api/src/**'],
    runtime: { mode: 'systemd', targetId: 'api' },
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'test:lifecycle',
      build: 'build',
    },
    readinessProbeId: 'local-readiness',
    stateExporter: 'stitchkit-application-snapshot/v1',
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
  };
  const project = boundReleaseProject({
    ...base.project,
    componentCommands:
      createManagedApplicationRuntimeComponentPreset(declaration).commands,
    managedApplicationRuntime: declaration,
  });
  return { ...base, project, context: { ...base.context, project } };
}

describe('systemd process supervisor', () => {
  test('inspection carries the native wall clock without replacing the monotonic identity', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createFixture(driver);
    const milliseconds = Date.parse('2026-10-24T01:46:21Z');
    for (const [unit, observed] of driver.observations) {
      driver.observations.set(unit, {
        ...observed,
        epochStart: {
          status: 'known',
          milliseconds,
          source: 'systemd-exec-main-start-timestamp',
        },
      });
    }
    const before = await supervisor.inspect(context);
    for (const observed of Object.values(before)) {
      expect(observed.startTime).toMatchObject({ status: 'known', domain: 'monotonic' });
      expect(processSnapshotEpochStartMs(observed)).toBe(milliseconds);
    }
    expect(Object.keys(before)).toHaveLength(2);
  });

  test('adopts and can restore an exact pre-passport systemd release', async () => {
    const root = await tempRoot('devkit-first-systemd-adoption-');
    const releasesRoot = path.join(root, 'releases');
    const localPreviousRoot = path.join(releasesRoot, previousSha);
    const localTargetRoot = path.join(releasesRoot, targetSha);
    await Promise.all([
      mkdir(path.join(localPreviousRoot, '.release'), { recursive: true }),
      mkdir(path.join(localTargetRoot, '.release'), { recursive: true }),
    ]);

    const driver = new FakeSystemdDriver();
    const legacy = createManagedFixture(driver);
    const managed = createManagedApplicationFixture(driver);
    const legacyManifest = createProductionRuntimeManifest({
      placements: [],
      project: legacy.project,
      repositoryId: 'owner/consumer',
      releaseSha: previousSha,
      previousSha: null,
    });
    if (!legacyManifest) throw new Error('Legacy runtime manifest is missing');
    const targetManifest = createProductionRuntimeManifest({
      placements: [],
      project: managed.project,
      repositoryId: 'owner/consumer',
      releaseSha: targetSha,
      previousSha,
    });
    if (!targetManifest) throw new Error('Target runtime manifest is missing');
    await writeFile(
      path.join(localPreviousRoot, '.release/runtime-manifest.json'),
      `${JSON.stringify(legacyManifest)}\n`,
    );
    await writeFile(
      path.join(localTargetRoot, '.release/runtime-manifest.json'),
      `${JSON.stringify(targetManifest)}\n`,
    );
    for (const [unit, observation] of driver.observations) {
      if (!observation.runtime) throw new Error(`Fixture runtime is missing: ${unit}`);
      driver.observations.set(
        unit,
        runtimeObservation(
          unit,
          {
            ...observation.runtime.environment,
            DEVKIT_RELEASE_ROOT: localPreviousRoot,
          },
          observation.pid,
          observation.definitionSha256,
        ),
      );
    }
    const context = {
      ...managed.context,
      releaseRoot: localTargetRoot,
      currentLink: path.join(root, 'current'),
    };
    const previous = await managed.supervisor.inspect(context);
    expect(previous['example-api']?.startTime).toEqual({
      status: 'known',
      value: 10_000,
      domain: 'monotonic',
      unit: 'microseconds',
      bootId: '11111111-1111-4111-8111-111111111111',
    });
    expect(previous['example-api']?.releaseEnvironment).not.toHaveProperty(
      'DEVKIT_RELEASE_IDENTITY_FILE',
    );

    const targetEnvironment = {
      DEVKIT_RELEASE_SHA: targetSha,
      DEVKIT_RELEASE_ROOT: localTargetRoot,
      DEVKIT_RELEASE_STATE_ROOT: context.stateRoot,
      DEVKIT_RELEASE_IDENTITY_FILE: path.join(
        localTargetRoot,
        '.release/managed-application-runtime-passport.json',
      ),
    };
    const targetBindings = Object.fromEntries(
      Object.entries(
        bindings(
          { sha: targetSha, releaseRoot: localTargetRoot },
          { sha: targetSha, releaseRoot: localTargetRoot },
        ),
      ).map(([name, binding]) => [
        name,
        {
          ...binding,
          releaseEnvironment:
            name === 'example-api'
              ? { ...targetEnvironment, RUNTIME_DATA_ROOT: context.stateRoot }
              : targetEnvironment,
        },
      ]),
    );
    const target = await managed.supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api', 'example-web'],
      bindings: targetBindings,
      before: previous,
      actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
      async switchCurrent() {},
    });
    expect(
      target.after['example-api']?.releaseEnvironment?.DEVKIT_RELEASE_IDENTITY_FILE,
    ).toBe(targetEnvironment.DEVKIT_RELEASE_IDENTITY_FILE);

    const rollbackContext = {
      ...context,
      sha: previousSha,
      releaseRoot: localPreviousRoot,
    };
    const rollback = await managed.supervisor.activate(rollbackContext, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api', 'example-web'],
      bindings: Object.fromEntries(
        Object.entries(
          bindings(
            { sha: previousSha, releaseRoot: localPreviousRoot },
            { sha: previousSha, releaseRoot: localPreviousRoot },
          ),
        ).map(([name, binding]) => [
          name,
          { ...binding, releaseEnvironment: previous[name]?.releaseEnvironment },
        ]),
      ),
      before: target.after,
      actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
      async switchCurrent() {},
    });
    expect(rollback.after['example-api']?.releaseEnvironment).not.toHaveProperty(
      'DEVKIT_RELEASE_IDENTITY_FILE',
    );
    const reactivated = await managed.supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api', 'example-web'],
      bindings: targetBindings,
      before: rollback.after,
      actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
      async switchCurrent() {},
    });
    for (const name of ['example-api', 'example-web']) {
      expect(
        reactivated.after[name]?.releaseEnvironment?.DEVKIT_RELEASE_IDENTITY_FILE,
      ).toBe(targetEnvironment.DEVKIT_RELEASE_IDENTITY_FILE);
    }
    const apiObservation = driver.observations.get('example-api.service');
    if (!apiObservation?.runtime) throw new Error('Managed API runtime is missing');
    driver.observations.set('example-api.service', {
      ...apiObservation,
      runtime: {
        ...apiObservation.runtime,
        environment: {
          ...apiObservation.runtime.environment,
          DEVKIT_RELEASE_IDENTITY_FILE: path.join(
            localTargetRoot,
            '.release/substituted-passport.json',
          ),
        },
      },
    });
    const substituted = await managed.supervisor.inspect(context);
    await expect(
      managed.supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: true,
        previouslyVerified: true,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: [],
        bindings: targetBindings,
        before: substituted,
        actions: { 'example-api': 'skip', 'example-web': 'skip' },
        async switchCurrent() {},
      }),
    ).rejects.toThrow('systemd activation failed');

    const substitutedObservation = driver.observations.get('example-api.service');
    if (!substitutedObservation?.runtime) {
      throw new Error('Substituted API runtime is missing');
    }
    const { DEVKIT_RELEASE_IDENTITY_FILE: _identity, ...missingIdentityEnvironment } =
      substitutedObservation.runtime.environment;
    driver.observations.set('example-api.service', {
      ...substitutedObservation,
      runtime: {
        ...substitutedObservation.runtime,
        environment: missingIdentityEnvironment,
      },
    });
    await expect(managed.supervisor.inspect(context)).rejects.toThrow(
      'Managed historical release identity environment is missing',
    );
  });

  test('rejects missing identity for a historical release that already declares managed runtime', async () => {
    const root = await tempRoot('devkit-systemd-identity-guard-');
    const releasesRoot = path.join(root, 'releases');
    const localPreviousRoot = path.join(releasesRoot, previousSha);
    const localTargetRoot = path.join(releasesRoot, targetSha);
    await mkdir(path.join(localPreviousRoot, '.release'), { recursive: true });
    const driver = new FakeSystemdDriver();
    const managed = createManagedApplicationFixture(driver);
    const manifest = createProductionRuntimeManifest({
      placements: [],
      project: managed.project,
      repositoryId: 'owner/consumer',
      releaseSha: previousSha,
      previousSha: null,
    });
    if (!manifest) throw new Error('Managed runtime manifest is missing');
    await writeFile(
      path.join(localPreviousRoot, '.release/runtime-manifest.json'),
      `${JSON.stringify(manifest)}\n`,
    );
    for (const [unit, observation] of driver.observations) {
      if (!observation.runtime) throw new Error(`Fixture runtime is missing: ${unit}`);
      driver.observations.set(
        unit,
        runtimeObservation(
          unit,
          {
            ...observation.runtime.environment,
            DEVKIT_RELEASE_ROOT: localPreviousRoot,
          },
          observation.pid,
          observation.definitionSha256,
        ),
      );
    }
    await expect(
      managed.supervisor.inspect({
        ...managed.context,
        releaseRoot: localTargetRoot,
        currentLink: path.join(root, 'current'),
      }),
    ).rejects.toThrow('Managed historical release identity environment is missing');

    const legacy = createManagedFixture(driver);
    const legacyManifest = createProductionRuntimeManifest({
      placements: [],
      project: legacy.project,
      repositoryId: 'owner/consumer',
      releaseSha: previousSha,
      previousSha: null,
    });
    if (!legacyManifest) throw new Error('Legacy runtime manifest is missing');
    const manifestPath = path.join(localPreviousRoot, '.release/runtime-manifest.json');
    await writeFile(manifestPath, '{invalid');
    await expect(
      managed.supervisor.inspect({
        ...managed.context,
        releaseRoot: localTargetRoot,
        currentLink: path.join(root, 'current'),
      }),
    ).rejects.toBeInstanceOf(SyntaxError);
    await writeFile(
      manifestPath,
      `${JSON.stringify({ ...legacyManifest, releaseSha: targetSha })}\n`,
    );
    await expect(
      managed.supervisor.inspect({
        ...managed.context,
        releaseRoot: localTargetRoot,
        currentLink: path.join(root, 'current'),
      }),
    ).rejects.toThrow('Historical release runtime manifest identity differs');
    await writeFile(
      manifestPath,
      `${JSON.stringify({
        ...legacyManifest,
        identity: { ...legacyManifest.identity, environment: 'staging' },
      })}\n`,
    );
    await expect(
      managed.supervisor.inspect({
        ...managed.context,
        releaseRoot: localTargetRoot,
        currentLink: path.join(root, 'current'),
      }),
    ).rejects.toThrow('Historical release runtime manifest identity differs');
    await rm(manifestPath);
    await expect(
      managed.supervisor.inspect({
        ...managed.context,
        releaseRoot: localTargetRoot,
        currentLink: path.join(root, 'current'),
      }),
    ).rejects.toThrow('Historical release runtime manifest is missing');

    await writeFile(manifestPath, `${JSON.stringify(legacyManifest)}\n`);
    const apiObservation = driver.observations.get('example-api.service');
    if (!apiObservation?.runtime) throw new Error('Legacy API runtime is missing');
    driver.observations.set('example-api.service', {
      ...apiObservation,
      runtime: {
        ...apiObservation.runtime,
        environment: {
          ...apiObservation.runtime.environment,
          DEVKIT_RELEASE_STATE_ROOT: path.join(root, 'wrong-state'),
          RUNTIME_DATA_ROOT: path.join(root, 'wrong-state'),
        },
      },
    });
    await expect(
      managed.supervisor.inspect({
        ...managed.context,
        releaseRoot: localTargetRoot,
        currentLink: path.join(root, 'current'),
      }),
    ).rejects.toThrow('Release binding state root differs');
    driver.observations.set('example-api.service', apiObservation);
    await writeFile(
      manifestPath,
      `${JSON.stringify({
        ...legacyManifest,
        targets: legacyManifest.targets.filter(
          (target) => target.kind !== 'systemd' || target.unit !== 'example-api.service',
        ),
      })}\n`,
    );
    await expect(
      managed.supervisor.inspect({
        ...managed.context,
        releaseRoot: localTargetRoot,
        currentLink: path.join(root, 'current'),
      }),
    ).rejects.toThrow(
      'Historical release runtime manifest does not declare the systemd unit',
    );
  });

  test('restores exact pre-cutover unit digest and identity environment', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createManagedFixture(driver);
    const legacyIdentityRelativePath = [
      '.release',
      `${['small', 'service'].join('-')}-passport.json`,
    ].join('/');
    for (const [unit, observation] of driver.observations) {
      if (!observation.runtime) throw new Error(`Fixture runtime is missing: ${unit}`);
      driver.observations.set(unit, {
        ...observation,
        runtime: {
          ...observation.runtime,
          environment: {
            ...observation.runtime.environment,
            DEVKIT_RELEASE_IDENTITY_FILE: path.join(
              previousRoot,
              legacyIdentityRelativePath,
            ),
          },
        },
      });
    }
    const previous = await supervisor.inspect(context);
    const targetEnvironment = {
      DEVKIT_RELEASE_SHA: targetSha,
      DEVKIT_RELEASE_ROOT: targetRoot,
      DEVKIT_RELEASE_STATE_ROOT: context.stateRoot,
    };
    const targetDefinitionSha256 = 'd'.repeat(64);
    await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api', 'example-web'],
      bindings: Object.fromEntries(
        Object.entries(
          bindings(
            { sha: targetSha, releaseRoot: targetRoot },
            { sha: targetSha, releaseRoot: targetRoot },
          ),
        ).map(([name, binding]) => [
          name,
          {
            ...binding,
            releaseEnvironment:
              name === 'example-api'
                ? { ...targetEnvironment, RUNTIME_DATA_ROOT: context.stateRoot }
                : targetEnvironment,
            supervisorDefinitionSha256: targetDefinitionSha256,
          },
        ]),
      ),
      before: previous,
      actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
      async switchCurrent() {},
    });

    const target = await supervisor.inspect(context);
    driver.calls.length = 0;
    const rollbackContext = {
      ...context,
      sha: previousSha,
      releaseRoot: previousRoot,
    };
    const rollback = await supervisor.activate(rollbackContext, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api', 'example-web'],
      bindings: Object.fromEntries(
        Object.entries(
          bindings(
            { sha: previousSha, releaseRoot: previousRoot },
            { sha: previousSha, releaseRoot: previousRoot },
          ),
        ).map(([name, binding]) => {
          const snapshot = previous[name];
          if (!snapshot?.releaseEnvironment || !snapshot.supervisorDefinitionSha256) {
            throw new Error(`Exact previous binding evidence is missing: ${name}`);
          }
          return [
            name,
            {
              ...binding,
              releaseEnvironment: snapshot.releaseEnvironment,
              supervisorDefinitionSha256: snapshot.supervisorDefinitionSha256,
            },
          ];
        }),
      ),
      before: target,
      actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
      async switchCurrent() {},
    });

    expect(rollback.after['example-api']?.releaseEnvironment).toEqual(
      previous['example-api']?.releaseEnvironment,
    );
    expect(rollback.after['example-api']?.supervisorDefinitionSha256).toBe(
      previousUnitSha256,
    );
    expect(
      driver.calls.filter((call) =>
        call.startsWith(`install:example-api.service:${previousUnitSha256}`),
      ),
    ).toHaveLength(1);
  });

  test('preserves the exact reboot binding for a skipped managed process', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createManagedFixture(driver);
    const before = await supervisor.inspect(context);
    driver.calls.length = 0;
    await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api'],
      bindings: bindings(
        { sha: targetSha, releaseRoot: targetRoot },
        { sha: previousSha, releaseRoot: previousRoot },
      ),
      before,
      actions: { 'example-api': 'reconcile', 'example-web': 'skip' },
      async switchCurrent() {},
    });
    expect(
      driver.calls.some((call) => call.startsWith('install:example-web.service')),
    ).toBeFalse();
    expect(driver.calls).not.toContain('write:example-web');
    expect(driver.calls).not.toContain('restart:example-web.service');
  });

  /**
   * One manager reload for the whole activation. Installing a unit used to
   * reload the manager per process, and a reload re-reads every unit on the host.
   */
  test('installs every unit, commits them once, and only then restarts', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createManagedFixture(driver);
    const before = await supervisor.inspect(context);
    driver.calls.length = 0;

    await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api', 'example-web'],
      bindings: bindings(
        { sha: targetSha, releaseRoot: targetRoot },
        { sha: targetSha, releaseRoot: targetRoot },
      ),
      before,
      actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
      async switchCurrent() {},
    });

    const steps = driver.calls
      .filter((call) => /^(install|commit|restart):/.test(call))
      .map((call) => call.split(':').slice(0, 2).join(':'));
    expect(steps).toEqual([
      'install:example-api.service',
      'install:example-web.service',
      'commit:example-api.service,example-web.service',
      'restart:example-api.service',
      'restart:example-web.service',
    ]);
  });

  test('installs only declared revision-bound units and restores exact unit bytes on failure', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createManagedFixture(driver);
    const before = await supervisor.inspect(context);
    driver.calls.length = 0;
    driver.failRestartOnce = 'example-web.service';

    await expect(
      supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['example-api', 'example-web'],
        bindings: bindings(
          { sha: targetSha, releaseRoot: targetRoot },
          { sha: targetSha, releaseRoot: targetRoot },
        ),
        before,
        actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
        async switchCurrent() {},
      }),
    ).rejects.toThrow('systemd activation failed');

    expect(driver.calls.filter((call) => call.startsWith('install:'))).toHaveLength(2);
    expect(driver.calls).toContain('restore:example-api.service');
    expect(driver.calls).toContain('restore:example-web.service');
    expect(
      driver.calls.every((call) => !call.includes('/etc/') && !call.includes('*')),
    ).toBeTrue();
  });

  test('mutates only selected declared units and preserves an exact skipped instance', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createFixture(driver);
    const before = await supervisor.inspect(context);
    driver.calls.length = 0;
    let switched = 0;
    const result = await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api'],
      bindings: bindings(
        { sha: targetSha, releaseRoot: targetRoot },
        { sha: previousSha, releaseRoot: previousRoot },
      ),
      before,
      actions: { 'example-api': 'reconcile', 'example-web': 'skip' },
      async switchCurrent() {
        switched += 1;
      },
    });

    expect(switched).toBe(1);
    expect(result.after['example-api']?.releaseSha).toBe(targetSha);
    expect(result.after['example-web']).toEqual(before['example-web']);
    expect(driver.calls).toContain('restart:example-api.service');
    expect(driver.calls).not.toContain('restart:example-web.service');
    expect(
      driver.calls.every((call) => !call.includes('*') && !call.includes('all')),
    ).toBeTrue();
  });

  test('restores every previous binding after a partial restart failure', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createFixture(driver);
    const before = await supervisor.inspect(context);
    driver.calls.length = 0;
    driver.failRestartOnce = 'example-web.service';

    let failure: ProcessActivationFailure | null = null;
    try {
      await supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['example-api', 'example-web'],
        bindings: bindings(
          { sha: targetSha, releaseRoot: targetRoot },
          { sha: targetSha, releaseRoot: targetRoot },
        ),
        before,
        actions: { 'example-api': 'reconcile', 'example-web': 'reconcile' },
        async switchCurrent() {
          throw new Error('must not switch after failed restart');
        },
      });
    } catch (error) {
      if (error instanceof ProcessActivationFailure) failure = error;
    }
    expect(failure?.result.observation).toBe('complete');
    expect(failure?.result.supervisorStates?.['example-web']).toBe('failed');
    expect(failure?.result.after['example-api']?.releaseSha).toBe(previousSha);
    expect(failure?.result.after['example-web']?.releaseSha).toBe(previousSha);
    expect(
      driver.calls.filter((call) => call === 'restart:example-api.service'),
    ).toHaveLength(2);
    expect(
      driver.calls.filter((call) => call === 'restart:example-web.service'),
    ).toHaveLength(2);
  });

  test('fails closed on stale live identity and reports unknown when recovery is ambiguous', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createFixture(driver);
    const before = await supervisor.inspect(context);
    driver.staleRestartOnce = 'example-api.service';
    driver.failEveryRestart = false;

    await expect(
      supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['example-api'],
        bindings: bindings(
          { sha: targetSha, releaseRoot: targetRoot },
          { sha: previousSha, releaseRoot: previousRoot },
        ),
        before,
        actions: { 'example-api': 'reconcile', 'example-web': 'skip' },
        async switchCurrent() {},
      }),
    ).rejects.toThrow('systemd activation failed');

    const ambiguous = new FakeSystemdDriver();
    const fixture = createFixture(ambiguous);
    const ambiguousBefore = await fixture.supervisor.inspect(fixture.context);
    ambiguous.failEveryRestart = true;
    try {
      await fixture.supervisor.activate(fixture.context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['example-api'],
        bindings: bindings(
          { sha: targetSha, releaseRoot: targetRoot },
          { sha: previousSha, releaseRoot: previousRoot },
        ),
        before: ambiguousBefore,
        actions: { 'example-api': 'reconcile', 'example-web': 'skip' },
        async switchCurrent() {},
      });
      throw new Error('Expected ambiguous activation failure');
    } catch (error) {
      if (!(error instanceof ProcessActivationFailure)) throw error;
      expect(error.result.observation).toBe('unknown');
      expect(error.result.supervisorStates?.['example-api']).toBe('failed');
    }
  });

  test('an unproven historical boot definition names what differs and what to do', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createFixture(driver);
    const before = await supervisor.inspect(context);
    const observed = driver.observations.get('example-api.service');
    if (!observed?.runtime) throw new Error('Fixture observation is missing');
    driver.observations.set('example-api.service', {
      ...observed,
      runtime: { ...observed.runtime, cwd: '/elsewhere' },
    });
    await expect(
      supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['example-api'],
        bindings: bindings(
          { sha: targetSha, releaseRoot: targetRoot },
          { sha: previousSha, releaseRoot: previousRoot },
        ),
        before,
        actions: { 'example-api': 'reconcile', 'example-web': 'skip' },
        async switchCurrent() {},
      }),
    ).rejects.toThrow(
      'example-api differs from its recorded generation in working directory; restart the unit of example-api',
    );
  });

  test('keeps failed and unknown unit state distinct and never plans either as healthy', async () => {
    const driver = new FakeSystemdDriver();
    const { supervisor, context } = createFixture(driver);
    const unitStates: Array<[string, SystemdUnitState]> = [
      ['example-api.service', 'failed'],
      ['example-web.service', 'unknown'],
    ];
    for (const [unit, state] of unitStates) {
      driver.observations.set(unit, {
        unit,
        state,
        loadState: 'loaded',
        activeState: state,
        subState: state,
        pid: 0,
        restartCount: 1,
        startedAt: 0,
        startTime: { status: 'unknown', reason: 'not-reported' },
        runtime: null,
      });
    }
    const decisions = await supervisor.plan(context, {
      sameRelease: true,
      previouslyVerified: true,
      selectedProcesses: ['example-api', 'example-web'],
      bindings: bindings(
        { sha: targetSha, releaseRoot: targetRoot },
        { sha: targetSha, releaseRoot: targetRoot },
      ),
    });
    expect(decisions).toEqual({
      'example-api': { action: 'reconcile', reason: 'unhealthy' },
      'example-web': { action: 'reconcile', reason: 'unhealthy' },
    });
    expect(await supervisor.inspect(context)).toEqual({});
  });

  test('rejects broad unit selectors and cross-validates manifest ownership both ways', () => {
    expect(() =>
      createSystemdSupervisor({ processes: { api: { unit: '*.service' } } }),
    ).toThrow();

    const driver = new FakeSystemdDriver();
    const { supervisor } = createFixture(driver);
    const observation: ReleaseObservationDeclaration = {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
    };
    const policy: ProductionRuntimeManifestDeclaration['policy'] = {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    };
    const target = (unit: string, id: string): ProductionRuntimeTarget => ({
      kind: 'systemd',
      id,
      unit,
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: ['local-readiness'],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    });

    expect(() =>
      boundReleaseProject({
        ...portableProject,
        /* Merged streams: the signal lives in the field that names the file. */
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        processSupervisor: supervisor,
        observation,
        runtimeManifest: {
          policy,
          targets: [target('example-api.service', 'api')],
        },
      }),
    ).toThrow('systemd process binding has no runtime target');
    expect(() =>
      boundReleaseProject({
        ...portableProject,
        /* Merged streams: the signal lives in the field that names the file. */
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        processSupervisor: supervisor,
        observation,
        runtimeManifest: {
          policy,
          targets: [
            target('example-api.service', 'api'),
            target('foreign.service', 'foreign'),
          ],
        },
      }),
    ).toThrow('runtime systemd target has no process binding');
    expect(() =>
      boundReleaseProject({
        ...portableProject,
        /* Merged streams: the signal lives in the field that names the file. */
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        processSupervisor: supervisor,
        observation,
        runtimeManifest: {
          policy,
          targets: [
            target('example-api.service', 'api'),
            target('example-web.service', 'web'),
          ],
        },
      }),
    ).not.toThrow();
  });
});

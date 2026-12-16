import { describe, expect, spyOn, test } from 'bun:test';
import { appendFile, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  type ReleaseAvailabilityEvidence,
  ReleaseAvailabilityEvidenceSchema,
} from '../../src/release-availability.ts';
import type { ReleaseProbe, ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import type { ProductionRuntimeManifestDeclaration } from '../src/contract/runtime-manifest.ts';
import { resolveBuildCacheKey } from '../src/engine/build-cache.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runPendingReleaseGc } from '../src/engine/gc.ts';
import { ReleaseGcIntentSchema } from '../src/engine/gc-status.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { writeRehearsalReceipt } from '../src/engine/rehearsal-receipt.ts';
import { runRelease } from '../src/engine/release.ts';
import { readReleaseServingInventory } from '../src/engine/release-inventory-evidence.ts';
import { reusedOutputForProcess } from '../src/engine/reused-output.ts';
import { activateRelease } from '../src/engine/stages/activate.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import type { ProcessActivationEvidence } from '../src/process/process-activation.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../src/process/process-binding.ts';
import { readActiveRuntimeManifestSet } from '../src/runtime/manifest-registry.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createMixedGenerationLifecycleEvidence } from './fixtures/mixed-generation-lifecycle.ts';
import { createReleaseFixture, type ReleaseFixture } from './project-fixture.ts';

function processSnapshot(
  name: string,
  binding: ReleaseProcessBinding,
  sequence: number,
): ReleaseProcessSnapshot {
  return {
    pid: sequence,
    restartCount: sequence,
    startedAt: sequence,
    startTime: {
      status: 'known',
      value: sequence,
      domain: 'unix-epoch',
      unit: 'milliseconds',
    },
    status: 'online',
    cwd: binding.releaseRoot,
    executable: path.join(binding.releaseRoot, `${name}-output`),
    releaseSha: binding.sha,
    releaseRoot: binding.releaseRoot,
    definitionCanonical: true,
  };
}

async function commitAndPush(
  fixture: ReleaseFixture,
  files: string[],
  message: string,
): Promise<string> {
  await runStageCommand({
    command: 'git',
    args: ['add', ...files],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', message],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['push', 'origin', 'main'],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return git(fixture.publisherRoot, 'rev-parse', 'HEAD');
}

/**
 * A frontend whose output is a directory holding a declared runtime-state path,
 * which is the ordinary way a framework's writable cache leaves the immutable
 * release tree — and the shape under which selective release was impossible.
 */
async function createSelectiveFixture(options?: {
  backendBytes?: number;
  frontendRuntimeState?: boolean;
  frontendBytes?: number;
  fullLifecycle?: boolean;
  measuredAvailability?: boolean;
  retainedReleases?: number;
}) {
  const runtimeState = options?.frontendRuntimeState === true;
  const retainedReleases = options?.retainedReleases ?? 1;
  const fixture = await createReleaseFixture({ retainedReleases });
  await writeFile(
    path.join(fixture.publisherRoot, 'scripts/build-backend.ts'),
    options?.backendBytes
      ? `await Bun.write('backend-output', new Uint8Array(${options.backendBytes}));\n`
      : "await Bun.write('backend-output', 'stable-backend-output');\n",
  );
  await writeFile(
    path.join(fixture.publisherRoot, 'scripts/build-frontend.ts'),
    runtimeState
      ? [
          "await Bun.write('frontend-output/index.js', 'stable-frontend-output');",
          "await Bun.write('frontend-output/cache/images/.keep', '');",
          '',
        ].join('\n')
      : options?.frontendBytes
        ? `await Bun.write('frontend-output', new Uint8Array(${options.frontendBytes}));\n`
        : "await Bun.write('frontend-output', 'stable-frontend-output');\n",
  );
  await appendFile(
    path.join(fixture.publisherRoot, '.gitignore'),
    'backend-output\nfrontend-output\n',
  );
  const initialSha = await commitAndPush(
    fixture,
    ['.gitignore', 'scripts/build-backend.ts', 'scripts/build-frontend.ts'],
    'selective fixture',
  );

  let snapshots: Record<string, ReleaseProcessSnapshot> = {};
  let activationSequence = 100;
  let activationCalls = 0;
  let failAfterMutation = false;
  const supervisor: ReleaseProcessSupervisor = {
    id: 'selective-fixture',
    runtimeBindings: {
      kind: 'systemd',
      processes: {
        backend: { unit: 'backend.service' },
        frontend: { unit: 'frontend.service' },
      },
    },
    capabilities: { targetBindingHandoff: true },
    async inspect() {
      return snapshots;
    },
    async plan(_context, input) {
      const selected = new Set(input.selectedProcesses);
      return Object.fromEntries(
        ['backend', 'frontend'].map((name) => {
          const current = snapshots[name];
          const target = input.bindings[name];
          return [
            name,
            selected.has(name)
              ? !current
                ? { action: 'reconcile', reason: 'unregistered' }
                : current.releaseSha !== target?.sha
                  ? { action: 'reconcile', reason: 'target-binding-change' }
                  : { action: 'reload', reason: 'same-target-refresh' }
              : { action: 'skip', reason: 'unselected' },
          ];
        }),
      );
    },
    async activate(_context, input) {
      activationCalls += 1;
      const selected = new Set(input.selectedProcesses);
      const actions: Record<string, ReleaseProcessAction> = {};
      const after = { ...snapshots };
      for (const name of ['backend', 'frontend']) {
        const binding = input.bindings[name];
        if (!binding) throw new Error(`Missing fixture binding: ${name}`);
        if (selected.has(name)) {
          activationSequence += 1;
          actions[name] = input.actions[name] ?? 'reconcile';
          after[name] = processSnapshot(name, binding, activationSequence);
        } else {
          actions[name] = 'skip';
        }
      }
      snapshots = after;
      if (failAfterMutation) {
        failAfterMutation = false;
        throw new ProcessActivationFailure('fixture partial mutation', {
          actions,
          after,
          observation: 'complete',
        });
      }
      if (!input.sameRelease) await input.switchCurrent();
      return { actions, after, observation: 'complete', interruptionMs: 0 };
    },
    async assertHealthy() {},
  };
  const availabilityProbe: ReleaseProbe = {
    id: 'fixture-service-ready',
    phase: 'post-activation',
    verify: async () => {},
  };
  const productionManifest: ProductionRuntimeManifestDeclaration = {
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: ['backend', 'frontend'].map((processName) => ({
      kind: 'systemd',
      id: processName,
      unit: `${processName}.service`,
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: [],
      resourceBudget: { memoryMb: 128, cpuPercent: 100 },
    })),
    routes: [],
  };
  const project = boundReleaseProject({
    ...fixture.project,
    processSupervisor: supervisor,
    database: options?.fullLifecycle ? undefined : fixture.project.database,
    observation: options?.fullLifecycle
      ? { enabled: true, deploymentId: 'primary', environment: 'production' }
      : fixture.project.observation,
    runtimeManifest: options?.fullLifecycle
      ? productionManifest
      : fixture.project.runtimeManifest,
    availabilityMeasurement: options?.measuredAvailability
      ? {
          probeId: 'fixture-service-ready',
          sampleIntervalMs: 10,
          preWindowMs: 50,
          postWindowMs: 50,
          timeoutMs: 5_000,
          sample: async () => 'ready',
        }
      : undefined,
    probes: options?.measuredAvailability
      ? [...fixture.project.probes, availabilityProbe]
      : fixture.project.probes,
    retainedReleases,
    buildCaches: [
      {
        id: 'frontend-build',
        candidatePath: 'frontend-output',
        statePath: 'build-cache/frontend',
        keyFiles: ['bun.lock'],
      },
    ],
    componentCommands: {
      gates: fixture.project.componentCommands?.gates ?? {},
      builds: {
        'backend-build': {
          executable: 'bun',
          args: ['scripts/build-backend.ts'],
        },
        'frontend-build': {
          executable: 'bun',
          args: ['scripts/build-frontend.ts'],
        },
      },
    },
    processes: [
      {
        name: 'backend',
        cwd: '.',
        executable: 'backend-output',
        outputs: ['backend-output'],
        stateRootEnv: [],
        logs: {
          out: 'logs/backend-out.log',
          error: 'logs/backend-error.log',
          combined: 'logs/backend-combined.log',
        },
      },
      {
        name: 'frontend',
        cwd: '.',
        executable: runtimeState ? 'frontend-output/index.js' : 'frontend-output',
        outputs: ['frontend-output'],
        stateRootEnv: [],
        ...(runtimeState ? { runtimeStatePaths: ['frontend-output/cache/images'] } : {}),
        logs: {
          out: 'logs/frontend-out.log',
          error: 'logs/frontend-error.log',
          combined: 'logs/frontend-combined.log',
        },
      },
    ],
  });
  const fullPlan = ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'full',
    reason: 'fixture full activation',
    changedPaths: ['package.json'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: ['backend', 'frontend'],
    gates: ['fixture-gate'],
    builds: ['backend-build', 'frontend-build'],
    outputs: ['backend-output', 'frontend-output'],
    reusedOutputs: [],
    processes: ['backend', 'frontend'],
    processOutputs: {
      backend: ['backend-output'],
      frontend: ['frontend-output'],
    },
    probes: [],
    databaseImpact: false,
  });
  const initialOptions = ReleaseOptionsSchema.parse({
    ...fixture.options,
    command: 'bootstrap',
    sha: initialSha,
    project,
    processMode: 'supervisor',
    plan: fullPlan,
  });
  let initialEvidence: ProcessActivationEvidence | undefined;
  if (options?.fullLifecycle) {
    await runRelease(initialOptions);
    initialEvidence =
      (await readReleaseMetadata(createReleaseLayout(initialOptions)))
        .processActivation ?? undefined;
  } else {
    await syncSource(initialOptions);
    await prepareRelease(initialOptions);
    initialEvidence = await activateRelease(initialOptions, {});
  }
  if (!initialEvidence) throw new Error('Initial activation evidence is missing');
  const initialAvailability: ReleaseAvailabilityEvidence = options?.fullLifecycle
    ? ReleaseAttemptSchema.parse(
        JSON.parse(
          await readFile(createReleaseLayout(initialOptions).attemptReportPath, 'utf8'),
        ),
      ).availability
    : ReleaseAvailabilityEvidenceSchema.parse({
        status: 'not-measured',
        targetBindingStrategy: project.processActivation.targetBindingStrategy,
        interruptionMs: null,
      });

  return {
    fixture,
    project,
    initialSha,
    initialEvidence,
    initialAvailability,
    getActivationCalls: () => activationCalls,
    makeFrontendUnhealthy() {
      const frontend = snapshots.frontend;
      if (!frontend) throw new Error('Frontend fixture snapshot is missing');
      snapshots = {
        ...snapshots,
        frontend: { ...frontend, status: 'stopped' },
      };
    },
    failNextActivationAfterMutation() {
      failAfterMutation = true;
    },
  };
}

function selectivePlan() {
  return ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'selective',
    reason: 'backend-only fixture activation',
    changedPaths: ['packages/backend/src/change.ts'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: ['backend'],
    gates: ['fixture-gate'],
    builds: ['backend-build'],
    outputs: ['backend-output'],
    reusedOutputs: ['frontend-output'],
    processes: ['backend'],
    processOutputs: {
      backend: ['backend-output'],
      frontend: ['frontend-output'],
    },
    probes: [],
    databaseImpact: false,
  });
}

describe('selective process activation', () => {
  test('reuses the active frontend output without restoring or saving its build cache', async () => {
    const setup = await createSelectiveFixture({ frontendBytes: 64 * 1024 * 1024 });
    const cache = setup.project.buildCaches[0];
    if (!cache) throw new Error('Frontend build cache fixture is missing');
    const initialLayout = createReleaseLayout(setup.fixture.options);
    const activeRoot = path.join(initialLayout.releasesRoot, setup.initialSha);
    const cacheKey = await resolveBuildCacheKey(activeRoot, cache);
    const persistentCache = path.join(
      initialLayout.stateRoot,
      'build-cache/frontend',
      cacheKey,
    );
    await writeFile(persistentCache, 'poisoned-cache-output');

    const sourcePath = 'packages/backend/src/cache-isolation.ts';
    await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
      recursive: true,
    });
    await writeFile(
      path.join(setup.fixture.publisherRoot, sourcePath),
      'export const cacheIsolation = true;\n',
    );
    const sha = await commitAndPush(
      setup.fixture,
      [sourcePath],
      'backend release with reused frontend cache',
    );
    const options = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'deploy',
      sha,
      project: setup.project,
      processMode: 'supervisor',
      plan: selectivePlan(),
    });
    await syncSource(options);
    const startedAt = Date.now();
    await prepareRelease(options);
    const prepareDurationMs = Date.now() - startedAt;
    const layout = createReleaseLayout(options);

    expect(
      await pathExists(path.join(layout.releaseRoot, 'frontend-output')),
    ).toBeFalse();
    expect(await Bun.file(persistentCache).text()).toBe('poisoned-cache-output');
    expect(await Bun.file(path.join(layout.releaseRoot, 'backend-output')).text()).toBe(
      'stable-backend-output',
    );
    const metadata = await readReleaseMetadata(layout);
    expect(
      reusedOutputForProcess(metadata.reusedOutputBindings, 'frontend-output', 'frontend')
        ?.sha,
    ).toBe(setup.initialSha);
    expect(metadata.artifactOperations).toContainEqual({
      id: 'reused-output-copy',
      durationMs: 0,
      bytes: 0,
      source: 'not-copied',
    });
    const receipt = await writeRehearsalReceipt(
      ReleaseOptionsSchema.parse({
        ...options,
        runnerSha256: '0'.repeat(64),
        transportRunId: 'selective-benchmark',
      }),
      {
        requirements: {},
        preactivationProbes: {},
        probeAttempts: {},
        probeAttemptEvidence: {},
        migrationFingerprint: null,
        databaseTransition: null,
      },
    );
    expect(receipt.outputTrees['frontend-output']).toBeUndefined();
    expect(receipt.artifactOperations.map((operation) => operation.id)).toContain(
      'candidate-digest',
    );
    expect(prepareDurationMs).toBeLessThanOrEqual(60_000);
    console.log(
      JSON.stringify({
        selectiveReleaseBenchmark: {
          fixtureBytes: 64 * 1024 * 1024,
          prepareDurationMs,
          candidateContainsReusedOutput: false,
          artifactOperations: receipt.artifactOperations,
          sloMs: 60_000,
          status: 'passed',
        },
      }),
    );
  });

  test('keeps one frontend instance and pinned binding across three backend releases', async () => {
    const setup = await createSelectiveFixture();
    const originalFrontend = setup.initialEvidence.after.frontend;
    const originalBinding = setup.initialEvidence.bindings.frontend;
    if (!originalFrontend || !originalBinding) {
      throw new Error('Initial frontend evidence is missing');
    }

    for (let iteration = 1; iteration <= 3; iteration += 1) {
      const sourcePath = `packages/backend/src/change-${iteration}.ts`;
      await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
        recursive: true,
      });
      await writeFile(
        path.join(setup.fixture.publisherRoot, sourcePath),
        `export const iteration = ${iteration};\n`,
      );
      const sha = await commitAndPush(
        setup.fixture,
        [sourcePath],
        `backend release ${iteration}`,
      );
      const options = ReleaseOptionsSchema.parse({
        ...setup.fixture.options,
        command: 'deploy',
        sha,
        project: setup.project,
        processMode: 'supervisor',
        plan: selectivePlan(),
      });
      await syncSource(options);
      await prepareRelease(options);
      const evidence = await activateRelease(options, {});
      expect(evidence.actions.backend).toBe('reconcile');
      expect(evidence.actions.frontend).toBe('skip');
      expect(evidence.after.frontend).toEqual(originalFrontend);
      expect(evidence.bindings.frontend).toEqual(originalBinding);
      await cleanupReleases(options);
      expect(await pathExists(originalBinding.releaseRoot)).toBe(true);
    }

    expect(setup.getActivationCalls()).toBe(4);
  });

  /**
   * The shape that made selective release impossible for a whole project.
   *
   * A declared runtime-state path becomes a link whose text carries the release
   * SHA, and the output hash read that text. So the skipped process's tree in
   * the candidate could never equal the one recorded in its binding — the SHAs
   * differ by construction — and `activate` refused every selective release
   * with `Skipped process output differs from its runtime binding`, on an empty
   * diff, on a healthy host, with a correctly computed plan. The only way to
   * release was `--force-full`: measured at a consumer, 391 seconds against
   * about fifteen of actual work.
   *
   * Two in a row, because one proves the first SHA change and two prove that
   * the binding recorded by the first is usable by the second.
   */
  test('skips a process whose output holds a declared runtime-state path', async () => {
    const setup = await createSelectiveFixture({ frontendRuntimeState: true });
    const originalBinding = setup.initialEvidence.bindings.frontend;
    if (!originalBinding) throw new Error('Frontend fixture binding is missing');
    const layout = createReleaseLayout(setup.fixture.options);
    /* The link is really there, and really carries the release SHA. */
    expect(
      await readlink(
        path.join(layout.releasesRoot, setup.initialSha, 'frontend-output/cache/images'),
      ),
    ).toContain(setup.initialSha);

    for (const iteration of [1, 2]) {
      const sourcePath = `packages/backend/src/runtime-state-${iteration}.ts`;
      await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
        recursive: true,
      });
      await writeFile(
        path.join(setup.fixture.publisherRoot, sourcePath),
        `export const iteration = ${iteration};\n`,
      );
      const sha = await commitAndPush(
        setup.fixture,
        [sourcePath],
        `runtime-state selective ${iteration}`,
      );
      const options = ReleaseOptionsSchema.parse({
        ...setup.fixture.options,
        command: 'deploy',
        sha,
        project: setup.project,
        processMode: 'supervisor',
        plan: selectivePlan(),
      });
      await syncSource(options);
      await prepareRelease(options);
      const evidence = await activateRelease(options, {});

      expect(evidence.actions.frontend).toBe('skip');
      expect(evidence.actions.backend).toBe('reconcile');
      /* The skipped process keeps the release it is actually running. */
      expect(evidence.bindings.frontend?.sha).toBe(originalBinding.sha);
      expect(evidence.bindings.frontend?.releaseRoot).toBe(originalBinding.releaseRoot);
      /* The candidate carries no bytes for a process that remains on its prior binding. */
      expect(
        await pathExists(path.join(layout.releasesRoot, sha, 'frontend-output')),
      ).toBeFalse();
      await cleanupReleases(options);
    }
  }, 120_000);

  /**
   * The other half: excluding the release-owned path must not blunt the check
   * that the live tree is untouched. A write into the skipped process's own
   * output is still a write, and still refused.
   */
  test('still refuses a skipped process whose live output was written to', async () => {
    const setup = await createSelectiveFixture({ frontendRuntimeState: true });
    const layout = createReleaseLayout(setup.fixture.options);
    await writeFile(
      path.join(layout.releasesRoot, setup.initialSha, 'frontend-output/index.js'),
      'tampered after activation',
    );
    const sourcePath = 'packages/backend/src/tampered.ts';
    await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
      recursive: true,
    });
    await writeFile(
      path.join(setup.fixture.publisherRoot, sourcePath),
      'export const tampered = true;\n',
    );
    const sha = await commitAndPush(setup.fixture, [sourcePath], 'tampered live output');
    const options = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'deploy',
      sha,
      project: setup.project,
      processMode: 'supervisor',
      plan: selectivePlan(),
    });
    await syncSource(options);
    await prepareRelease(options);

    await expect(activateRelease(options, {})).rejects.toThrow(
      'Skipped process output changed in its runtime root: frontend',
    );
  }, 120_000);

  test('rejects an unhealthy skipped process before switching current or calling the supervisor', async () => {
    const setup = await createSelectiveFixture();
    setup.makeFrontendUnhealthy();
    const sourcePath = 'packages/backend/src/unhealthy-skip.ts';
    await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
      recursive: true,
    });
    await writeFile(
      path.join(setup.fixture.publisherRoot, sourcePath),
      'export const unhealthySkip = true;\n',
    );
    const sha = await commitAndPush(
      setup.fixture,
      [sourcePath],
      'unhealthy skipped process',
    );
    const options = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'deploy',
      sha,
      project: setup.project,
      processMode: 'supervisor',
      plan: selectivePlan(),
    });
    await syncSource(options);
    await prepareRelease(options);
    const callsBefore = setup.getActivationCalls();

    await expect(activateRelease(options, {})).rejects.toThrow(
      'Process is not healthy before activation: frontend',
    );
    expect(setup.getActivationCalls()).toBe(callsBefore);
    const layout = createReleaseLayout(options);
    expect(path.basename(await readlink(layout.currentLink))).toBe(setup.initialSha);
  });

  test('persists intent and observed bindings after a partial mutation', async () => {
    const setup = await createSelectiveFixture();
    setup.failNextActivationAfterMutation();
    const sourcePath = 'packages/backend/src/partial-failure.ts';
    await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
      recursive: true,
    });
    await writeFile(
      path.join(setup.fixture.publisherRoot, sourcePath),
      'export const partialFailure = true;\n',
    );
    const sha = await commitAndPush(
      setup.fixture,
      [sourcePath],
      'partial backend activation',
    );
    const options = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'deploy',
      sha,
      project: setup.project,
      processMode: 'supervisor',
      plan: selectivePlan(),
    });
    await syncSource(options);
    await prepareRelease(options);

    const warning = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(activateRelease(options, {})).rejects.toThrow(
        'fixture partial mutation',
      );
      expect(warning).toHaveBeenCalledWith(
        '⚠ disruptive target-binding activation: service interruption is allowed and will be measured',
      );
    } finally {
      warning.mockRestore();
    }
    const layout = createReleaseLayout(options);
    const metadata = await readReleaseMetadata(layout);
    expect(metadata.processActivationIntent?.intendedBindings.frontend?.sha).toBe(
      setup.initialSha,
    );
    expect(metadata.processActivation?.bindings.backend?.sha).toBe(sha);
    expect(metadata.processActivation?.bindings.frontend?.sha).toBe(setup.initialSha);
    expect(metadata.processActivation?.targetBindingStrategy).toBe('disruptive');
    // The custom supervisor provided no interruption measurement.
    expect(metadata.processActivation?.interruptionMs).toBeNull();
    await cleanupReleases(options);
    expect(
      await pathExists(metadata.processActivation?.bindings.frontend?.releaseRoot ?? ''),
    ).toBe(true);
  });

  test('automatic selective rollback restores only the selected process', async () => {
    const setup = await createSelectiveFixture();
    const originalFrontend = setup.initialEvidence.after.frontend;
    if (!originalFrontend) throw new Error('Initial frontend snapshot is missing');
    const sourcePath = 'packages/backend/src/recovery-scope.ts';
    await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
      recursive: true,
    });
    await writeFile(
      path.join(setup.fixture.publisherRoot, sourcePath),
      'export const recoveryScope = true;\n',
    );
    const sha = await commitAndPush(
      setup.fixture,
      [sourcePath],
      'selective recovery scope',
    );
    const rehearsal = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'rehearse',
      sha,
      project: setup.project,
      processMode: 'supervisor',
      plan: selectivePlan(),
    });
    await runRelease(rehearsal);
    const receipt: unknown = JSON.parse(
      await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
    );
    if (typeof receipt !== 'object' || receipt === null) {
      throw new Error('Selective rehearsal receipt is invalid');
    }
    const candidateDigest = Reflect.get(receipt, 'candidateDigest');
    if (typeof candidateDigest !== 'string') {
      throw new Error('Selective candidate digest is missing');
    }
    const deployment = ReleaseOptionsSchema.parse({
      ...rehearsal,
      command: 'deploy',
      candidateDigest,
    });
    setup.failNextActivationAfterMutation();

    await expect(runRelease(deployment)).rejects.toThrow('fixture partial mutation');

    const layout = createReleaseLayout(deployment);
    expect(path.basename(await readlink(layout.currentLink))).toBe(setup.initialSha);
    const rollbackMetadata = await readReleaseMetadata(
      createReleaseLayout({ ...deployment, sha: setup.initialSha }),
    );
    expect(rollbackMetadata.processActivation?.selectedProcesses).toEqual(['backend']);
    expect(rollbackMetadata.processActivation?.actions.frontend).toBe('skip');
    expect(rollbackMetadata.processActivation?.targetBindingStrategy).toBe('disruptive');
    expect(rollbackMetadata.processActivation?.interruptionMs).toBeNumber();
    expect(rollbackMetadata.processActivation?.before.frontend).toEqual(originalFrontend);
    expect(rollbackMetadata.processActivation?.after.frontend).toEqual(originalFrontend);
  });

  test('canonical mixed-generation lifecycle rolls back and reactivates exact bindings', async () => {
    const conformanceStartedAt = new Date().toISOString();
    const setup = await createSelectiveFixture({
      backendBytes: 64 * 1024 * 1024,
      fullLifecycle: true,
      measuredAvailability: true,
      retainedReleases: 2,
    });
    const originalFrontend = setup.initialEvidence.after.frontend;
    const originalFrontendBinding = setup.initialEvidence.bindings.frontend;
    if (!originalFrontend || !originalFrontendBinding) {
      throw new Error('Initial frontend evidence is missing');
    }

    const selectiveShas: string[] = [];
    const selectiveEvidence: ProcessActivationEvidence[] = [];
    const selectiveAvailability: ReleaseAvailabilityEvidence[] = [];
    for (const generation of ['b', 'c']) {
      const sourcePath = `packages/backend/src/generation-${generation}.ts`;
      await mkdir(path.dirname(path.join(setup.fixture.publisherRoot, sourcePath)), {
        recursive: true,
      });
      await writeFile(
        path.join(setup.fixture.publisherRoot, sourcePath),
        `export const generation = '${generation}';\n`,
      );
      const sha = await commitAndPush(
        setup.fixture,
        [sourcePath],
        `backend generation ${generation}`,
      );
      selectiveShas.push(sha);
      const options = ReleaseOptionsSchema.parse({
        ...setup.fixture.options,
        command: 'auto',
        sha,
        project: setup.project,
        processMode: 'supervisor',
        plan: selectivePlan(),
      });
      await runRelease(options);
      const evidence = (await readReleaseMetadata(createReleaseLayout(options)))
        .processActivation;
      if (!evidence?.activationSet) {
        throw new Error('Selective activation-set evidence is missing');
      }
      selectiveEvidence.push(evidence);
      selectiveAvailability.push(
        ReleaseAttemptSchema.parse(
          JSON.parse(
            await readFile(createReleaseLayout(options).attemptReportPath, 'utf8'),
          ),
        ).availability,
      );
      expect(
        await pathExists(
          path.join(createReleaseLayout(options).releaseRoot, 'frontend-output'),
        ),
      ).toBeFalse();
    }

    const [generationB, generationC] = selectiveShas;
    if (!generationB || !generationC) {
      throw new Error('Selective generation SHAs are missing');
    }
    const generationCOptions = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'verify',
      sha: generationC,
      project: setup.project,
      processMode: 'supervisor',
      plan: undefined,
    });
    const retainedReceiptBeforeRollback = await readFile(
      createReleaseLayout(generationCOptions).rehearsalReceiptPath,
    );
    const rollback = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'rollback',
      sha: generationB,
      expectedCurrent: generationC,
      project: setup.project,
      processMode: 'supervisor',
      plan: undefined,
    });
    const rollbackLayout = createReleaseLayout(rollback);
    const selectedOutput = path.join(rollbackLayout.releaseRoot, 'backend-output');
    const selectedBytes = await readFile(selectedOutput);
    await writeFile(selectedOutput, 'tampered retained backend');
    const callsBeforeTamper = setup.getActivationCalls();
    await expect(activateRelease(rollback, {})).rejects.toThrow(
      'Selected rollback process output changed: backend',
    );
    expect(setup.getActivationCalls()).toBe(callsBeforeTamper);
    expect(path.basename(await readlink(rollbackLayout.currentLink))).toBe(generationC);
    await writeFile(selectedOutput, selectedBytes);

    await rm(selectedOutput);
    const callsBeforeMissing = setup.getActivationCalls();
    await expect(activateRelease(rollback, {})).rejects.toThrow('ENOENT');
    expect(setup.getActivationCalls()).toBe(callsBeforeMissing);
    expect(path.basename(await readlink(rollbackLayout.currentLink))).toBe(generationC);
    await writeFile(selectedOutput, selectedBytes);

    await runRelease(rollback);
    const rollbackAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(rollbackLayout.attemptReportPath, 'utf8')),
    );
    const rollbackInventories = rollbackAttempt.cleanup?.releaseInventoryEvidence;
    if (!rollbackInventories) {
      throw new Error('Rollback cleanup inventory evidence is missing');
    }
    for (const sha of [generationB, generationC]) {
      const measured = rollbackInventories.find((entry) => entry.artifactId === sha);
      const published = await readReleaseServingInventory(
        rollbackLayout.runtimeRoot,
        sha,
      );
      if (!measured || !published) {
        throw new Error(`Rollback did not publish retained inventory for ${sha}`);
      }
      expect(published.inventory).toEqual(measured);
    }
    const rolledBack = (await readReleaseMetadata(rollbackLayout)).processActivation;
    if (!rolledBack) throw new Error('Rollback activation evidence is missing');
    const rollbackAvailability = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(rollbackLayout.attemptReportPath, 'utf8')),
    ).availability;
    expect(rolledBack.selectedProcesses).toEqual(['backend']);
    expect(rolledBack.bindings.backend?.sha).toBe(generationB);
    expect(rolledBack.actions.frontend).toBe('skip');
    expect(rolledBack.bindings.frontend).toEqual(originalFrontendBinding);
    expect(rolledBack.after.frontend).toEqual(originalFrontend);
    const registryAfterRollback = await readActiveRuntimeManifestSet(
      setup.fixture.runtimeRoot,
    );
    expect(registryAfterRollback?.manifests[0]?.rollbackReleaseSha).toBe(generationC);
    expect(
      await pathExists(
        createReleaseLayout({ ...rollback, sha: generationC }).releaseRoot,
      ),
    ).toBeTrue();
    await runPendingReleaseGc(generationCOptions);
    const maintenance = ReleaseGcIntentSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(generationCOptions).gcReceiptPath, 'utf8'),
      ),
    );
    if (!maintenance.report?.evidenceReference) {
      throw new Error('Maintenance evidence reference is missing');
    }
    const releaseRootInventory = maintenance.report.inventoryClasses?.find(
      (entry) => entry.class === 'release-root',
    );
    if (!releaseRootInventory) {
      throw new Error('Release-root inventory attribution is missing');
    }
    expect(releaseRootInventory.measuredArtifacts).toBe(0);
    expect(releaseRootInventory.reusedArtifacts).toBe(releaseRootInventory.artifacts);
    expect(
      maintenance.report.releaseInventoryEvidence.filter((entry) =>
        [generationB, generationC].includes(entry.artifactId),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          artifactId: generationB,
          source: 'durable-index',
        }),
        expect.objectContaining({
          artifactId: generationC,
          source: 'durable-index',
        }),
      ]),
    );
    expect(maintenance.report.inventoryClasses?.length).toBeGreaterThanOrEqual(4);

    const reactivate = ReleaseOptionsSchema.parse({
      ...setup.fixture.options,
      command: 'auto',
      sha: generationC,
      expectedCurrent: generationB,
      project: setup.project,
      processMode: 'supervisor',
      plan: selectivePlan(),
    });
    const reactivationLayout = createReleaseLayout(reactivate);
    const reactivationOutput = path.join(
      reactivationLayout.releaseRoot,
      'backend-output',
    );
    const reactivationBytes = await readFile(reactivationOutput);
    await writeFile(reactivationOutput, 'tampered retained candidate');
    const callsBeforeReactivationTamper = setup.getActivationCalls();
    await expect(runRelease(reactivate)).rejects.toThrow(
      'Candidate component outputs changed after seal',
    );
    expect(setup.getActivationCalls()).toBe(callsBeforeReactivationTamper);
    expect(path.basename(await readlink(reactivationLayout.currentLink))).toBe(
      generationB,
    );
    await writeFile(reactivationOutput, reactivationBytes);
    await runRelease(reactivate);
    expect(await readFile(reactivationLayout.rehearsalReceiptPath)).toEqual(
      retainedReceiptBeforeRollback,
    );
    const reactivationAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(reactivationLayout.attemptReportPath, 'utf8')),
    );
    expect(reactivationAttempt.candidateReused).toBeTrue();
    expect(reactivationAttempt.candidateSealReused).toBeTrue();
    const reactivationCandidateDurationMs = reactivationAttempt.stages.find(
      (stage) => stage.id === 'candidate',
    )?.durationMs;
    const reactivationActivationDurationMs = reactivationAttempt.stages.find(
      (stage) => stage.id === 'activate',
    )?.durationMs;
    if (
      reactivationCandidateDurationMs === undefined ||
      reactivationActivationDurationMs === undefined ||
      !reactivationAttempt.finishedAt
    ) {
      throw new Error('Reactivation timing evidence is incomplete');
    }
    const reactivationDurationMs =
      Date.parse(reactivationAttempt.finishedAt) -
      Date.parse(reactivationAttempt.startedAt);
    expect(reactivationCandidateDurationMs).toBeLessThan(1_000);
    expect(reactivationDurationMs).toBeLessThan(60_000);
    console.log(
      JSON.stringify({
        retainedCandidateReactivationBenchmark: {
          fixtureBytes: 64 * 1024 * 1024,
          candidateDurationMs: reactivationCandidateDurationMs,
          activationDurationMs: reactivationActivationDurationMs,
          totalDurationMs: reactivationDurationMs,
          sloMs: 60_000,
          status: 'passed',
        },
      }),
    );
    const reactivated = (await readReleaseMetadata(reactivationLayout)).processActivation;
    if (!reactivated) throw new Error('Reactivation evidence is missing');
    const reactivationAvailability = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(reactivationLayout.attemptReportPath, 'utf8')),
    ).availability;
    expect(reactivated.selectedProcesses).toEqual(['backend']);
    expect(reactivated.bindings.backend?.sha).toBe(generationC);
    expect(reactivated.actions.frontend).toBe('skip');
    expect(reactivated.bindings.frontend).toEqual(originalFrontendBinding);
    expect(reactivated.after.frontend).toEqual(originalFrontend);
    expect(rolledBack.interruptionMs).toBe(0);
    expect(reactivated.interruptionMs).toBe(0);
    const initialActivationSet = setup.initialEvidence.activationSet;
    const generationBEvidence = selectiveEvidence[0];
    const generationCEvidence = selectiveEvidence[1];
    if (
      !initialActivationSet ||
      !generationBEvidence?.activationSet ||
      !generationCEvidence?.activationSet ||
      !rolledBack.activationSet ||
      !reactivated.activationSet
    ) {
      throw new Error('Conformance activation-set evidence is incomplete');
    }
    const initialAvailability = setup.initialAvailability;
    const generationBAvailability = selectiveAvailability[0];
    const generationCAvailability = selectiveAvailability[1];
    if (
      initialAvailability.status !== 'measured' ||
      generationBAvailability?.status !== 'measured' ||
      generationCAvailability?.status !== 'measured' ||
      rollbackAvailability.status !== 'measured' ||
      reactivationAvailability.status !== 'measured'
    ) {
      throw new Error(
        `Conformance availability evidence is incomplete: ${[
          initialAvailability.status,
          generationBAvailability?.status ?? 'missing',
          generationCAvailability?.status ?? 'missing',
          rollbackAvailability.status,
          reactivationAvailability.status,
        ].join(',')}`,
      );
    }
    const inventoryDurationMs =
      maintenance.report.operations.find((operation) => operation.id === 'inventory')
        ?.durationMs ?? 0;
    const lifecycleEvidence = createMixedGenerationLifecycleEvidence({
      startedAt: conformanceStartedAt,
      finishedAt: new Date().toISOString(),
      steps: [
        {
          kind: 'full',
          status: 'passed',
          activationSet: initialActivationSet,
          availability: initialAvailability,
        },
        {
          kind: 'selective-b',
          status: 'passed',
          activationSet: generationBEvidence.activationSet,
          availability: generationBAvailability,
        },
        {
          kind: 'selective-c',
          status: 'passed',
          activationSet: generationCEvidence.activationSet,
          availability: generationCAvailability,
        },
        {
          kind: 'maintenance',
          status: 'passed',
          evidenceReference: maintenance.report.evidenceReference,
          inventoryDurationMs,
        },
        {
          kind: 'rollback',
          status: 'passed',
          activationSet: rolledBack.activationSet,
          availability: rollbackAvailability,
        },
        {
          kind: 'reactivation',
          status: 'passed',
          activationSet: reactivated.activationSet,
          availability: reactivationAvailability,
        },
      ],
    });
    expect(lifecycleEvidence.steps).toHaveLength(6);
    expect(lifecycleEvidence.digest).toHaveLength(64);
    console.log(
      JSON.stringify({
        mixedGenerationLifecycleEvidence: lifecycleEvidence,
      }),
    );
  }, 180_000);
});

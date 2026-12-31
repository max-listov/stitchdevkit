import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ActiveRuntimeManifestSetSchema } from '../src/contract/active-runtime-manifest.ts';
import type { ReleaseProbe, ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import type { ReleaseObservationDeclaration } from '../src/contract/observation.ts';
import {
  type ProductionRuntimeManifestDeclaration,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { ReleaseInvocationPointerSchema } from '../src/engine/attempt.ts';
import { resolveBuildCacheKey } from '../src/engine/build-cache.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import {
  verifyCurrentRelease,
  verifyCurrentReleaseEvidence,
} from '../src/engine/current-verification.ts';
import { runPendingReleaseGc, scheduleReleaseGc } from '../src/engine/gc.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { releaseServingInventoryPath } from '../src/engine/release-inventory-evidence.ts';
import { activateRelease } from '../src/engine/stages/activate.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { seedInitialRelease } from '../src/engine/stages/seed.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import type {
  ProcessActivationIntent,
  ProcessActivationResult,
} from '../src/process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessSnapshot,
} from '../src/process/process-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';
import { readReleaseGcStatus } from './fixtures/release-gc-status.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function createPromotionOptions(options: ReleaseOptions): Promise<ReleaseOptions> {
  const rehearsal = ReleaseOptionsSchema.parse({
    ...options,
    command: 'rehearse',
  });
  await runRelease(rehearsal);
  const receipt: unknown = JSON.parse(
    await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
  );
  if (typeof receipt !== 'object' || receipt === null) {
    throw new Error('Fixture rehearsal receipt is invalid');
  }
  const candidateDigest = Reflect.get(receipt, 'candidateDigest');
  return ReleaseOptionsSchema.parse({
    ...options,
    command: 'deploy',
    candidateDigest,
  });
}

describe('immutable release preparation', () => {
  test('direct rollback validation names missing and already-active targets', async () => {
    const fixture = await createReleaseFixture();
    const missing = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rollback',
      sha: 'c'.repeat(40),
      plan: undefined,
      expectedCurrent: fixture.sha,
    });
    await expect(runRelease(missing)).rejects.toThrow(
      'Rollback target is not a prepared retained release',
    );

    await runRelease(fixture.options);
    const active = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rollback',
      plan: undefined,
      expectedCurrent: fixture.sha,
    });
    await expect(runRelease(active)).rejects.toThrow('Rollback target is already active');
  });

  test('cleanup removes the runner of a release that is gone and keeps the one it can roll back to', async () => {
    const fixture = await createReleaseFixture();
    await runRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    const runners = path.join(layout.stateRoot, 'runtime/runners');
    const goneSha = 'd'.repeat(40);
    for (const sha of [fixture.sha, goneSha]) {
      await mkdir(path.join(runners, sha), { recursive: true });
      await writeFile(path.join(runners, sha, 'checksums.sha256'), 'fixture\n');
    }

    const report = await cleanupReleases(fixture.options);

    expect(report.removedRunnerDirectories).toBe(1);
    expect((await readdir(runners)).sort()).toEqual([fixture.sha]);
  });

  test('refuses by name a rollback to a release sealed under another identity', async () => {
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: {
        ...fixture.options.project,
        deployment: { deploymentId: 'primary', environment: 'production' },
      },
    });
    await runRelease(options);
    const retainedSha = 'c'.repeat(40);
    /*
     * A rollback runs the target release's own persisted runner, so the project
     * it declares is the old one — the refusal must not be judged against it.
     */
    const rollback = ReleaseOptionsSchema.parse({
      ...options,
      project: { ...options.project, id: 'legacy-product' },
      command: 'rollback',
      sha: retainedSha,
      plan: undefined,
      expectedCurrent: fixture.sha,
    });
    const seal = async (releaseRoot: string, projectId: string) => {
      await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
      await writeFile(
        path.join(releaseRoot, '.release/runtime-manifest.json'),
        JSON.stringify({
          identity: {
            schemaVersion: 1,
            projectId,
            deploymentId: 'primary',
            environment: 'production',
          },
        }),
      );
    };
    await seal(createReleaseLayout(options).releaseRoot, options.project.id);
    /* A retained release root as an identity cutover leaves one behind. */
    const retained = createReleaseLayout(rollback);
    await mkdir(retained.releaseRoot, { recursive: true });
    await writeReleaseMetadata(retained, {
      ...(await readReleaseMetadata(createReleaseLayout(options))),
      sha: retainedSha,
    });
    const sealedAs = async (projectId: string) => {
      await seal(retained.releaseRoot, projectId);
      return runRelease(rollback).then(
        () => 'activated',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    };

    expect(await sealedAs('legacy-product')).toStartWith(
      `rollback-target-identity-differs: ${retainedSha} was released as legacy-product/primary/production`,
    );
    /* Negative control: the same root sealed under this deployment's identity is not refused for it. */
    expect(await sealedAs(options.project.id)).not.toContain(
      'rollback-target-identity-differs',
    );
  });

  test('rejects contradictory release option authority before execution', () => {
    const sha = 'a'.repeat(40);
    const base = ReleaseOptionsSchema.parse({
      command: 'bootstrap',
      sha,
      project: portableProject,
      processMode: 'filesystem',
      runnerSha256: '0'.repeat(64),
      transportRunId: 'schema-run',
      plan: {
        ...fixtureReleasePlan,
        outputs: ['services/api/dist', 'services/web/.next'],
        processes: ['example-api', 'example-web'],
        processOutputs: {
          'example-api': ['services/api/dist'],
          'example-web': ['services/web/.next'],
        },
      },
    });

    expect(
      ReleaseOptionsSchema.safeParse({ ...base, snapshotBase: sha }).success,
    ).toBeFalse();
    expect(
      ReleaseOptionsSchema.safeParse({
        ...base,
        command: 'rollback',
        expectedCurrent: undefined,
        sourceBundle: '/tmp/source.bundle',
        rollbackProcesses: ['unknown', 'unknown'],
      }).success,
    ).toBeFalse();
    expect(
      ReleaseOptionsSchema.safeParse({
        ...base,
        command: 'deploy',
        rollbackProcesses: ['unknown'],
      }).success,
    ).toBeFalse();
    expect(
      ReleaseOptionsSchema.safeParse({ ...base, command: 'auto', plan: undefined })
        .success,
    ).toBeFalse();
    expect(
      ReleaseOptionsSchema.safeParse({
        ...base,
        plan: {
          ...base.plan,
          targetBindingStrategy:
            base.project.processActivation.targetBindingStrategy === 'zero-downtime'
              ? 'disruptive'
              : 'zero-downtime',
          processOutputs: {},
        },
      }).success,
    ).toBeFalse();
  });

  test('prewarms sources without gates and the auto lifecycle resumes them once', async () => {
    const fixture = await createReleaseFixture();
    const prewarm = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'prewarm',
    });
    await runRelease(prewarm);
    const layout = createReleaseLayout(prewarm);
    expect(
      await pathExists(path.join(layout.releaseRoot, '.devkit-prewarm.json')),
    ).toBeTrue();
    expect(await pathExists(layout.metadataPath)).toBeFalse();
    const prewarmAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(prewarmAttempt.command).toBe('prewarm');
    expect(prewarmAttempt.status).toBe('rehearsed');
    expect(prewarmAttempt.stages.map((stage) => stage.id)).toEqual(['sync', 'prepare']);

    const deploy = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
    });
    await runRelease(deploy);
    expect(
      await pathExists(path.join(layout.releaseRoot, '.devkit-prewarm.json')),
    ).toBeFalse();
    expect(await pathExists(layout.metadataPath)).toBeTrue();
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
  });

  test('a failed prewarm invocation retains evidence and the same SHA retries cleanly', async () => {
    const fixture = await createReleaseFixture();
    const prewarm = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'prewarm',
    });
    await runRelease(prewarm);
    const layout = createReleaseLayout(prewarm);
    const failingProject = boundReleaseProject({
      ...fixture.project,
      componentCommands: {
        gates: {
          'fixture-gate': {
            executable: 'bun',
            args: ['-e', "throw new Error('gate refused candidate')"],
            phase: 'validate',
            dependsOn: [],
          },
        },
        builds: fixture.project.componentCommands?.builds ?? {},
      },
    });
    const failing = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project: failingProject,
    });

    await expect(runRelease(failing)).rejects.toThrow('Release gate wave 1 failed');
    expect(await pathExists(layout.releaseRoot)).toBeTrue();

    const retry = ReleaseOptionsSchema.parse({ ...fixture.options, command: 'auto' });
    await runRelease(retry);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    expect(await pathExists(layout.metadataPath)).toBeTrue();
  });

  test('auto seals, activates and verifies one exact candidate without operator handoff', async () => {
    const fixture = await createReleaseFixture();
    const invocationId = '10000000-0000-4000-8000-000000000001';
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      invocationId,
    });
    expect(await readReleaseGcStatus(options)).toEqual({
      schema: 'release-gc-status/v1',
      counts: {
        pending: 0,
        running: 0,
        completed: 0,
        deferred: 0,
        failed: 0,
        abandoned: 0,
      },
      latest: [],
    });
    await runPendingReleaseGc(options);
    await runRelease(options);
    const layout = createReleaseLayout(options);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    expect(await pathExists(layout.rehearsalReceiptPath)).toBe(true);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.command).toBe('auto');
    expect(attempt.status).toBe('verified');
    expect(attempt.candidateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(attempt.logArtifacts).toHaveLength(9);
    expect(
      attempt.logArtifacts.map((evidence) =>
        evidence.status === 'available' ? evidence.reference.stage : evidence.stage,
      ),
    ).toEqual([
      'sync',
      'prepare',
      'preflight',
      'candidate',
      'migrate',
      'seed',
      'activate',
      'verify',
      'cleanup',
    ]);
    const receipt = ReleaseLifecycleReceiptSchema.parse(
      JSON.parse(await readFile(layout.lifecycleReceiptPath, 'utf8')),
    );
    expect(receipt.stages.map((stage) => stage.id)).toEqual([
      'sync',
      'prepare',
      'preflight',
      'candidate',
      'migrate',
      'seed',
      'activate',
      'verify',
      'cleanup',
    ]);
    expect(attempt.plannedStages).toEqual(receipt.stages.map((stage) => stage.id));
    expect(receipt.plannedStages).toEqual(receipt.stages.map((stage) => stage.id));
    expect(receipt.schemaVersion).toBe(3);
    expect(receipt.logArtifacts).toEqual(attempt.logArtifacts);
    expect(receipt.gateEvidence.mode).toBe('executed');
    expect(receipt.processActivation).toMatchObject({
      selectedProcesses: [],
      actions: {},
    });
    expect(receipt.cleanup.mode).toBe('deferred');
    expect(receipt.cleanup.inspectedReleases).toBe(0);
    expect(receipt.cleanup.operations.map((operation) => operation.id)).toEqual([
      'inventory',
      'release-removal',
      'interrupted-candidates',
      'temporary-link',
      'prepare-cache',
      'runtime-state',
    ]);
    expect(receipt.freshVerification.sha).toBe(fixture.sha);
    expect(receipt.attemptId).toBe(attempt.attemptId);
    const invocationPointer = ReleaseInvocationPointerSchema.parse(
      JSON.parse(
        await readFile(path.join(layout.invocationsRoot, `${invocationId}.json`), 'utf8'),
      ),
    );
    expect(invocationPointer).toMatchObject({
      invocationId,
      attemptId: attempt.attemptId,
      sha: fixture.sha,
      attemptFile: `${fixture.sha}-${attempt.attemptId}.json`,
      logFile: `${fixture.sha}-${attempt.attemptId}.log.jsonl`,
      startedAt: attempt.startedAt,
    });
    expect((await readdir(layout.attemptsRoot)).toSorted()).toEqual([
      `${fixture.sha}-${attempt.attemptId}.json`,
      `${fixture.sha}-${attempt.attemptId}.log.jsonl`,
    ]);
    expect(await readReleaseGcStatus(options)).toMatchObject({
      counts: { pending: 1, running: 0, completed: 0, failed: 0 },
      latest: [
        {
          sha: fixture.sha,
          status: 'pending',
          planId: null,
          outcome: null,
          inspectedBytes: 0,
          plannedReclaimBytes: 0,
          removedBytes: 0,
          deficitBytes: 0,
        },
      ],
    });
    await runPendingReleaseGc(options);
    expect(await pathExists(layout.gcReceiptPath)).toBeTrue();
    expect(await readReleaseGcStatus(options)).toMatchObject({
      counts: { pending: 0, running: 0, completed: 1, failed: 0 },
      latest: [
        {
          sha: fixture.sha,
          status: 'completed',
          planId: expect.stringMatching(/^rgp1_[0-9a-f]{64}$/),
          outcome: 'completed',
          inspectedBytes: expect.any(Number),
          plannedReclaimBytes: 0,
          removedBytes: 0,
          deficitBytes: 0,
        },
      ],
    });
    await runPendingReleaseGc(options);
    await verifyCurrentRelease(fixture.project, 'filesystem', fixture.options.plan);
    expect((await readdir(layout.attemptsRoot)).length).toBe(3);
    expect(await readdir(layout.invocationsRoot)).toEqual([`${invocationId}.json`]);
  });

  test('rejects duplicate lifecycle stage identities', async () => {
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, command: 'auto' });
    await runRelease(options);
    const issued = JSON.parse(
      await readFile(createReleaseLayout(options).lifecycleReceiptPath, 'utf8'),
    );
    expect(ReleaseLifecycleReceiptSchema.safeParse(issued).success).toBeTrue();
    const first = issued.stages[0];
    expect(() =>
      ReleaseLifecycleReceiptSchema.parse({
        ...issued,
        plannedStages: null,
        stages: [first, { ...first }],
      }),
    ).toThrow('duplicate lifecycle stage id');
  });

  test('keeps release outcome independent from invocation index storage', async () => {
    const fixture = await createReleaseFixture();
    const invocationId = '10000000-0000-4000-8000-000000000003';
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      invocationId,
    });
    const layout = createReleaseLayout(options);
    await mkdir(path.join(layout.invocationsRoot, `${invocationId}.json`), {
      recursive: true,
    });

    await runRelease(options);

    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);

    /*
     * Unaffected is not the same as unrecorded. The watcher will find no
     * pointer and report `observation-failed`; without this evidence the
     * operator would be debugging a release that succeeded.
     */
    expect(attempt.invocationIndexFailure?.detail).toBeTruthy();
    const receipt = ReleaseLifecycleReceiptSchema.parse(
      JSON.parse(await readFile(layout.lifecycleReceiptPath, 'utf8')),
    );
    expect(receipt.invocationIndexFailure?.detail).toBe(
      attempt.invocationIndexFailure?.detail,
    );
  });

  test('keeps terminal attempt ownership in auto when fresh verification fails', async () => {
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
    });
    await expect(
      runRelease(options, {
        verifyFresh: async () => {
          throw new Error('fresh verifier fixture failure');
        },
      }),
    ).rejects.toThrow('fresh verifier fixture failure');
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.command).toBe('auto');
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('verify');
    expect(await pathExists(layout.lifecycleReceiptPath)).toBe(false);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
  });

  test('requires bootstrap for an empty production', async () => {
    const fixture = await createReleaseFixture();
    const deployOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'deploy',
    });
    await expect(runRelease(deployOptions)).rejects.toThrow(
      'use bootstrap for first rollout',
    );
    expect(await getActiveReleaseSha(createReleaseLayout(deployOptions))).toBeNull();
  });

  test('rehearses prepare, migration safety and pre-activation probes without mutation', async () => {
    const fixture = await createReleaseFixture();
    let preflightRuns = 0;
    const project = boundReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'external-dependency',
          phase: 'pre-activation',
          async verify() {
            preflightRuns += 1;
          },
        },
        {
          id: 'optional-observer',
          phase: 'pre-activation',
          availability: {
            environmentNames: ['OPTIONAL_OBSERVER_TOKEN'],
            requirement: 'optional',
            remediation: 'Configure OPTIONAL_OBSERVER_TOKEN',
          },
          async verify() {
            throw new Error('disabled optional probe must not run');
          },
        },
      ],
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      project,
      plan: {
        ...fixtureReleasePlan,
        probes: project.probes.map((probe) => probe.id).sort(),
      },
    });
    await runRelease(options);
    const layout = createReleaseLayout(options);
    expect(preflightRuns).toBe(1);
    expect(await getActiveReleaseSha(layout)).toBeNull();
    expect(await pathExists(layout.bootstrapSeedMarkerPath)).toBeFalse();
    expect((await readReleaseMetadata(layout)).preflightProbes).toEqual({
      'external-dependency': 'passed',
      'optional-observer': 'optional-disabled',
    });
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('rehearsed');
  });

  test('fails rehearsal when a required probe capability is absent', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'required-observer',
          phase: 'post-activation',
          availability: {
            environmentNames: ['REQUIRED_OBSERVER_TOKEN'],
            requirement: 'required',
            remediation: 'Configure REQUIRED_OBSERVER_TOKEN',
          },
          async verify() {},
        },
      ],
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      project,
      plan: {
        ...fixtureReleasePlan,
        probes: project.probes.map((probe) => probe.id).sort(),
      },
    });
    await expect(runRelease(options)).rejects.toThrow(
      'Required host capability failed: required-observer-environment',
    );
    expect(await getActiveReleaseSha(createReleaseLayout(options))).toBeNull();
  });

  test('verifies current without source, database or process mutation', async () => {
    const fixture = await createReleaseFixture();
    let activations = 0;
    let healthChecks = 0;
    let probeChecks = 0;
    let processSnapshots: Record<string, ReleaseProcessSnapshot> = {};
    const project = boundReleaseProject({
      ...fixture.project,
      database: undefined,
      processSupervisor: {
        id: 'observable-supervisor',
        capabilities: { targetBindingHandoff: true },
        async inspect() {
          return processSnapshots;
        },
        async plan() {
          return {
            'fixture-api': { action: 'reconcile', reason: 'target-binding-change' },
          };
        },
        async activate(_context, input) {
          activations += 1;
          const binding = input.bindings['fixture-api'];
          if (!binding) throw new Error('Fixture process binding is missing');
          const snapshot = {
            pid: 200,
            restartCount: 0,
            startedAt: 1,
            status: 'online',
            cwd: binding.releaseRoot,
            executable: path.join(binding.releaseRoot, 'build-output'),
            releaseSha: binding.sha,
            releaseRoot: binding.releaseRoot,
            definitionCanonical: true,
          };
          processSnapshots = { 'fixture-api': snapshot };
          if (!input.sameRelease) await input.switchCurrent();
          return {
            actions: { 'fixture-api': 'reconcile' },
            after: processSnapshots,
            observation: 'complete',
          };
        },
        async assertHealthy() {
          healthChecks += 1;
        },
      },
      probes: [
        {
          id: 'runtime-contract',
          phase: 'post-activation',
          async verify() {
            probeChecks += 1;
          },
        },
      ],
    });
    const bootstrap = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      processMode: 'supervisor',
    });
    await runRelease(bootstrap);
    activations = 0;
    healthChecks = 0;
    probeChecks = 0;

    await verifyCurrentRelease(project);

    expect(activations).toBe(0);
    expect(healthChecks).toBe(1);
    expect(probeChecks).toBe(1);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(bootstrap).attemptReportPath, 'utf8'),
      ),
    );
    expect(attempt.command).toBe('verify');
    expect(attempt.sha).toBe(fixture.sha);
    expect(attempt.database).toEqual({
      mode: 'executed',
      strategy: 'legacy',
      ordering: 'build-before-migrate',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      restorePoint: null,
      safety: null,
      maintenance: null,
      transition: null,
      seedExecuted: false,
      mutationPossible: false,
    });
  });

  test('audits only its own span while the release path still judges from activation', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      database: undefined,
    });
    const bootstrap = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      processMode: 'supervisor',
    });
    await runRelease(bootstrap);
    const layout = createReleaseLayout(bootstrap);
    const errorLog = path.join(layout.stateRoot, 'logs/error.log');

    /*
     * A line the running service produced after this release was verified —
     * the shape of an error a public service accumulates between deploys.
     */
    await writeFile(errorLog, 'ReferenceError: from long after activation\n');

    await verifyCurrentRelease(project);
    const report = JSON.parse(
      await readFile(path.join(layout.stateRoot, project.verificationReportFile), 'utf8'),
    );
    expect(report.logWindow).toBe('verification');

    /*
     * The same bytes are still a release failure when the window belongs to the
     * release: the deploy path measures from activation, so this line lands
     * inside it.
     */
    await expect(
      verifyCurrentReleaseEvidence(project, fixture.sha, 'supervisor'),
    ).rejects.toThrow('New runtime error in fixture-api');
  });

  test('fails a standalone audit for an error logged while it runs', async () => {
    const fixture = await createReleaseFixture();
    const baseProject = boundReleaseProject({
      ...fixture.project,
      database: undefined,
    });
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        project: baseProject,
        processMode: 'supervisor',
      }),
    );
    const layout = createReleaseLayout(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        project: baseProject,
        processMode: 'supervisor',
      }),
    );
    const project = boundReleaseProject({
      ...baseProject,
      probes: [
        {
          id: 'writes-an-error',
          phase: 'post-activation',
          async verify() {
            await writeFile(
              path.join(layout.stateRoot, 'logs/error.log'),
              'ReferenceError: raised by the probe\n',
            );
          },
        },
      ],
    });

    await expect(verifyCurrentRelease(project)).rejects.toThrow(
      'New runtime error in fixture-api',
    );
  });

  test('refuses mixed evidence when current changes during verification', async () => {
    const fixture = await createReleaseFixture();
    const bootstrap = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: boundReleaseProject({
        ...fixture.project,
        database: undefined,
      }),
      processMode: 'supervisor',
    });
    await runRelease(bootstrap);
    const layout = createReleaseLayout(bootstrap);
    const otherSha = '9'.repeat(40);
    await mkdir(path.join(layout.releasesRoot, otherSha), { recursive: true });
    const project = boundReleaseProject({
      ...bootstrap.project,
      probes: [
        {
          id: 'current-race',
          phase: 'post-activation',
          async verify() {
            await rm(layout.currentLink);
            await symlink(
              path.relative(layout.runtimeRoot, path.join(layout.releasesRoot, otherSha)),
              layout.currentLink,
            );
          },
        },
      ],
    });

    await expect(verifyCurrentRelease(project)).rejects.toThrow(
      `Current release changed during verification: ${fixture.sha} → ${otherSha}`,
    );
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.currentSha).toBe(otherSha);
  });

  test('rolls code back automatically when post-activation verification fails before database changes', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const observation = {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
    } satisfies ReleaseObservationDeclaration;
    const runtimeManifest = {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'systemd',
          id: 'fixture-api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['runtime-ready'],
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        },
      ],
      routes: [],
    } satisfies ProductionRuntimeManifestDeclaration;
    const readinessProbe = {
      id: 'runtime-ready',
      phase: 'post-activation',
      async verify() {},
    } satisfies ReleaseProbe;
    const bootstrapOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      processMode: 'supervisor',
      project: boundReleaseProject({
        ...fixture.project,
        database: undefined,
        observation,
        runtimeManifest,
        probes: [readinessProbe],
      }),
    });
    await runRelease(bootstrapOptions);
    await writeFile(path.join(fixture.publisherRoot, 'failing.txt'), 'failing\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'failing.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'failing verification'],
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
    const failingSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const project = boundReleaseProject({
      ...fixture.project,
      database: undefined,
      observation,
      runtimeManifest,
      probes: [
        readinessProbe,
        {
          id: 'runtime-contract',
          phase: 'post-activation',
          async verify(context) {
            if (context.sha === failingSha) throw new Error('runtime contract failed');
          },
        },
      ],
    });
    const failingCandidate = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: failingSha,
      project,
      processMode: 'supervisor',
      plan: { ...fixtureReleasePlan, probes: ['runtime-contract', 'runtime-ready'] },
    });
    const failingOptions = await createPromotionOptions(failingCandidate);
    const retainedManifestPath = path.join(
      createReleaseLayout(bootstrapOptions).releaseRoot,
      '.release/runtime-manifest.json',
    );
    const retainedManifest = Object.assign(
      ProductionRuntimeManifestSchema.parse(
        JSON.parse(await readFile(retainedManifestPath, 'utf8')),
      ),
      {
        [['small', 'Service'].join('')]: {
          schema: `${['small', 'service'].join('-')}-declaration/v1`,
        },
      },
    );
    await writeFile(
      retainedManifestPath,
      `${JSON.stringify(retainedManifest, null, 2)}\n`,
    );
    const registryPath = path.join(
      fixture.runtimeRoot,
      'state/runtime/manifests/active.json',
    );
    const registry = ActiveRuntimeManifestSetSchema.parse(
      JSON.parse(await readFile(registryPath, 'utf8')),
    );
    const retainedEntry = registry.manifests.find(
      (entry) => entry.releaseSha === fixture.sha,
    );
    if (!retainedEntry) throw new Error('Retained registry entry is missing');
    retainedEntry.manifestSha256 = createHash('sha256')
      .update(canonicalJson(retainedManifest))
      .digest('hex');
    await writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
    await expect(runRelease(failingOptions)).rejects.toThrow('runtime contract failed');
    const layout = createReleaseLayout(failingOptions);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.recovery).toBe('rolled-back');
  });

  test('materializes the requested SHA after the branch advances', async () => {
    const fixture = await createReleaseFixture();
    await writeFile(path.join(fixture.publisherRoot, 'later.txt'), 'later\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'later.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'later release'],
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

    await syncSource(fixture.options);
    await prepareRelease(fixture.options);

    expect((await readReleaseMetadata(createReleaseLayout(fixture.options))).sha).toBe(
      fixture.sha,
    );
    expect(await git(fixture.repositoryRoot, 'rev-parse', 'refs/heads/main')).not.toBe(
      fixture.sha,
    );
  });

  test('imports an exact verified offline bundle without fetching origin', async () => {
    const fixture = await createReleaseFixture();
    await writeFile(path.join(fixture.publisherRoot, 'offline.txt'), 'offline\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'offline.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'offline release'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const offlineSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const bundlePath = path.join(fixture.root, 'source.bundle');
    await runStageCommand({
      command: 'git',
      args: ['bundle', 'create', bundlePath, 'main'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });

    const offlineOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: offlineSha,
      sourceBundle: bundlePath,
    });
    await syncSource(offlineOptions);

    expect(await git(fixture.repositoryRoot, 'rev-parse', 'refs/heads/main')).toBe(
      offlineSha,
    );
    expect(await git(path.join(fixture.root, 'upstream.git'), 'rev-parse', 'main')).toBe(
      fixture.sha,
    );
  });

  test('terminalizes a failed request before deferred cleanup inventories its release trees', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const staleCandidate = path.join(layout.releasesRoot, '3'.repeat(40));
    await mkdir(layout.releasesRoot, { recursive: true });
    await runStageCommand({
      command: 'git',
      args: ['worktree', 'add', '--detach', staleCandidate, fixture.sha],
      cwd: fixture.repositoryRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const failingOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha: 'f'.repeat(40),
    });

    const startedAt = performance.now();
    await expect(runRelease(failingOptions)).rejects.toThrow(
      'Requested release commit is unavailable',
    );
    const terminalDurationMs = performance.now() - startedAt;
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.cleanup).toMatchObject({
      mode: 'deferred',
      inspectedReleases: 0,
      removedReleases: 0,
    });
    expect(
      attempt.cleanup?.operations.every((operation) => operation.durationMs === 0),
    ).toBe(true);
    expect(terminalDurationMs).toBeLessThan(5_000);
    expect(await pathExists(staleCandidate)).toBeTrue();

    await runPendingReleaseGc(failingOptions);
    expect(await pathExists(staleCandidate)).toBeFalse();
  });

  test('removes an eligible interrupted registered worktree through the capacity plan', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const staleSha = '3'.repeat(40);
    const staleCandidate = path.join(layout.releasesRoot, staleSha);
    await mkdir(layout.releasesRoot, { recursive: true });
    await runStageCommand({
      command: 'git',
      args: ['worktree', 'add', '--detach', staleCandidate, fixture.sha],
      cwd: fixture.repositoryRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });

    await scheduleReleaseGc(fixture.options);
    await runPendingReleaseGc(fixture.options);
    const status = await readReleaseGcStatus(fixture.options);

    expect(status.counts.completed).toBe(1);
    expect(status.latest[0]?.outcome).toBe('completed');
    expect(status.latest[0]?.removedBytes).toBeGreaterThan(0);
    expect(await pathExists(staleCandidate)).toBeFalse();
  });

  /**
   * A pin protects a rollback that can still happen, and nothing else.
   *
   * An activation intent is written before activation and cleared when it
   * succeeds, so every release that failed at activate, verify or cleanup kept
   * its intent — and every generation it named — pinned forever. Measured on a
   * live node: a project declaring three retained releases held eight
   * generations of about 1.6 GB each, on a disk at 97%, while cleanup reported
   * release-removal in 0.0s and collected nothing. The more a project failed,
   * the more it held, permanently.
   */
  test('a generation whose activation never succeeded stops pinning once a later release serves', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    await runRelease(fixture.options);
    const advance = async (name: string): Promise<ReleaseOptions> => {
      await writeFile(path.join(fixture.publisherRoot, `${name}.txt`), `${name}\n`);
      for (const args of [
        ['add', `${name}.txt`],
        ['commit', '-m', name],
        ['push', 'origin', 'main'],
      ]) {
        await runStageCommand({
          command: 'git',
          args,
          cwd: fixture.publisherRoot,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        });
      }
      const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'auto',
        sha,
      });
      await runRelease(options);
      return options;
    };
    const second = await advance('second');
    const third = await advance('third');
    const layout = createReleaseLayout(third);
    /* What the node had: older generations left holding an unresolved intent. */
    for (const stale of [fixture.options, second]) {
      const staleLayout = createReleaseLayout(stale);
      const metadata = await readReleaseMetadata(staleLayout);
      await writeReleaseMetadata(staleLayout, {
        ...metadata,
        processActivationIntent: {
          schemaVersion: 1,
          planDigest: '0'.repeat(64),
          targetBindingStrategy: 'disruptive',
          selectedProcesses: [],
          actions: {},
          decisions: {},
          intendedBindings: {},
          previousBindings: {},
          before: {},
          createdAt: '2026-08-24T00:00:00.000Z',
        },
      });
    }

    /* The maintenance pass is the one asked to converge on the declared two. */
    const cleanup = await cleanupReleases(
      ReleaseOptionsSchema.parse({
        ...third,
        project: { ...third.project, retainedReleases: 2 },
      }),
    );

    expect(await getActiveReleaseSha(layout)).toBe(third.sha);
    /* Two declared, two held: the ceiling is a ceiling again. */
    expect(cleanup.retention).toMatchObject({
      declaredGenerations: 2,
      keptGenerations: 2,
      status: 'honoured',
      extraGenerations: [],
    });
    expect(await pathExists(path.join(layout.releasesRoot, fixture.sha))).toBeFalse();
    expect(await pathExists(createReleaseLayout(second).releaseRoot)).toBeTrue();
    expect(await pathExists(layout.releaseRoot)).toBeTrue();
  });

  /**
   * The other half: while the serving release's own activation is unresolved,
   * the pins stay — there is a rollback that can still happen. What changes is
   * that holding more than the declared number is now stated rather than left
   * to be discovered on the disk.
   */
  test('an unsettled serving release keeps its pins and the excess is named', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    await runRelease(fixture.options);
    await writeFile(path.join(fixture.publisherRoot, 'next.txt'), 'next\n');
    for (const args of [
      ['add', 'next.txt'],
      ['commit', '-m', 'next'],
      ['push', 'origin', 'main'],
    ]) {
      await runStageCommand({
        command: 'git',
        args,
        cwd: fixture.publisherRoot,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
    }
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const active = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      sha,
    });
    await runRelease(active);
    const intent: ProcessActivationIntent = {
      schemaVersion: 1,
      planDigest: '0'.repeat(64),
      targetBindingStrategy: 'disruptive',
      selectedProcesses: [],
      actions: {},
      decisions: {},
      intendedBindings: {},
      previousBindings: {},
      before: {},
      createdAt: '2026-08-24T00:00:00.000Z',
    };
    for (const options of [fixture.options, active]) {
      const staleLayout = createReleaseLayout(options);
      const metadata = await readReleaseMetadata(staleLayout);
      await writeReleaseMetadata(staleLayout, {
        ...metadata,
        processActivationIntent: { ...intent },
      });
    }

    const cleanup = await cleanupReleases(
      ReleaseOptionsSchema.parse({
        ...active,
        project: { ...active.project, retainedReleases: 1 },
      }),
    );

    expect(cleanup.retention?.status).toBe('exceeded');
    expect(cleanup.retention?.declaredGenerations).toBe(1);
    expect(cleanup.retention?.keptGenerations).toBe(2);
    /* Every generation above the line says which pin holds it and why. */
    expect(cleanup.retention?.extraGenerations).toHaveLength(1);
    expect(cleanup.retention?.extraGenerations[0]?.pins).toContain('process-binding');
    expect(cleanup.retention?.extraGenerations[0]?.reason.length).toBeGreaterThan(0);
  });

  test('keeps a live active cache mutation non-terminal and records bounded churn evidence', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    await runRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    const cache = path.join(layout.releaseRoot, '.runtime-cache');
    await mkdir(cache);
    for (let base = 0; base < 2_000; base += 64) {
      const end = Math.min(base + 64, 2_000);
      await Promise.all(
        Array.from({ length: end - base }, (_, offset) =>
          writeFile(path.join(cache, `sealed-${base + offset}`), 'x'),
        ),
      );
    }
    let running = true;
    const mutation = (async () => {
      let sequence = 0;
      while (running) {
        const target = path.join(cache, `runtime-${sequence % 8}`);
        await writeFile(target, String(sequence));
        await rm(target);
        sequence += 1;
        // sleeps: yields to the event loop between churn writes of the cache the release is reading.
        await Bun.sleep(0);
      }
    })();
    const cleanup = await (async () => {
      try {
        return await cleanupReleases(fixture.options);
      } finally {
        running = false;
        await mutation;
      }
    })();

    expect(cleanup.capacityResult?.status).toBe('completed');
    expect(cleanup.releaseInventoryEvidence).toContainEqual(
      expect.objectContaining({
        artifactId: fixture.sha,
        status: 'live-tree-churn',
      }),
    );
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    expect(await pathExists(layout.releaseRoot)).toBeTrue();
  });

  /*
   * The protected rollback generation is not the active one, so it used to be
   * remeasured strictly. A framework cache moving inside it failed the whole
   * maintenance intent with `tree-changed-during-inventory` — and blocked
   * removal planning for every older generation that genuinely was eligible.
   * Deletion eligibility decides the mode now, not liveness.
   */
  test('keeps churn inside a protected rollback generation non-fatal and still removes eligible roots', async () => {
    /* Three generations survive the releases themselves; the maintenance run
     * below is the one asked to converge on active plus one rollback. */
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    await runRelease(fixture.options);

    const advance = async (name: string): Promise<ReleaseOptions> => {
      await writeFile(path.join(fixture.publisherRoot, `${name}.txt`), `${name}\n`);
      for (const args of [
        ['add', `${name}.txt`],
        ['commit', '-m', name],
        ['push', 'origin', 'main'],
      ]) {
        await runStageCommand({
          command: 'git',
          args,
          cwd: fixture.publisherRoot,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        });
      }
      const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'auto',
        sha,
      });
      await runRelease(options);
      return options;
    };
    const rollbackOptions = await advance('second');
    const activeOptions = await advance('third');
    const rollbackRoot = createReleaseLayout(rollbackOptions).releaseRoot;
    const layout = createReleaseLayout(activeOptions);
    const oldestRoot = path.join(layout.releasesRoot, fixture.sha);
    expect(await pathExists(oldestRoot)).toBeTrue();

    const cache = path.join(rollbackRoot, '.framework-cache');
    await mkdir(cache);
    for (let base = 0; base < 2_000; base += 64) {
      const end = Math.min(base + 64, 2_000);
      await Promise.all(
        Array.from({ length: end - base }, (_, offset) =>
          writeFile(path.join(cache, `sealed-${base + offset}`), 'x'),
        ),
      );
    }
    let running = true;
    const mutation = (async () => {
      let sequence = 0;
      while (running) {
        const target = path.join(cache, `runtime-${sequence % 8}`);
        await writeFile(target, String(sequence));
        await rm(target);
        sequence += 1;
        // sleeps: yields to the event loop between churn writes of the cache the release is reading.
        await Bun.sleep(0);
      }
    })();
    const maintenanceOptions = ReleaseOptionsSchema.parse({
      ...activeOptions,
      project: { ...activeOptions.project, retainedReleases: 2 },
    });
    const cleanup = await (async () => {
      try {
        return await cleanupReleases(maintenanceOptions);
      } finally {
        running = false;
        await mutation;
      }
    })();

    expect(cleanup.capacityResult?.status).toBe('completed');
    expect(cleanup.releaseInventoryEvidence).toContainEqual(
      expect.objectContaining({
        artifactId: rollbackOptions.sha,
        status: 'live-tree-churn',
      }),
    );
    /* The oldest generation was eligible, measured strictly and removed. */
    expect(cleanup.releaseInventoryEvidence).toContainEqual(
      expect.objectContaining({ artifactId: fixture.sha, status: 'measured' }),
    );
    expect(await pathExists(oldestRoot)).toBeFalse();
    expect(await pathExists(rollbackRoot)).toBeTrue();
    expect(await getActiveReleaseSha(layout)).toBe(activeOptions.sha);
    const remaining = (await readdir(layout.releasesRoot)).sort();
    expect(remaining).toEqual([activeOptions.sha, rollbackOptions.sha].sort());
  }, 180_000);

  test('persists a typed bounded inventory refusal and retries the same intent', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const staleSha = '5'.repeat(40);
    const staleCandidate = path.join(layout.releasesRoot, staleSha);
    await mkdir(layout.releasesRoot, { recursive: true });
    await runStageCommand({
      command: 'git',
      args: ['worktree', 'add', '--detach', staleCandidate, fixture.sha],
      cwd: fixture.repositoryRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const unsupported = path.join(staleCandidate, '.build-cache', 'unsupported');
    await mkdir(path.dirname(unsupported), { recursive: true });
    await runStageCommand({
      command: 'mkfifo',
      args: [unsupported],
      cwd: staleCandidate,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await scheduleReleaseGc(fixture.options);

    await expect(runPendingReleaseGc(fixture.options)).rejects.toThrow(
      'unsupported-inode',
    );
    expect(await readReleaseGcStatus(fixture.options)).toMatchObject({
      counts: { failed: 1 },
      latest: [{ status: 'failed', failureCode: 'unsupported-inode' }],
    });

    await rm(unsupported);
    await runPendingReleaseGc(fixture.options);
    expect(await readReleaseGcStatus(fixture.options)).toMatchObject({
      counts: { completed: 1, failed: 0 },
      latest: [{ status: 'completed', failureCode: null }],
    });
    expect(await pathExists(staleCandidate)).toBeFalse();
  });

  /**
   * One bad intent used to poison every other one on the deployment, forever.
   *
   * The loop rethrew from inside, and a failed intent is picked up again next
   * time — the selector is `status !== 'completed'` — so an intent whose
   * durable plan has gone stale, which can never stop being stale, aborted the
   * run on every subsequent attempt. Intent files are ordered by SHA rather
   * than by time, so which intents were reachable was luck. Measured on a
   * production node: three intents pending since the previous evening beside
   * one permanently failing with `stale-plan`, on the machine whose disk
   * pressure was what they had been requested for.
   */
  test('a permanently failing intent no longer blocks the ones after it', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    await runRelease(fixture.options);
    await scheduleReleaseGc(fixture.options);
    await runPendingReleaseGc(fixture.options);
    const completed = JSON.parse(
      await readFile(path.join(layout.gcIntentsRoot, `${fixture.sha}.json`), 'utf8'),
    );
    const plan = completed.report?.capacityPlan;
    if (!plan) throw new Error('the first GC run recorded no plan to go stale');

    /*
     * A durable plan that retains an artifact which does not exist and never
     * will. That is what a stale plan is, and it cannot stop being stale: the
     * plan is pinned to the intent and the inventory has moved past it.
     */
    const anchorItem = plan.items[0];
    if (!anchorItem) throw new Error('the recorded plan has no item to model on');
    const poisonedSha = '0'.repeat(40);
    await writeFile(
      path.join(layout.gcIntentsRoot, `${poisonedSha}.json`),
      `${JSON.stringify({
        schemaVersion: 1,
        intentId: '20000000-0000-4000-8000-000000000002',
        sha: poisonedSha,
        status: 'pending',
        requestedAt: '2026-08-25T18:07:45.184Z',
        startedAt: null,
        finishedAt: null,
        failure: null,
        failureCode: null,
        plan: {
          ...plan,
          items: [
            ...plan.items,
            { ...anchorItem, artifactId: 'e'.repeat(40), action: 'retain' },
          ],
        },
        transitions: [],
        report: null,
      })}\n`,
    );
    await scheduleReleaseGc(fixture.options);

    await expect(runPendingReleaseGc(fixture.options)).rejects.toThrow();

    /* The poisoned one is failed, and the one after it ran anyway. */
    const poisoned = JSON.parse(
      await readFile(path.join(layout.gcIntentsRoot, `${poisonedSha}.json`), 'utf8'),
    );
    expect(poisoned.status).toBe('failed');
    const second = JSON.parse(
      await readFile(path.join(layout.gcIntentsRoot, `${fixture.sha}.json`), 'utf8'),
    );
    expect(second.status).toBe('completed');
  }, 120_000);

  /**
   * An intent that cannot succeed used to have no terminal state but success.
   *
   * The selector takes everything that is not `completed`, which is right for a
   * transient failure and wrong for a permanent one: a durable plan is pinned
   * to the inventory it was computed against, so once that has moved the plan
   * cannot stop being stale. Measured on a production node after 0.50.0 drained
   * its queue — 51 completed and 3 pending became 55 completed, four gigabytes
   * back — two entries stayed in `failed`, both `stale-plan`, both destined to
   * repeat on every run for ever. A growing log of refusals about work that can
   * never happen is indistinguishable from a real recurring problem.
   */
  /*
   * `partial`: a run that finished with a refusal kept its plan, and after an
   * engine update the new engine's pins made the same trees read as changed —
   * three intents on one node refused as stale on every run.
   */
  for (const failure of [
    'Release cleanup stale-plan: rgp1_c50a25c1b69fcbc0',
    'Release cleanup partial: 1ba3fa410a63775de69825db46d30a3d96cf0605: dirty content',
  ])
    test(`a plan left by a failed run is replanned rather than refused for ever (${failure.split(':')[0]})`, async () => {
      const fixture = await createReleaseFixture();
      const layout = createReleaseLayout(fixture.options);
      await runRelease(fixture.options);
      await scheduleReleaseGc(fixture.options);
      await runPendingReleaseGc(fixture.options);
      const completed = JSON.parse(
        await readFile(path.join(layout.gcIntentsRoot, `${fixture.sha}.json`), 'utf8'),
      );
      const plan = completed.report?.capacityPlan;
      if (!plan) throw new Error('the first GC run recorded no plan to go stale');
      const stuckSha = '1'.repeat(40);
      const stuckPath = path.join(layout.gcIntentsRoot, `${stuckSha}.json`);
      await writeFile(
        stuckPath,
        `${JSON.stringify({
          schemaVersion: 1,
          intentId: '80000000-0000-4000-8000-000000000008',
          sha: stuckSha,
          status: 'failed',
          attempts: 1,
          requestedAt: '2026-08-25T18:07:45.184Z',
          startedAt: '2026-08-25T18:08:15.401Z',
          finishedAt: '2026-08-26T07:34:18.180Z',
          failure,
          failureCode: null,
          plan: {
            ...plan,
            items: [
              ...plan.items,
              { ...plan.items[0], artifactId: 'd'.repeat(40), action: 'retain' },
            ],
          },
          transitions: [],
          report: null,
        })}\n`,
      );

      await runPendingReleaseGc(fixture.options);

      /* Replanned against what is there now, and finished. */
      const replanned = JSON.parse(await readFile(stuckPath, 'utf8'));
      expect(replanned.status).toBe('completed');
    }, 120_000);

  /**
   * And the backstop for work that cannot be planned at all: a bound, so the
   * intent stops asking instead of writing a refusal on every run.
   */
  test('an intent that keeps failing is abandoned and stops being selected', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    await mkdir(layout.gcIntentsRoot, { recursive: true });
    const stuckSha = '2'.repeat(40);
    const stuckPath = path.join(layout.gcIntentsRoot, `${stuckSha}.json`);
    await writeFile(
      stuckPath,
      `${JSON.stringify({
        schemaVersion: 1,
        intentId: '90000000-0000-4000-8000-000000000009',
        sha: stuckSha,
        status: 'failed',
        attempts: 2,
        requestedAt: '2026-08-25T18:07:45.184Z',
        startedAt: null,
        finishedAt: null,
        failure: 'something that will not stop happening',
        failureCode: null,
        plan: null,
        transitions: [],
        report: null,
      })}\n`,
    );
    await mkdir(layout.attemptsRoot, { recursive: true });
    await writeFile(path.join(layout.attemptsRoot, 'corrupt.json'), '{');

    await expect(runPendingReleaseGc(fixture.options)).rejects.toThrow();

    expect(JSON.parse(await readFile(stuckPath, 'utf8')).status).toBe('abandoned');
    /* And the next run does not pick it up at all. */
    const status = await readReleaseGcStatus(fixture.options);
    expect(status.counts.abandoned).toBe(1);
    await runPendingReleaseGc(fixture.options).catch(() => undefined);
    expect(JSON.parse(await readFile(stuckPath, 'utf8')).attempts).toBe(3);
  }, 120_000);

  test('persists a failed GC lifecycle when inventory evidence is corrupt', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    await scheduleReleaseGc(fixture.options);
    await mkdir(layout.attemptsRoot, { recursive: true });
    await writeFile(path.join(layout.attemptsRoot, 'corrupt.json'), '{');

    await expect(runPendingReleaseGc(fixture.options)).rejects.toThrow();
    expect(await readReleaseGcStatus(fixture.options)).toMatchObject({
      counts: { pending: 0, running: 0, completed: 0, failed: 1 },
      latest: [
        {
          sha: fixture.sha,
          status: 'failed',
          outcome: null,
        },
      ],
    });
    await rm(path.join(layout.attemptsRoot, 'corrupt.json'));
    await runPendingReleaseGc(fixture.options);
    expect(await readReleaseGcStatus(fixture.options)).toMatchObject({
      counts: { pending: 0, running: 0, completed: 1, failed: 0 },
    });
  });

  /*
   * The opaque environment file is the leak path itself: linked into the
   * candidate before the frozen install and the builds, it is exactly how a
   * value of place reaches bytes that were meant to be transferable.
   */
  test('links the environment file for a build-in-place project and not for a portable one', async () => {
    const legacy = await createReleaseFixture();
    const hermetic = await createReleaseFixture();

    await prepareRelease(legacy.options);
    await prepareRelease(
      ReleaseOptionsSchema.parse({
        ...hermetic.options,
        project: { ...hermetic.options.project, buildMode: 'portable-artifact' },
      }),
    );

    expect(legacy.options.project.buildMode).toBe('build-in-place');
    expect(
      await pathExists(
        path.join(createReleaseLayout(legacy.options).releaseRoot, '.env'),
      ),
    ).toBeTrue();
    expect(
      await pathExists(
        path.join(createReleaseLayout(hermetic.options).releaseRoot, '.env'),
      ),
    ).toBeFalse();
  });

  /*
   * The refusal has to name the input. "This is not hermetic" is not actionable;
   * "DEVKIT_RELEASE_ROOT appears in release-environment.json" is.
   */
  test('refuses a portable candidate whose declared output carries the place it was built in', async () => {
    const fixture = await createReleaseFixture();
    const project = fixture.options.project;

    const refused = prepareRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        project: {
          ...project,
          buildMode: 'portable-artifact',
          processes: project.processes.map((process) => ({
            ...process,
            outputs: [...process.outputs, 'release-environment.json'],
          })),
        },
        plan: {
          ...fixture.options.plan,
          processOutputs: Object.fromEntries(
            project.processes.map((process) => [
              process.name,
              [...process.outputs, 'release-environment.json'],
            ]),
          ),
        },
      }),
    );

    await expect(refused).rejects.toThrow(/build-input-refused: place-value-in-artifact/);
  });

  test('builds directly at the final SHA path and persists configured cache', async () => {
    const fixture = await createReleaseFixture();
    const prepared = await prepareRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);

    /* A cold cache restored nothing; what the build left was saved, and the evidence says how. */
    expect(prepared.buildCaches).toHaveLength(1);
    expect(prepared.buildCaches[0]?.hit).toBeFalse();
    expect(prepared.buildCaches[0]?.restore).toBeUndefined();
    expect(prepared.buildCaches[0]?.save?.transfer).toBe('copied');
    expect(prepared.buildCaches[0]?.save?.files).toBeGreaterThan(0);
    expect(await pathExists(layout.releaseRoot)).toBeTrue();
    expect(await pathExists(`${layout.releaseRoot}.preparing`)).toBeFalse();
    expect(await pathExists(layout.metadataPath)).toBeTrue();
    expect(
      JSON.parse(
        await readFile(path.join(layout.releaseRoot, 'release-environment.json'), 'utf8'),
      ),
    ).toEqual({
      sha: fixture.sha,
      root: layout.releaseRoot,
      state: layout.stateRoot,
    });
    const cache = fixture.project.buildCaches[0];
    if (!cache) throw new Error('Fixture build cache is missing');
    const cacheKey = await resolveBuildCacheKey(layout.releaseRoot, cache);
    expect(
      await pathExists(
        path.join(layout.stateRoot, 'build-cache/fixture', cacheKey, 'value'),
      ),
    ).toBeTrue();
  });

  test('removes release-owned metadata before worktree cleanup', async () => {
    const fixture = await createReleaseFixture();
    await prepareRelease(fixture.options);
    const firstLayout = createReleaseLayout(fixture.options);

    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'second\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'second.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'second release'],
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
    const secondSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const secondOptions: ReleaseOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: secondSha,
    });
    await syncSource(secondOptions);
    await prepareRelease(secondOptions);
    await cleanupReleases(secondOptions);

    expect(await pathExists(firstLayout.releaseRoot)).toBeFalse();
    expect(await pathExists(createReleaseLayout(secondOptions).releaseRoot)).toBeTrue();
  });

  test('restores release metadata when worktree removal fails', async () => {
    const fixture = await createReleaseFixture();
    await prepareRelease(fixture.options);
    const firstLayout = createReleaseLayout(fixture.options);
    await writeFile(
      path.join(firstLayout.releaseRoot, 'untracked-runtime-file'),
      'busy\n',
    );

    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'second\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'second.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'second release'],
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
    const secondOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: await git(fixture.publisherRoot, 'rev-parse', 'HEAD'),
    });
    await syncSource(secondOptions);
    await prepareRelease(secondOptions);

    await expect(cleanupReleases(secondOptions)).rejects.toThrow();
    expect(await pathExists(firstLayout.metadataPath)).toBeTrue();
    expect(await pathExists(firstLayout.releaseRoot)).toBeTrue();
  });

  test('preserves a primary preflight failure while cleaning a historical active release', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    await runRelease(fixture.options);
    const activeLayout = createReleaseLayout(fixture.options);
    const historicalMetadata: unknown = JSON.parse(
      await readFile(activeLayout.metadataPath, 'utf8'),
    );
    if (typeof historicalMetadata !== 'object' || historicalMetadata === null) {
      throw new Error('Fixture release metadata is invalid');
    }
    Reflect.deleteProperty(historicalMetadata, 'gateEvidence');
    await writeFile(
      activeLayout.metadataPath,
      `${JSON.stringify(historicalMetadata, null, 2)}\n`,
    );

    await writeFile(path.join(fixture.publisherRoot, 'orphan.txt'), 'orphan\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'orphan.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'orphan before primary failure'],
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
    const orphanOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: await git(fixture.publisherRoot, 'rev-parse', 'HEAD'),
    });
    await syncSource(orphanOptions);
    await prepareRelease(orphanOptions);
    const orphanLayout = createReleaseLayout(orphanOptions);
    const orphanMarker = await readFile(
      path.join(orphanLayout.releaseRoot, '.git'),
      'utf8',
    );
    await rm(orphanMarker.trim().replace(/^gitdir: /u, ''), {
      recursive: true,
      force: true,
    });

    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'second\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'second.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'unsafe migration release'],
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
    const targetSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const primaryFailure =
      'Migration unsafe-migration requires a maintenance verdict: detected RENAME TO';
    const fixtureDatabase = fixture.project.database;
    if (!fixtureDatabase) throw new Error('Fixture database capability is missing');
    const project = boundReleaseProject({
      ...fixture.project,
      database: {
        adapter: {
          id: 'unsafe-migration-fixture',
          safetyPolicy: () => ({
            migrationsRoot: 'migrations',
            migrationFile: 'migration.sql',
            unsafeSqlPattern: 'DROP TABLE',
            reviewedMigrations: [],
          }),
          async inspect() {
            return {
              ready: false,
              pending: ['unsafe-migration'],
              details: 'pending unsafe migration',
            };
          },
          async assertSafe() {
            throw new Error(primaryFailure);
          },
        },
        migrate: fixtureDatabase.migrate,
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      sha: targetSha,
      project,
    });

    await expect(runRelease(options)).rejects.toThrow(primaryFailure);
    expect(await getActiveReleaseSha(createReleaseLayout(options))).toBe(fixture.sha);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('preflight');
    expect(attempt.failureCount).toBe(1);
    expect(attempt.failureKind).toBe('Error');
    expect(attempt.cleanup).toMatchObject({ mode: 'deferred', inspectedReleases: 0 });
    expect(await pathExists(orphanLayout.releaseRoot)).toBeTrue();
    await runPendingReleaseGc(options);
    expect(await pathExists(orphanLayout.releaseRoot)).toBeFalse();
  });

  test('refuses compare-and-switch when current changes after preparation', async () => {
    const fixture = await createReleaseFixture();
    await prepareRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    const otherSha = '1'.repeat(40);
    const otherRoot = path.join(layout.releasesRoot, otherSha);
    await mkdir(otherRoot, { recursive: true });
    await symlink(path.relative(layout.runtimeRoot, otherRoot), layout.currentLink);

    await expect(activateRelease(fixture.options, {})).rejects.toThrow(
      'Current release changed',
    );
    expect(await getActiveReleaseSha(layout)).toBe(otherSha);
  });

  test('rehearsal build failure leaves current untouched and candidate unactivated', async () => {
    const fixture = await createReleaseFixture();
    const currentSha = fixture.sha;
    const layout = createReleaseLayout(fixture.options);
    const currentRoot = path.join(layout.releasesRoot, currentSha);
    await mkdir(currentRoot, { recursive: true });
    await symlink(path.relative(layout.runtimeRoot, currentRoot), layout.currentLink);
    await writeFile(
      path.join(fixture.publisherRoot, 'scripts/build.ts'),
      'process.exit(17);\n',
    );
    await runStageCommand({
      command: 'git',
      args: ['add', 'scripts/build.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'broken build'],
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
    const brokenSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const brokenOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha: brokenSha,
    });
    await syncSource(brokenOptions);

    await expect(runRelease(brokenOptions)).rejects.toThrow(
      'Release build wave 1 failed',
    );
    expect(await getActiveReleaseSha(createReleaseLayout(brokenOptions))).toBe(
      currentSha,
    );
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(brokenOptions).attemptReportPath, 'utf8'),
      ),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('prepare');
    expect(attempt.currentSha).toBe(currentSha);
    expect(attempt.failureKind).toBe('AggregateError');
  });

  test('rolls code back to a retained release with compare-and-swap', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    await runRelease(fixture.options);

    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'second\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'second.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'second release'],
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
    const secondSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const secondCandidate = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: secondSha,
    });
    const secondOptions = await createPromotionOptions(secondCandidate);
    await runRelease(secondOptions);
    const promotedAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(secondOptions).attemptReportPath, 'utf8'),
      ),
    );
    expect(promotedAttempt.servingDigest).toMatch(/^[0-9a-f]{64}$/);
    const promotedReceipt = ReleaseLifecycleReceiptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(secondOptions).lifecycleReceiptPath, 'utf8'),
      ),
    );
    expect(promotedReceipt.command).toBe('deploy');
    expect(promotedReceipt.servingDigest).toBe(promotedAttempt.servingDigest);

    const rollbackOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rollback',
      expectedCurrent: secondSha,
    });
    await runRelease(rollbackOptions);

    const layout = createReleaseLayout(rollbackOptions);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.command).toBe('rollback');
    expect(attempt.status).toBe('verified');
    expect(attempt.previousSha).toBe(secondSha);
    expect(attempt.currentSha).toBe(fixture.sha);
  });

  test('refuses rollback when expected current SHA is stale', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    await runRelease(fixture.options);

    await writeFile(path.join(fixture.publisherRoot, 'prepared.txt'), 'prepared\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'prepared.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'prepared release'],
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
    const preparedSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const preparedOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: preparedSha,
    });
    await syncSource(preparedOptions);
    await prepareRelease(preparedOptions);

    const rollbackOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rollback',
      sha: preparedSha,
      expectedCurrent: 'f'.repeat(40),
    });
    await expect(runRelease(rollbackOptions)).rejects.toThrow('Current release changed');
  });

  test('bootstrap seed runs once and fails closed after an interrupted run', async () => {
    const fixture = await createReleaseFixture();
    await prepareRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    await seedInitialRelease(fixture.options, {});
    await seedInitialRelease(fixture.options, {});
    expect(
      await readFile(path.join(layout.stateRoot, 'runtime/seed-count'), 'utf8'),
    ).toBe('1');
    expect(await readFile(path.join(layout.stateRoot, 'data/seeded'), 'utf8')).toBe(
      'yes',
    );

    await rm(layout.bootstrapSeedMarkerPath);
    await writeFile(
      layout.bootstrapSeedMarkerPath,
      `${JSON.stringify({
        status: 'running',
        sha: fixture.sha,
        startedAt: new Date().toISOString(),
      })}\n`,
    );
    await expect(seedInitialRelease(fixture.options, {})).rejects.toThrow(
      'Previous bootstrap seed outcome is unknown',
    );
  });

  test('removes a sealed orphaned worktree directly and converges on repeat cleanup', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    await runRelease(
      ReleaseOptionsSchema.parse({ ...fixture.options, processMode: 'filesystem' }),
    );
    const prepareCommit = async (name: string) => {
      await writeFile(path.join(fixture.publisherRoot, `${name}.txt`), name);
      await runStageCommand({
        command: 'git',
        args: ['add', `${name}.txt`],
        cwd: fixture.publisherRoot,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
      await runStageCommand({
        command: 'git',
        args: ['commit', '-m', name],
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
      const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      const options = ReleaseOptionsSchema.parse({ ...fixture.options, sha });
      await syncSource(options);
      await prepareRelease(options);
      return options;
    };
    const orphan = await prepareCommit('orphan-candidate');
    const retained = await prepareCommit('retained-candidate');
    const orphanLayout = createReleaseLayout(orphan);
    const marker = await readFile(path.join(orphanLayout.releaseRoot, '.git'), 'utf8');
    const adminRoot = marker.trim().replace(/^gitdir: /u, '');
    await rm(adminRoot, { recursive: true, force: true });

    const first = await cleanupReleases(retained);
    expect(first.candidates).toContainEqual(
      expect.objectContaining({
        sha: orphan.sha,
        classification: 'orphaned-sealed',
        strategy: 'filesystem-remove',
        outcome: 'removed',
      }),
    );
    expect(await pathExists(orphanLayout.releaseRoot)).toBeFalse();
    const second = await cleanupReleases(retained);
    expect(second.removedReleases).toBe(0);
  });

  test('reuses an exact-SHA inventory for a pinned steady-state generation', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    const project = boundReleaseProject({
      ...fixture.project,
      stateDirectories: [
        ...fixture.project.stateDirectories,
        'gate-cache',
        'prepare-cache',
      ],
      prepareCache: {
        id: 'fixture-prepare-cache',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock'],
        minimumColdPreparationDurationMs: 0,
        retainedEntries: 2,
      },
      gateCaches: [
        {
          id: 'fixture-gate-cache',
          gate: 'fixture-gate',
          candidatePath: '.fixture-gate-cache',
          statePath: 'gate-cache/fixture',
          keyFiles: ['package.json'],
        },
      ],
    });
    await runRelease(fixture.options);
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    const gateCacheEntry = path.join(
      createReleaseLayout(options).stateRoot,
      'gate-cache/fixture',
      'd'.repeat(64),
    );
    await mkdir(gateCacheEntry, { recursive: true });
    await writeFile(path.join(gateCacheEntry, 'entry'), 'cached');
    const prepareCacheEntry = path.join(
      createReleaseLayout(options).stateRoot,
      'prepare-cache',
      'e'.repeat(64),
    );
    await mkdir(prepareCacheEntry, { recursive: true });
    await writeFile(path.join(prepareCacheEntry, 'entry'), 'prepared');
    const layout = createReleaseLayout(options);
    await rm(releaseServingInventoryPath(layout.runtimeRoot, fixture.sha));
    const first = await cleanupReleases(options);
    const measured = first.releaseInventoryEvidence.find(
      (entry) => entry.artifactId === fixture.sha,
    );
    if (!measured) throw new Error('Measured release inventory is missing');
    expect(measured.source).toBe('measured');
    expect(first.inventoryClasses?.find((entry) => entry.class === 'gate-cache')).toEqual(
      expect.objectContaining({ artifacts: 1, bytes: 6, measuredArtifacts: 1 }),
    );
    expect(
      first.inventoryClasses?.find((entry) => entry.class === 'prepare-cache'),
    ).toEqual(expect.objectContaining({ artifacts: 1, bytes: 8, measuredArtifacts: 1 }));
    expect(
      await pathExists(releaseServingInventoryPath(layout.runtimeRoot, fixture.sha)),
    ).toBeTrue();

    const second = await cleanupReleases(options);
    expect(second.releaseInventoryEvidence).toContainEqual({
      ...measured,
      source: 'durable-index',
    });
    expect(second.capacityResult?.status).toBe('completed');
    expect(second.removedReleases).toBe(0);
  });

  test('refuses terminal cleanup when retained identity changes before inventory publication', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    await runRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    await rm(releaseServingInventoryPath(layout.runtimeRoot, fixture.sha));
    await expect(
      cleanupReleases(fixture.options, {
        readPublishedInventory: async () => null,
        planned: async () => undefined,
        transition: async () => undefined,
      }),
    ).rejects.toThrow(
      `release-inventory-publication-boundary-mismatch: ${releaseServingInventoryPath(
        layout.runtimeRoot,
        fixture.sha,
      )}`,
    );
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    expect(
      await pathExists(releaseServingInventoryPath(layout.runtimeRoot, fixture.sha)),
    ).toBeTrue();
  });

  test('refuses a foreign durable inventory and measures the pinned root', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    await runRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    await mkdir(
      path.dirname(releaseServingInventoryPath(layout.runtimeRoot, fixture.sha)),
      {
        recursive: true,
      },
    );
    await writeFile(
      releaseServingInventoryPath(layout.runtimeRoot, fixture.sha),
      `${JSON.stringify({
        schema: 'release-serving-inventory/v1',
        artifactId: 'f'.repeat(40),
        sourceIntentSha: fixture.sha,
        observedAt: new Date().toISOString(),
        inventory: {
          artifactId: 'f'.repeat(40),
          status: 'measured',
          bytes: 1,
          digest: '0'.repeat(64),
          logicalBytes: 1,
          exclusiveBytes: 1,
          sharedBytes: 0,
          entries: 1,
        },
      })}\n`,
    );

    const cleanup = await cleanupReleases(fixture.options);
    expect(cleanup.releaseInventoryEvidence).toContainEqual(
      expect.objectContaining({
        artifactId: fixture.sha,
        source: 'measured',
      }),
    );
  });

  test('keeps continuous loopback traffic serving through activation and rollback handoffs', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    let snapshots: Record<string, ReleaseProcessSnapshot> = {};
    let servingSha: string | null = null;
    let generationPid = 100;
    const handoffTrace: string[][] = [];
    const supervisor: ReleaseProcessSupervisor = {
      id: 'continuous-traffic-fixture',
      capabilities: { targetBindingHandoff: true },
      async inspect() {
        return snapshots;
      },
      async plan(_context, input) {
        const action: ReleaseProcessAction = input.selectedProcesses.includes(
          'fixture-api',
        )
          ? 'reconcile'
          : 'skip';
        return {
          'fixture-api': {
            action,
            reason: action === 'reconcile' ? 'target-binding-change' : 'unselected',
          },
        };
      },
      async activate(_context, input): Promise<ProcessActivationResult> {
        const binding = input.bindings['fixture-api'];
        if (!binding) throw new Error('Target binding is missing');
        generationPid += 1;
        const target: ReleaseProcessSnapshot = {
          pid: generationPid,
          restartCount: 0,
          startedAt: Date.now(),
          status: 'online',
          cwd: binding.releaseRoot,
          executable: path.join(binding.releaseRoot, 'build-output'),
          releaseSha: binding.sha,
          releaseRoot: binding.releaseRoot,
          definitionCanonical: true,
        };
        const previous = snapshots['fixture-api'];
        let handoff: ProcessActivationResult['handoff'] = null;
        if (previous) {
          const states: [
            'old-serving',
            'target-starting',
            'target-ready',
            'traffic-switched',
            'old-stopped',
          ] = [
            'old-serving',
            'target-starting',
            'target-ready',
            'traffic-switched',
            'old-stopped',
          ];
          // sleeps: a handoff that takes time, so traffic is sampled while the old and the new release both exist.
          await Bun.sleep(15);
          expect(servingSha).toBe(previous.releaseSha);
          // sleeps: a handoff that takes time, so traffic is sampled while the old and the new release both exist.
          await Bun.sleep(15);
          expect(target.releaseSha).toBe(binding.sha);
          handoffTrace.push(states);
          handoff = {
            mode: 'target-binding',
            previousShas: [previous.releaseSha],
            targetSha: target.releaseSha,
            states,
          };
        }
        if (!input.sameRelease) await input.switchCurrent();
        servingSha = target.releaseSha;
        // sleeps: a handoff that takes time, so traffic is sampled while the old and the new release both exist.
        if (previous) await Bun.sleep(15);
        snapshots = { 'fixture-api': target };
        return {
          actions: { 'fixture-api': 'reconcile' },
          after: snapshots,
          observation: 'complete',
          handoff,
        };
      },
      async assertHealthy() {},
    };
    const project = boundReleaseProject({
      ...fixture.project,
      processActivation: { targetBindingStrategy: 'zero-downtime' },
      processSupervisor: supervisor,
    });
    const zeroDowntimePlan = ComponentReleasePlanSchema.parse({
      ...fixtureReleasePlan,
      targetBindingStrategy: 'zero-downtime',
    });
    const initial = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      plan: zeroDowntimePlan,
      processMode: 'supervisor',
    });
    await runRelease(initial);

    const server = Bun.serve({
      port: 0,
      fetch: () =>
        servingSha
          ? Response.json({ sha: servingSha })
          : new Response('no serving generation', { status: 503 }),
    });
    const responses: Array<{ status: number; sha: string | null }> = [];
    let releasedSha = '';
    let monitoring = true;
    const monitor = (async () => {
      while (monitoring) {
        const response = await fetch(server.url);
        const json: unknown = response.ok ? await response.json() : null;
        const body =
          typeof json === 'object' &&
          json !== null &&
          typeof Reflect.get(json, 'sha') === 'string'
            ? String(Reflect.get(json, 'sha'))
            : null;
        responses.push({ status: response.status, sha: body });
        // sleeps: paces the traffic sampler that watches the switch.
        await Bun.sleep(1);
      }
    })();
    try {
      await writeFile(path.join(fixture.publisherRoot, 'handoff.txt'), 'next');
      await runStageCommand({
        command: 'git',
        args: ['add', 'handoff.txt'],
        cwd: fixture.publisherRoot,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
      await runStageCommand({
        command: 'git',
        args: ['commit', '-m', 'continuous handoff'],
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
      const nextSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      releasedSha = nextSha;
      const next = ReleaseOptionsSchema.parse({
        ...initial,
        command: 'auto',
        sha: nextSha,
      });
      await runRelease(next);
      await runRelease(
        ReleaseOptionsSchema.parse({
          ...next,
          command: 'rollback',
          sha: fixture.sha,
          expectedCurrent: nextSha,
          plan: undefined,
        }),
      );
      expect(await getActiveReleaseSha(createReleaseLayout(initial))).toBe(fixture.sha);
    } finally {
      monitoring = false;
      await monitor;
      server.stop(true);
    }
    expect(responses.length).toBeGreaterThan(10);
    expect(responses.every((response) => response.status === 200)).toBeTrue();
    expect(new Set(responses.map((response) => response.sha))).toEqual(
      new Set([fixture.sha, releasedSha]),
    );
    expect(handoffTrace).toEqual([
      [
        'old-serving',
        'target-starting',
        'target-ready',
        'traffic-switched',
        'old-stopped',
      ],
      [
        'old-serving',
        'target-starting',
        'target-ready',
        'traffic-switched',
        'old-stopped',
      ],
    ]);
  });

  test('refuses unsupported target handoff before symlink or supervisor mutation', async () => {
    const fixture = await createReleaseFixture();
    const active = ReleaseOptionsSchema.parse({
      ...fixture.options,
      processMode: 'filesystem',
    });
    await runRelease(active);
    await writeFile(path.join(fixture.publisherRoot, 'next.txt'), 'next');
    await runStageCommand({
      command: 'git',
      args: ['add', 'next.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'next'],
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
    const nextSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    let mutationCalled = false;
    const project = boundReleaseProject({
      ...fixture.project,
      processActivation: { targetBindingStrategy: 'zero-downtime' },
      processSupervisor: {
        id: 'unsupported-handoff',
        capabilities: { targetBindingHandoff: false },
        async inspect() {
          return {};
        },
        async plan() {
          return {
            'fixture-api': { action: 'reconcile', reason: 'target-binding-change' },
          };
        },
        async activate() {
          mutationCalled = true;
          throw new Error('must not run');
        },
        async assertHealthy() {},
      },
    });
    const next = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: nextSha,
      project,
      plan: ComponentReleasePlanSchema.parse({
        ...fixtureReleasePlan,
        targetBindingStrategy: 'zero-downtime',
      }),
      processMode: 'supervisor',
    });
    await syncSource(next);
    await prepareRelease(next);
    await expect(activateRelease(next, {})).rejects.toThrow(
      'activation refused before symlink or process mutation',
    );
    expect(mutationCalled).toBeFalse();
    expect(await getActiveReleaseSha(createReleaseLayout(next))).toBe(fixture.sha);
  });

  test.each([
    { form: 'portable', minify: true, recorded: { scope: 'relative' } },
    { form: 'exact', minify: false, recorded: { scope: 'absolute' } },
  ])(
    'the $form runtime bundle cache reuses identical graphs and invalidates on byte mutation or module deletion',
    async ({ minify, recorded }) => {
      const root = await tempRoot('runtime-bundle-cache-');
      const cacheTmp = path.join(root, 'tmp');
      await mkdir(cacheTmp, { recursive: true });
      const entry = path.join(root, 'entry.ts');
      const dep = path.join(root, 'dep.ts');
      await writeFile(dep, 'export const marker = "v1-alpha";\n');
      await writeFile(
        entry,
        'import { marker } from "./dep.ts";\nconsole.log(marker);\n',
      );
      const artifactModule = Bun.resolveSync(
        '../src/runtime/artifact.js',
        import.meta.dir,
      );
      const probeScript = [
        "import { createHash } from 'node:crypto';",
        "import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';",
        "import os from 'node:os';",
        "import path from 'node:path';",
        `import { bundleRuntimeProgram } from ${JSON.stringify(artifactModule)};`,
        `const entry = ${JSON.stringify(entry)};`,
        `const dep = ${JSON.stringify(dep)};`,
        `const minify = ${JSON.stringify(minify)};`,
        `const recorded = ${JSON.stringify({ ...recorded, path: minify ? 'dep.ts' : dep })};`,
        'const digestOf = async (b) => createHash("sha256").update(new Uint8Array(await b.executable.arrayBuffer())).digest("hex");',
        'const first = await bundleRuntimeProgram({ entrypoint: entry, entry: "runner.js", minify, metafile: true });',
        'const firstText = new TextDecoder().decode(await first.executable.arrayBuffer());',
        'const firstSha = await digestOf(first);',
        'const cacheRoot = path.join(os.tmpdir(), "devkit-runtime-bundle-" + (process.getuid?.() ?? "shared"));',
        'const keys = (await readdir(cacheRoot)).filter((name) => !name.startsWith("."));',
        'if (keys.length !== 1) throw new Error("expected 1 cache key, got " + keys.length);',
        'const metaPath = path.join(cacheRoot, keys[0], "meta.json");',
        'const metaBefore = await stat(metaPath);',
        'const metaDoc = JSON.parse(await readFile(metaPath, "utf8"));',
        'const recordedDep = metaDoc.inputs.find((item) => item.scope === recorded.scope && item.path === recorded.path);',
        'if (!recordedDep) throw new Error("imported dependency missing from cache metadata");',
        'const second = await bundleRuntimeProgram({ entrypoint: entry, entry: "runner.js", minify, metafile: true });',
        'const secondSha = await digestOf(second);',
        'const metaAfterHit = await stat(metaPath);',
        'if (secondSha !== firstSha) throw new Error("cache hit digest differed");',
        'if (metaAfterHit.ino !== metaBefore.ino) throw new Error("expected cache hit without rewriting metadata");',
        'if (!Object.keys(second.result.metafile?.inputs ?? {}).some((k) => path.resolve(k) === path.resolve(dep))) throw new Error("cached metafile missing dependency");',
        'await writeFile(dep, "export const marker = \\"v2-bravo\\";\\n");',
        'const third = await bundleRuntimeProgram({ entrypoint: entry, entry: "runner.js", minify, metafile: true });',
        'const thirdText = new TextDecoder().decode(await third.executable.arrayBuffer());',
        'const thirdSha = await digestOf(third);',
        'if (thirdSha === firstSha || !thirdText.includes("v2-bravo")) throw new Error("mutated dependency did not invalidate cache");',
        'await rm(dep);',
        'let deletedFailed = false;',
        'try {',
        '  await bundleRuntimeProgram({ entrypoint: entry, entry: "runner.js", minify, metafile: true });',
        '} catch {',
        '  deletedFailed = true;',
        '}',
        'if (!deletedFailed) throw new Error("deleted dependency served stale cache");',
        'console.log(JSON.stringify({ firstHasV1: firstText.includes("v1-alpha"), thirdHasV2: thirdText.includes("v2-bravo"), deletedFailed }));',
      ].join('\n');
      const result = await runProcess([process.execPath, '-e', probeScript], root, {
        environmentWith: {
          DEVKIT_TEST_SCRATCH_OWNED: '1',
          TMPDIR: cacheTmp,
        },
        timeoutMs: 60_000,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        firstHasV1: true,
        thirdHasV2: true,
        deletedFailed: true,
      });
    },
  );

  test('minified runtime bundle cache hits across distinct temp directories and invalidates on sibling byte mutation', async () => {
    const root = await tempRoot('runtime-bundle-cache-portable-');
    const cacheTmp = path.join(root, 'tmp');
    const dirA = path.join(root, 'dir-a', 'scripts');
    const dirB = path.join(root, 'dir-b', 'scripts');
    await Promise.all([
      mkdir(cacheTmp, { recursive: true }),
      mkdir(dirA, { recursive: true }),
      mkdir(dirB, { recursive: true }),
    ]);
    const entrySource = 'import { marker } from "./dep.ts";\nconsole.log(marker);\n';
    const depV1 = 'export const marker = "v1-alpha";\n';
    const depV2 = 'export const marker = "v2-alpha";\n';
    const entryA = path.join(dirA, 'runner.ts');
    const depA = path.join(dirA, 'dep.ts');
    const entryB = path.join(dirB, 'runner.ts');
    const depB = path.join(dirB, 'dep.ts');
    await Promise.all([
      writeFile(entryA, entrySource),
      writeFile(depA, depV1),
      writeFile(entryB, entrySource),
      writeFile(depB, depV1),
    ]);
    const artifactModule = Bun.resolveSync('../src/runtime/artifact.js', import.meta.dir);
    const probeScript = [
      "import { createHash } from 'node:crypto';",
      "import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      `import { bundleRuntimeProgram } from ${JSON.stringify(artifactModule)};`,
      `const dirA = ${JSON.stringify(path.dirname(dirA))};`,
      `const entryA = ${JSON.stringify(entryA)};`,
      `const entryB = ${JSON.stringify(entryB)};`,
      `const depB = ${JSON.stringify(depB)};`,
      `const depV1 = ${JSON.stringify(depV1)};`,
      `const depV2 = ${JSON.stringify(depV2)};`,
      'const readBytes = async (b) => Buffer.from(await b.executable.arrayBuffer());',
      'const shaOf = (buf) => createHash("sha256").update(buf).digest("hex");',
      'const first = await bundleRuntimeProgram({ entrypoint: entryA, entry: "runner.js", minify: true });',
      'const firstBytes = await readBytes(first);',
      'const cacheRoot = path.join(os.tmpdir(), "devkit-runtime-bundle-" + (process.getuid?.() ?? "shared"));',
      'const keys = (await readdir(cacheRoot)).filter((name) => !name.startsWith("."));',
      'if (keys.length !== 1) throw new Error("expected 1 portable cache key, got " + keys.length);',
      'const metaPath = path.join(cacheRoot, keys[0], "meta.json");',
      'const metaBefore = await stat(metaPath);',
      'const metaDoc = JSON.parse(await readFile(metaPath, "utf8"));',
      'if (metaDoc.schema !== "devkit-runtime-bundle-cache/v2") throw new Error("unexpected cache schema: " + metaDoc.schema);',
      'const recordedDep = metaDoc.inputs.find((item) => item.scope === "relative" && item.path === "dep.ts");',
      'if (!recordedDep) throw new Error("relative dependency missing from v2 cache metadata");',
      'const second = await bundleRuntimeProgram({ entrypoint: entryB, entry: "runner.js", minify: true });',
      'const secondBytes = await readBytes(second);',
      'const metaAfterHit = await stat(metaPath);',
      'const keysAfterHit = (await readdir(cacheRoot)).filter((name) => !name.startsWith("."));',
      'if (keysAfterHit.length !== 1) throw new Error("expected cross-dir reuse of single cache key");',
      'if (metaAfterHit.ino !== metaBefore.ino) throw new Error("expected cross-dir cache hit without rewriting metadata");',
      'if (Buffer.compare(firstBytes, secondBytes) !== 0) throw new Error("cross-dir cache hit output differed");',
      'await rm(dirA, { recursive: true, force: true });',
      'const afterRemoval = await bundleRuntimeProgram({ entrypoint: entryB, entry: "runner.js", minify: true });',
      'const afterRemovalBytes = await readBytes(afterRemoval);',
      'const metaAfterRemovalHit = await stat(metaPath);',
      'if (metaAfterRemovalHit.ino !== metaBefore.ino) throw new Error("expected cache hit after original temp dir deletion");',
      'if (Buffer.compare(firstBytes, afterRemovalBytes) !== 0) throw new Error("post-removal cache hit differed");',
      'await writeFile(depB, depV2);',
      'const mutated = await bundleRuntimeProgram({ entrypoint: entryB, entry: "runner.js", minify: true });',
      'const mutatedBytes = await readBytes(mutated);',
      'const mutatedText = mutatedBytes.toString("utf8");',
      'const keysAfterMutation = (await readdir(cacheRoot)).filter((name) => !name.startsWith("."));',
      'if (keysAfterMutation.length !== 2) throw new Error("1-byte sibling mutation did not produce a distinct cache entry: " + keysAfterMutation.length);',
      'if (shaOf(mutatedBytes) === shaOf(firstBytes)) throw new Error("mutated sibling produced identical bundle digest");',
      'await writeFile(depB, depV1);',
      'const restored = await bundleRuntimeProgram({ entrypoint: entryB, entry: "runner.js", minify: true });',
      'const metaAfterRestore = await stat(metaPath);',
      'if (metaAfterRestore.ino !== metaBefore.ino) throw new Error("switching back to v1 sibling did not reuse the kept v1 cache entry");',
      'if (Buffer.compare(firstBytes, await readBytes(restored)) !== 0) throw new Error("restored v1 sibling cache hit differed");',
      'console.log(JSON.stringify({ equalAcrossDirs: Buffer.compare(firstBytes, secondBytes) === 0, mutatedHasV2: mutatedText.includes("v2-alpha"), mutatedHasV1: mutatedText.includes("v1-alpha") }));',
    ].join('\n');
    const result = await runProcess([process.execPath, '-e', probeScript], root, {
      environmentWith: {
        DEVKIT_TEST_SCRATCH_OWNED: '1',
        TMPDIR: cacheTmp,
      },
      timeoutMs: 60_000,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      equalAcrossDirs: true,
      mutatedHasV2: true,
      mutatedHasV1: false,
    });
  });

  test('portable runtime bundle cache refuses cross-dir poisoning on escaping relative imports and local resolution overrides', async () => {
    const root = await tempRoot('runtime-bundle-cache-isolation-');
    const cacheTmp = path.join(root, 'tmp');
    const appA = path.join(root, 'proj-a', 'app');
    const sharedA = path.join(root, 'proj-a', 'shared');
    const appB = path.join(root, 'proj-b', 'app');
    const sharedB = path.join(root, 'proj-b', 'shared');
    const parentPkg = path.join(root, 'node_modules', 'shadowed-pkg');
    const shadowA = path.join(root, 'shadow-a', 'scripts');
    const shadowB = path.join(root, 'shadow-b', 'scripts');
    const shadowBOverride = path.join(root, 'shadow-b', 'node_modules', 'shadowed-pkg');
    await Promise.all([
      mkdir(cacheTmp, { recursive: true }),
      mkdir(appA, { recursive: true }),
      mkdir(sharedA, { recursive: true }),
      mkdir(appB, { recursive: true }),
      mkdir(sharedB, { recursive: true }),
      mkdir(parentPkg, { recursive: true }),
      mkdir(shadowA, { recursive: true }),
      mkdir(shadowB, { recursive: true }),
      mkdir(shadowBOverride, { recursive: true }),
    ]);
    const escapeEntrySource =
      'import { label } from "../shared/dep.ts";\nconsole.log(label);\n';
    const entryA = path.join(appA, 'entry.ts');
    const entryB = path.join(appB, 'entry.ts');
    const shadowEntrySource =
      'import { origin } from "shadowed-pkg";\nconsole.log(origin);\n';
    const shadowEntryA = path.join(shadowA, 'runner.ts');
    const shadowEntryB = path.join(shadowB, 'runner.ts');
    await Promise.all([
      writeFile(entryA, escapeEntrySource),
      writeFile(path.join(sharedA, 'dep.ts'), 'export const label = "shared-from-a";\n'),
      writeFile(entryB, escapeEntrySource),
      writeFile(path.join(sharedB, 'dep.ts'), 'export const label = "shared-from-b";\n'),
      writeFile(
        path.join(parentPkg, 'package.json'),
        JSON.stringify({ name: 'shadowed-pkg', main: './index.js' }),
      ),
      writeFile(
        path.join(parentPkg, 'index.js'),
        'export const origin = "from-parent-node-modules";\n',
      ),
      writeFile(shadowEntryA, shadowEntrySource),
      writeFile(shadowEntryB, shadowEntrySource),
      writeFile(
        path.join(shadowBOverride, 'package.json'),
        JSON.stringify({ name: 'shadowed-pkg', main: './index.js' }),
      ),
      writeFile(
        path.join(shadowBOverride, 'index.js'),
        'export const origin = "from-local-override-b";\n',
      ),
    ]);
    const artifactModule = Bun.resolveSync('../src/runtime/artifact.js', import.meta.dir);
    const probeScript = [
      `import { bundleRuntimeProgram } from ${JSON.stringify(artifactModule)};`,
      `const entryA = ${JSON.stringify(entryA)};`,
      `const entryB = ${JSON.stringify(entryB)};`,
      `const shadowEntryA = ${JSON.stringify(shadowEntryA)};`,
      `const shadowEntryB = ${JSON.stringify(shadowEntryB)};`,
      'const readText = async (b) => Buffer.from(await b.executable.arrayBuffer()).toString("utf8");',
      'const escA = await readText(await bundleRuntimeProgram({ entrypoint: entryA, entry: "entry.js", minify: true }));',
      'const escB = await readText(await bundleRuntimeProgram({ entrypoint: entryB, entry: "entry.js", minify: true }));',
      'const shA = await readText(await bundleRuntimeProgram({ entrypoint: shadowEntryA, entry: "runner.js", minify: true }));',
      'const shB = await readText(await bundleRuntimeProgram({ entrypoint: shadowEntryB, entry: "runner.js", minify: true }));',
      'console.log(JSON.stringify({ escAHasA: escA.includes("shared-from-a"), escBHasB: escB.includes("shared-from-b"), escBHasA: escB.includes("shared-from-a"), shAHasParent: shA.includes("from-parent-node-modules"), shBHasLocal: shB.includes("from-local-override-b"), shBHasParent: shB.includes("from-parent-node-modules") }));',
    ].join('\n');
    const result = await runProcess([process.execPath, '-e', probeScript], root, {
      environmentWith: {
        DEVKIT_TEST_SCRATCH_OWNED: '1',
        TMPDIR: cacheTmp,
      },
      timeoutMs: 60_000,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      escAHasA: true,
      escBHasB: true,
      escBHasA: false,
      shAHasParent: true,
      shBHasLocal: true,
      shBHasParent: false,
    });
  });
});

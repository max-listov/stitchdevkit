import { expect, test } from 'bun:test';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type {
  SystemdSupervisorDriver,
  SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import type { ReleaseActivationAttempt } from '../src/managed-application/application-activation-attempt.ts';
import { generationEnvironment } from '../src/runtime/generation.ts';
import type { RuntimeGeneration } from '../src/runtime/generation-contract.ts';
import { readRuntimeGeneration } from '../src/runtime/generation-read.ts';
import { readProductionRuntimeManifest } from '../src/runtime/manifest.ts';
import { readActiveRuntimeManifestSet } from '../src/runtime/manifest-registry.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/** Real engine and filesystem; only systemd host actions are a disposable deterministic driver. */
test('full engine preserves prior environment and boot after candidate activation failure', async () => {
  const fixture = await createReleaseFixture({ retainedReleases: 3 });
  const unit = 'fixture-api.service';
  let observation: SystemdUnitObservation = {
    unit,
    state: 'inactive',
    loadState: 'loaded',
    activeState: 'inactive',
    subState: 'dead',
    pid: 0,
    restartCount: 0,
    startedAt: 0,
    runtime: null,
  };
  let pending: {
    generation: RuntimeGeneration;
    environment: Record<string, string>;
  } | null = null;
  let sequence = 100;
  const activationAttempts: ReleaseActivationAttempt[] = [];
  const driver: SystemdSupervisorDriver = {
    async observe() {
      return observation;
    },
    async writeBinding(context, name, environment) {
      if (context.activation) activationAttempts.push(context.activation);
      const sha = environment.DEVKIT_RELEASE_SHA;
      const releaseRoot = environment.DEVKIT_RELEASE_ROOT;
      if (!sha || !releaseRoot) throw new Error('Fixture binding identity missing');
      const generation = await readRuntimeGeneration(context, name, { sha, releaseRoot });
      pending = {
        generation,
        environment: generationEnvironment(context, name, {
          sha,
          releaseRoot,
          runtimeGeneration: generation,
          releaseEnvironment: environment,
        }),
      };
    },
    async restart() {
      if (!pending) throw new Error('Fixture restart has no owned binding');
      sequence++;
      const { generation, environment } = pending;
      const executable = generation.boot.interpreter ?? generation.boot.executable;
      observation = {
        unit,
        state: 'active',
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        pid: sequence,
        restartCount: sequence - 100,
        startedAt: sequence,
        startTime: {
          status: 'known',
          value: sequence,
          domain: 'unix-epoch',
          unit: 'milliseconds',
        },
        runtime: {
          environment,
          cwd: generation.boot.cwd,
          executable,
          argv: [
            executable,
            ...(generation.boot.interpreter ? [generation.boot.executable] : []),
            ...generation.boot.args,
          ],
        },
      };
    },
    async stop() {
      observation = {
        ...observation,
        state: 'inactive',
        activeState: 'inactive',
        pid: 0,
        runtime: null,
      };
    },
  };
  const supervisor = createSystemdSupervisor({
    processes: { 'fixture-api': { unit } },
    driver,
    stabilityWindowMs: 0,
    pollIntervalMs: 1,
  });
  const firstProcess = fixture.project.processes[0];
  if (!firstProcess) throw new Error('Fixture process missing');
  const common = boundReleaseProject({
    ...fixture.project,
    database: undefined,
    processSupervisor: supervisor,
    observation: {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
    },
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
        {
          kind: 'systemd',
          id: 'fixture-api',
          unit,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 100 },
        },
      ],
      routes: [],
    },
  });
  const oldProject = boundReleaseProject({
    ...common,
    processes: [{ ...firstProcess, args: ['--old'], statePathsEnv: {} }],
  });
  const firstOptions = ReleaseOptionsSchema.parse({
    ...fixture.options,
    command: 'auto',
    project: oldProject,
    processMode: 'supervisor',
    plan: { ...fixture.options.plan, databaseImpact: false },
  });
  await runRelease(firstOptions);
  const firstLayout = createReleaseLayout(firstOptions);
  const oldMetadata = await readReleaseMetadata(firstLayout);
  expect(oldMetadata.runtimeGenerations?.['fixture-api']?.boot.args).toEqual(['--old']);
  const priorReceiptBytes = await readFile(firstLayout.lifecycleReceiptPath, 'utf8');
  const priorReceipt = ReleaseLifecycleReceiptSchema.parse(JSON.parse(priorReceiptBytes));
  const oldManifest = await readProductionRuntimeManifest(firstLayout);
  expect(oldManifest?.releaseSha).toBe(fixture.sha);
  const ownedBefore = await readActiveRuntimeManifestSet(firstLayout.runtimeRoot);
  expect(ownedBefore.manifests[0]?.releaseSha).toBe(priorReceipt.sha);
  expect(ownedBefore.manifests[0]?.manifestSha256).toBe(canonicalDigest(oldManifest));
  expect(
    priorReceipt.processActivation?.bindings['fixture-api']?.runtimeGeneration?.digest,
  ).toBe(oldMetadata.runtimeGenerations?.['fixture-api']?.digest);

  await appendFile(
    path.join(fixture.publisherRoot, 'scripts/build.ts'),
    "\nawait Bun.write('new-cache-observed.json',JSON.stringify({cache:process.env.NEW_CACHE}));\n",
  );
  await appendFile(
    path.join(fixture.publisherRoot, '.gitignore'),
    'new-cache-observed.json\n',
  );
  for (const args of [
    ['add', 'scripts/build.ts', '.gitignore'],
    ['commit', '-m', 'new runtime environment declaration'],
    ['push', 'origin', 'main'],
  ])
    await git(fixture.publisherRoot, ...args);
  const newSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  const newCache = path.join(firstLayout.stateRoot, 'build-cache/native');
  let refuse = true;
  const newProject = boundReleaseProject({
    ...common,
    processes: [
      { ...firstProcess, args: ['--new'], statePathsEnv: { NEW_CACHE: newCache } },
    ],
    probes: [
      {
        id: 'fixture-post-activation',
        phase: 'post-activation',
        async verify(context) {
          if (context.sha === newSha && refuse) {
            expect(observation.runtime?.environment.NEW_CACHE).toBe(newCache);
            expect(observation.runtime?.argv).toEqual([
              path.join(firstLayout.releasesRoot, newSha, firstProcess.executable),
              '--new',
            ]);
            throw new Error('Candidate activation deliberately rejected');
          }
          return undefined;
        },
      },
    ],
  });
  const next = ReleaseOptionsSchema.parse({
    ...firstOptions,
    project: newProject,
    sha: newSha,
    plan: { ...firstOptions.plan, probes: ['fixture-post-activation'] },
  });
  await expect(runRelease(next)).rejects.toThrow(
    'Candidate activation deliberately rejected',
  );
  const nextLayout = createReleaseLayout(next);
  const failed = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(nextLayout.attemptReportPath, 'utf8')),
  );
  expect(failed.status).toBe('failed');
  expect(failed.recovery).toBe('rolled-back');
  expect(await getActiveReleaseSha(firstLayout)).toBe(fixture.sha);
  expect(
    JSON.parse(
      await readFile(
        path.join(nextLayout.releaseRoot, 'new-cache-observed.json'),
        'utf8',
      ),
    ).cache,
  ).toBe(newCache);
  expect(observation.runtime?.environment.NEW_CACHE).toBeUndefined();
  expect(observation.runtime?.environment.DEVKIT_RELEASE_SHA).toBe(fixture.sha);
  expect(observation.runtime?.argv).toEqual([
    path.join(firstLayout.releaseRoot, firstProcess.executable),
    '--old',
  ]);
  expect(observation.runtime?.cwd).toBe(
    path.join(firstLayout.releaseRoot, firstProcess.cwd),
  );
  expect(await readFile(firstLayout.lifecycleReceiptPath, 'utf8')).toBe(
    priorReceiptBytes,
  );
  expect(
    canonicalDigest(await readActiveRuntimeManifestSet(firstLayout.runtimeRoot)),
  ).toBe(canonicalDigest(ownedBefore));
  const failedFile = path.join(
    nextLayout.attemptsRoot,
    `${newSha}-${failed.attemptId}.json`,
  );
  const failedOriginal = await readFile(failedFile, 'utf8');
  expect(ReleaseAttemptSchema.parse(JSON.parse(failedOriginal)).status).toBe('failed');
  const recoveredMetadata = await readReleaseMetadata(firstLayout);
  const recoveryAttempt = activationAttempts.find(
    (attempt) => attempt.purpose === 'recovery',
  );
  const rejectedActivation = activationAttempts.find((attempt) => attempt.sha === newSha);
  expect(recoveryAttempt?.sha).toBe(fixture.sha);
  expect(rejectedActivation?.sha).toBe(newSha);
  expect(recoveryAttempt?.activationId).not.toBe(rejectedActivation?.activationId);
  expect(
    recoveredMetadata.processActivation?.after['fixture-api']?.runtimeGeneration?.boot
      .args,
  ).toEqual(['--old']);

  refuse = false;
  await expect(runRelease({ ...next, command: 'verify' })).rejects.toThrow(
    `Fresh verification expected ${newSha}, active ${fixture.sha}`,
  );
  expect(await readFile(failedFile, 'utf8')).toBe(failedOriginal);
  await runRelease({ ...next, command: 'verify', sha: fixture.sha, plan: undefined });
  const freshVerification = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(firstLayout.attemptReportPath, 'utf8')),
  );
  expect(freshVerification.attemptId).not.toBe(failed.attemptId);
  expect(freshVerification.status).toBe('verified');
  expect(await readFile(failedFile, 'utf8')).toBe(failedOriginal);
  expect(await readFile(firstLayout.lifecycleReceiptPath, 'utf8')).toBe(
    priorReceiptBytes,
  );
  expect(
    (await readActiveRuntimeManifestSet(firstLayout.runtimeRoot)).manifests[0]
      ?.releaseSha,
  ).toBe(priorReceipt.sha);
}, 60_000);

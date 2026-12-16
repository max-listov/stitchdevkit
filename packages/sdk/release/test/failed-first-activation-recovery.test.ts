import { describe, expect, test } from 'bun:test';
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { createSystemdSupervisorWithHandoff } from '../src/adapters/systemd.ts';
import type {
  SystemdSupervisorDriver,
  SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import { suggestNextCommand } from '../src/cli/errors.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { CANONICAL_RELEASE_ENV_NAMES } from '../src/contract/release-environment-prefix.ts';
import { recoverFailedActivation } from '../src/engine/activation-recovery.ts';
import { DatabaseMaintenanceEvidenceSchema } from '../src/engine/database-evidence-schema.ts';
import {
  maintenancePath,
  writeEvidence,
} from '../src/engine/database-maintenance-state.ts';
import {
  clearUnsettledInitialRelease,
  recoverInitialRelease,
} from '../src/engine/initial-recovery.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { admitRelease } from '../src/engine/release-admission.ts';
import {
  isUnsettledInitialProjection,
  isUnsettledInitialRelease,
  readServingComposition,
  readServingCompositionState,
  SERVING_COMPOSITION_PROJECTION,
} from '../src/plan/serving-composition.ts';
import { ServingCompositionRefusal } from '../src/plan/serving-composition-refusal.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
  ProcessActivationIntentSchema,
} from '../src/process/process-activation.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';
import { revisionBoundSystemdUnitArtifactPath } from '../src/supervisor/systemd-boot-binding.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import {
  resolveLocalProductionIdentity,
  resolveProductionIdentity,
} from '../src/transports/repository.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const roots = temporaryRoots();
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const DIGEST_A = '1'.repeat(64);
const NOW = '2026-12-16T11:00:00.000Z';

function sampleIntent(
  sha: string,
  runtimeRoot: string,
  overrides?: {
    before?: Record<string, unknown>;
    previousBindings?: Record<string, unknown>;
  },
) {
  return ProcessActivationIntentSchema.parse({
    schemaVersion: 1,
    planDigest: DIGEST_A,
    targetBindingStrategy: 'disruptive',
    selectedProcesses: ['web'],
    actions: { web: 'reconcile' },
    decisions: { web: { action: 'reconcile', reason: 'unregistered' } },
    intendedBindings: {
      web: {
        sha,
        releaseRoot: path.join(runtimeRoot, 'releases', sha),
        outputs: { 'dist/web.js': DIGEST_A },
      },
    },
    previousBindings: overrides?.previousBindings ?? {},
    before: overrides?.before ?? {},
    createdAt: NOW,
  });
}

function makeFakeDriver(
  observations: Record<string, SystemdUnitObservation>,
  stopped: string[],
): SystemdSupervisorDriver {
  return {
    async observe(unit) {
      return (
        observations[unit] ?? {
          unit,
          state: 'inactive',
          loadState: 'not-found',
          activeState: 'inactive',
          subState: 'dead',
          pid: 0,
          restartCount: 0,
          startedAt: 0,
          runtime: null,
        }
      );
    },
    async writeBinding() {},
    async start() {},
    async restart() {},
    async stop(unit) {
      stopped.push(unit);
    },
  };
}

describe('failed initial activation recovery and structured projection refusals', () => {
  test('SERVING_COMPOSITION_PROJECTION emits structured output with zero [eval] stack', async () => {
    const dir = await roots('serving-proj-');
    const initialFile = path.join(dir, 'initial.json');
    await writeFile(
      initialFile,
      JSON.stringify({
        sha: SHA_A,
        previousSha: null,
        activatedAt: null,
        processActivation: null,
        processActivationIntent: sampleIntent(SHA_A, dir),
      }),
    );
    const initialRun = await runProcess(
      [process.execPath, '-e', SERVING_COMPOSITION_PROJECTION, initialFile],
      dir,
    );
    expect(initialRun.exitCode).toBe(0);
    expect(initialRun.stderr).toBe('');
    expect(isUnsettledInitialProjection(JSON.parse(initialRun.stdout))).toBe(true);

    const subsequentFile = path.join(dir, 'subsequent.json');
    await writeFile(
      subsequentFile,
      JSON.stringify({
        sha: SHA_B,
        previousSha: SHA_A,
        activatedAt: null,
        processActivationIntent: sampleIntent(SHA_B, dir),
      }),
    );
    const subsequentRun = await runProcess(
      [process.execPath, '-e', SERVING_COMPOSITION_PROJECTION, subsequentFile],
      dir,
    );
    expect(subsequentRun.exitCode).toBe(1);
    expect(subsequentRun.stderr.trim()).toBe('serving-composition-unsettled');
    expect(subsequentRun.stderr).not.toContain('[eval]');
    expect(subsequentRun.stderr).not.toContain('Bun.argv');

    const corruptFile = path.join(dir, 'corrupt.json');
    await writeFile(corruptFile, '{bad json');
    const corruptRun = await runProcess(
      [process.execPath, '-e', SERVING_COMPOSITION_PROJECTION, corruptFile],
      dir,
    );
    expect(corruptRun.exitCode).toBe(1);
    expect(corruptRun.stderr.trim()).toBe('serving-composition-invalid');
    expect(corruptRun.stderr).not.toContain('[eval]');

    /* Negative control: a raw throw inside `bun -e` (0.316.0 behavior) emits an [eval] stack. */
    const rawThrow = await runProcess(
      [process.execPath, '-e', "throw new Error('serving-composition-unsettled');"],
      dir,
    );
    expect(rawThrow.exitCode).not.toBe(0);
    expect(rawThrow.stderr).toContain('[eval]');
  });

  test('isUnsettledInitialRelease rejects undefined timestamps, activated releases, and foreign before snapshots', async () => {
    const dir = await roots('serving-pred-');
    expect(
      isUnsettledInitialRelease({
        sha: SHA_A,
        previousSha: null,
        activatedAt: null,
        processActivationIntent: sampleIntent(SHA_A, dir),
      }),
    ).toBe(true);
    expect(
      isUnsettledInitialRelease({
        sha: SHA_A,
        processActivationIntent: sampleIntent(SHA_A, dir),
      }),
    ).toBe(false);
    expect(
      isUnsettledInitialRelease({
        sha: SHA_A,
        previousSha: null,
        activatedAt: NOW,
        processActivationIntent: sampleIntent(SHA_A, dir),
      }),
    ).toBe(false);
    expect(
      isUnsettledInitialRelease({
        sha: SHA_B,
        previousSha: null,
        activatedAt: null,
        processActivationIntent: sampleIntent(SHA_B, dir, {
          previousBindings: {
            web: {
              sha: SHA_A,
              releaseRoot: path.join(dir, 'releases', SHA_A),
              outputs: { 'dist/web.js': DIGEST_A },
            },
          },
        }),
      }),
    ).toBe(false);
    expect(
      isUnsettledInitialRelease({
        sha: SHA_B,
        previousSha: null,
        activatedAt: null,
        processActivationIntent: sampleIntent(SHA_B, dir, {
          before: {
            web: {
              name: 'web',
              cwd: '/srv/app',
              executable: '/usr/bin/bun',
              pid: 123,
              status: 'online',
              restartCount: 0,
              startedAt: 1,
              releaseSha: SHA_A,
              releaseRoot: path.join(dir, 'releases', SHA_A),
              definitionCanonical: true,
              outputs: {},
            },
          },
        }),
      }),
    ).toBe(false);

    /* processActivationIntent is checked before processActivation.bindings. */
    const currentDir = path.join(dir, 'current');
    await mkdir(currentDir, { recursive: true });
    await writeFile(
      path.join(currentDir, '.release.json'),
      JSON.stringify({
        sha: SHA_B,
        previousSha: SHA_A,
        activatedAt: null,
        processActivation: null,
        processActivationIntent: sampleIntent(SHA_B, dir),
      }),
    );
    await expect(readServingComposition(dir)).rejects.toMatchObject({
      code: 'serving-composition-unsettled',
    });

    await writeFile(
      path.join(currentDir, '.release.json'),
      JSON.stringify({
        sha: SHA_A,
        previousSha: null,
        activatedAt: null,
        processActivation: null,
        processActivationIntent: sampleIntent(SHA_A, dir),
      }),
    );
    expect(await readServingCompositionState(dir, 'stage')).toEqual({
      status: 'unsettled-initial',
      sha: SHA_A,
    });
    expect(await readServingComposition(dir)).toBeNull();
  });

  test('remote and local identity readers return null for unsettled initial, name stage, and map refusals cleanly', async () => {
    const dir = await roots('serving-remote-');
    const fixture = await createReleaseFixture();
    const stageRuntime = path.join(dir, 'runtime');
    const releaseDir = path.join(stageRuntime, 'releases', SHA_A);
    await mkdir(releaseDir, { recursive: true });
    await symlink(path.join('releases', SHA_A), path.join(stageRuntime, 'current'));
    const stageConfig = {
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(dir, 'artifacts'),
      runnerEntrypoint: 'scripts/release-runner.ts',
      project: boundReleaseProject({
        ...fixture.project,
        id: 'sample-app',
        sshHost: 'stage-node.example.invalid',
        runtimeRoot: stageRuntime,
        deployment: {
          deploymentId: 'primary',
          environment: 'stage',
        },
      }),
    };

    const sshScript = path.join(dir, 'fake-ssh');
    const writeFakeSsh = async (body: string) => {
      await writeFile(sshScript, `#!/usr/bin/env bash\n${body}\n`);
      await chmod(sshScript, 0o755);
    };

    await writeFile(
      path.join(releaseDir, '.release.json'),
      JSON.stringify({
        sha: SHA_A,
        previousSha: null,
        activatedAt: null,
        processActivation: null,
        processActivationIntent: sampleIntent(SHA_A, stageRuntime),
      }),
    );
    expect(await resolveLocalProductionIdentity(stageConfig)).toBeNull();

    await writeFakeSsh(
      `printf '%s %s\\n{"unsettledInitial":true}\\n' '${SHA_A}' '${SHA_A}'`,
    );
    expect(await resolveProductionIdentity(stageConfig, sshScript)).toBeNull();

    await writeFakeSsh(
      "printf 'Warning: Permanently added stage-node to known hosts.\\nserving-composition-unsettled\\n' >&2; exit 1",
    );
    let caught: unknown;
    try {
      await resolveProductionIdentity(stageConfig, sshScript);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ServingCompositionRefusal);
    if (caught instanceof ServingCompositionRefusal) {
      expect(caught.code).toBe('serving-composition-unsettled');
      expect(caught.message).toContain('stage');
      expect(caught.message).not.toContain('Production');
      expect(caught.message).not.toContain('[eval]');
      expect(caught.message).toContain('devkit releases -e stage');
      expect(caught.message).toContain('recover-unsettled-activation');
      expect(suggestNextCommand('deploy', caught)).toBe('devkit releases');
    }

    for (const stderrCode of [
      'serving-composition-evidence-missing',
      'serving-composition-invalid',
    ]) {
      await writeFakeSsh(`printf '${stderrCode}\\n' >&2; exit 1`);
      await expect(
        resolveProductionIdentity(stageConfig, sshScript),
      ).rejects.toMatchObject({ code: 'serving-composition-invalid' });
    }

    await writeFakeSsh("printf 'connection refused\\n' >&2; exit 255");
    await expect(resolveProductionIdentity(stageConfig, sshScript)).rejects.toThrow(
      'Release identity for "stage" is unavailable: connection refused',
    );

    const nonSymlinkRoot = path.join(dir, 'non-symlink');
    await mkdir(path.join(nonSymlinkRoot, 'current'), { recursive: true });
    await expect(
      resolveLocalProductionIdentity({
        ...stageConfig,
        project: boundReleaseProject({
          ...stageConfig.project,
          runtimeRoot: nonSymlinkRoot,
        }),
      }),
    ).rejects.toThrow('Local "stage" current exists but is not a symlink');
  });

  test('fresh initial failure unwinds, formats deploy-again hint, and pre-existing unsettled initial release clears on next auto run', async () => {
    const fixture = await createReleaseFixture();
    let routeFails = true;
    const stopped: string[] = [];
    const driver = makeFakeDriver(
      {
        'web.service': {
          unit: 'web.service',
          state: 'active',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          pid: 4242,
          restartCount: 0,
          startedAt: 1,
          runtime: {
            environment: {
              [CANONICAL_RELEASE_ENV_NAMES.sha]: fixture.sha,
              [CANONICAL_RELEASE_ENV_NAMES.root]: path.join(
                fixture.runtimeRoot,
                'releases',
                fixture.sha,
              ),
            },
            cwd: fixture.runtimeRoot,
            argv: ['bun', 'index.js'],
            executable: process.execPath,
          },
        },
      },
      stopped,
    );
    const systemdSupervisor = createSystemdSupervisorWithHandoff(
      { processes: { web: { unit: 'web.service' } }, driver },
      null,
    );
    const project = boundReleaseProject({
      ...fixture.project,
      database: undefined,
      processSupervisor: {
        ...fixture.project.processSupervisor,
        async recoverInitial(context) {
          return (await systemdSupervisor.recoverInitial?.(context)) ?? false;
        },
        async activate(context, input) {
          const observed = await fixture.project.processSupervisor.activate(
            context,
            input,
          );
          if (routeFails) {
            throw new ProcessActivationFailure(
              'candidate-unhealthy: initial boot failed',
              {
                ...observed,
                progress: {
                  candidateStart: 'observed',
                  currentSwitch: 'completed',
                  activationCompleted: false,
                },
              },
            );
          }
          return observed;
        },
      },
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'rollback',
          withDatabaseChanges: 'manual',
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project,
      processMode: 'supervisor',
      plan: { ...fixtureReleasePlan, databaseImpact: false, probes: [] },
    });
    await expect(runRelease(options)).rejects.toThrow('candidate-unhealthy');
    const layout = createReleaseLayout(options);
    expect(await getActiveReleaseSha(layout)).toBeNull();
    expect(stopped).toEqual(['web.service']);
    expect((await readReleaseMetadata(layout)).processActivationIntent).toBeNull();

    const realAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(realAttempt.previousSha).toBeNull();
    const formattedInitial = formatReleaseResult(
      failedReleaseResult({
        command: 'deploy',
        sha: fixture.sha,
        transport: 'direct',
        startedAt: new Date(NOW),
        observation: {
          schemaVersion: 1,
          projectId: 'sample-app',
          deploymentId: 'primary',
          environment: 'stage',
        },
        error: new ReleaseInvocationFailure(
          'ambiguous',
          new Error('engine-failed at activate'),
          { attempt: realAttempt, reportPaths: [] },
        ),
      }),
    );
    expect(formattedInitial).toContain('Next: devkit deploy -e stage');
    expect(formattedInitial).not.toContain('Next: devkit rollback');

    const formattedProdInitial = formatReleaseResult(
      failedReleaseResult({
        command: 'deploy',
        sha: fixture.sha,
        transport: 'direct',
        startedAt: new Date(NOW),
        observation: {
          schemaVersion: 1,
          projectId: 'sample-app',
          deploymentId: 'primary',
          environment: 'production',
        },
        error: new ReleaseInvocationFailure(
          'ambiguous',
          new Error('engine-failed at activate'),
          { attempt: realAttempt, reportPaths: [] },
        ),
      }),
    );
    expect(formattedProdInitial).toEndWith('Next: devkit deploy');
    expect(formattedProdInitial).not.toContain('Next: devkit deploy -e');

    const formattedEstablished = formatReleaseResult(
      failedReleaseResult({
        command: 'deploy',
        sha: fixture.sha,
        transport: 'direct',
        startedAt: new Date(NOW),
        observation: {
          schemaVersion: 1,
          projectId: 'sample-app',
          deploymentId: 'primary',
          environment: 'stage',
        },
        error: new ReleaseInvocationFailure(
          'ambiguous',
          new Error('engine-failed at activate'),
          {
            attempt: {
              ...realAttempt,
              previousSha: SHA_A,
              recovery: 'manual-required',
              recoveryReasons: ['rollback-incomplete'],
            },
            reportPaths: [],
          },
        ),
      }),
    );
    expect(formattedEstablished).toContain('Next: devkit rollback');

    /* A release that serves and failed only its fresh verification is proven again, not undone. */
    for (const environment of ['stage', 'production'])
      expect(
        formatReleaseResult(
          failedReleaseResult({
            command: 'deploy',
            sha: fixture.sha,
            transport: 'direct',
            startedAt: new Date(NOW),
            observation: {
              schemaVersion: 1,
              projectId: 'sample-app',
              deploymentId: 'primary',
              environment,
            },
            error: new ReleaseInvocationFailure(
              'ambiguous',
              new Error('engine-failed at verify'),
              {
                attempt: {
                  ...realAttempt,
                  stage: 'verify',
                  previousSha: SHA_A,
                  recovery: 'manual-required',
                  recoveryReasons: ['recovery-policy-manual'],
                  failureDetail:
                    'fresh-verification-failed: the release is active and passed its own verification, but the fresh verification exited with code 1',
                },
                reportPaths: [],
              },
            ),
          }),
        ),
      ).toEndWith(
        environment === 'production'
          ? 'Next: devkit deploy verify'
          : `Next: devkit deploy verify -e ${environment}`,
      );

    const formattedRolledBack = formatReleaseResult(
      failedReleaseResult({
        command: 'deploy',
        sha: fixture.sha,
        transport: 'direct',
        startedAt: new Date(NOW),
        observation: {
          schemaVersion: 1,
          projectId: 'sample-app',
          deploymentId: 'primary',
          environment: 'stage',
        },
        error: new ReleaseInvocationFailure(
          'ambiguous',
          new Error('engine-failed at verify'),
          {
            attempt: {
              ...realAttempt,
              stage: 'verify',
              previousSha: SHA_A,
              recovery: 'rolled-back',
            },
            reportPaths: [],
          },
        ),
      }),
    );
    expect(formattedRolledBack).toEndWith('Next: devkit deploy -e stage');
    expect(formattedRolledBack).not.toContain('Next: devkit rollback');

    expect(realAttempt.processActivation).not.toBeNull();
    if (realAttempt.processActivation !== null) {
      const restoredHandoffAttempt = ReleaseAttemptSchema.parse({
        ...realAttempt,
        stage: 'activate',
        previousSha: SHA_A,
        recovery: 'not-needed',
        recoveryReasons: [],
        processActivation: {
          ...realAttempt.processActivation,
          servingGeneration: 'previous',
        },
        failedRoleLogs: [
          {
            role: 'web',
            source: 'journal',
            lines: ['candidate-unhealthy'],
            truncated: false,
          },
        ],
      });
      const formattedPreviousServing = formatReleaseResult(
        failedReleaseResult({
          command: 'deploy',
          sha: fixture.sha,
          transport: 'direct',
          startedAt: new Date(NOW),
          observation: {
            schemaVersion: 1,
            projectId: 'sample-app',
            deploymentId: 'primary',
            environment: 'stage',
          },
          error: new ReleaseInvocationFailure(
            'ambiguous',
            new Error(
              'systemd target-binding handoff failed; previous generation restored',
            ),
            { attempt: restoredHandoffAttempt, reportPaths: [] },
          ),
        }),
      );
      expect(formattedPreviousServing).toEndWith('Next: devkit deploy -e stage');
      expect(formattedPreviousServing).not.toContain('Next: devkit rollback');

      const formattedPreviousServingProd = formatReleaseResult(
        failedReleaseResult({
          command: 'deploy',
          sha: fixture.sha,
          transport: 'direct',
          startedAt: new Date(NOW),
          observation: {
            schemaVersion: 1,
            projectId: 'sample-app',
            deploymentId: 'primary',
            environment: 'production',
          },
          error: new ReleaseInvocationFailure(
            'ambiguous',
            new Error(
              'systemd target-binding handoff failed; previous generation restored',
            ),
            { attempt: restoredHandoffAttempt, reportPaths: [] },
          ),
        }),
      );
      expect(formattedPreviousServingProd).toEndWith('Next: devkit deploy');
      expect(formattedPreviousServingProd).not.toContain('Next: devkit rollback');

      /* Negative control: a possible database mutation keeps the rollback hint. */
      const formattedWithDbMutation = formatReleaseResult(
        failedReleaseResult({
          command: 'deploy',
          sha: fixture.sha,
          transport: 'direct',
          startedAt: new Date(NOW),
          observation: {
            schemaVersion: 1,
            projectId: 'sample-app',
            deploymentId: 'primary',
            environment: 'stage',
          },
          error: new ReleaseInvocationFailure(
            'ambiguous',
            new Error('engine-failed at activate'),
            {
              attempt: {
                ...restoredHandoffAttempt,
                database: {
                  ...realAttempt.database,
                  mutationPossible: true,
                },
              },
              reportPaths: [],
            },
          ),
        }),
      );
      expect(formattedWithDbMutation).toContain('Next: devkit rollback');
    }

    /* Simulate a 0.316.0-style leftover unsettled initial release with a failing unit matching its artifact digest. */
    const unitBytes = new TextEncoder().encode('[Service]\nExecStart=/bin/true\n');
    const releaseMetaDir = path.join(layout.releaseRoot, '.release');
    const hadReleaseMetaDir = (await lstatOrNull(releaseMetaDir)) !== null;
    const artifactPath = revisionBoundSystemdUnitArtifactPath(
      layout.releaseRoot,
      'web.service',
    );
    await mkdir(path.dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, unitBytes);
    const failedStopped: string[] = [];
    const failedDriver = makeFakeDriver(
      {
        'web.service': {
          unit: 'web.service',
          state: 'activating',
          loadState: 'loaded',
          activeState: 'activating',
          subState: 'auto-restart',
          pid: 0,
          restartCount: 3,
          startedAt: 0,
          definitionSha256: sha256Hex(unitBytes),
          runtime: null,
        },
      },
      failedStopped,
    );
    const failedSupervisor = createSystemdSupervisorWithHandoff(
      { processes: { web: { unit: 'web.service' } }, driver: failedDriver },
      null,
    );
    const metadata = await readReleaseMetadata(layout);
    await writeReleaseMetadata(layout, {
      ...metadata,
      previousSha: null,
      activatedAt: null,
      processActivationIntent: sampleIntent(fixture.sha, fixture.runtimeRoot),
    });
    await symlink(path.join('releases', fixture.sha), layout.currentLink);
    expect((await lstat(layout.currentLink)).isSymbolicLink()).toBe(true);

    /* Pre-existing unsettled initial release is cleared cleanly by clearUnsettledInitialRelease. */
    const clearOptions = ReleaseOptionsSchema.parse({
      ...options,
      project: {
        ...project,
        processSupervisor: {
          ...project.processSupervisor,
          recoverInitial: async (context: ReleaseProcessContext) =>
            (await failedSupervisor.recoverInitial?.(context)) ?? false,
        },
      },
    });
    routeFails = false;
    expect(await clearUnsettledInitialRelease(clearOptions)).toBe(true);
    expect(failedStopped).toEqual(['web.service']);
    expect(await getActiveReleaseSha(layout)).toBeNull();

    /* Foreign running unit alongside an owned unit stops neither unit and refuses admitRelease. */
    await writeReleaseMetadata(layout, {
      ...metadata,
      previousSha: null,
      activatedAt: null,
      processActivationIntent: sampleIntent(fixture.sha, fixture.runtimeRoot),
    });
    await symlink(path.join('releases', fixture.sha), layout.currentLink);
    const foreignStopped: string[] = [];
    const foreignDriver = makeFakeDriver(
      {
        'a.service': {
          unit: 'a.service',
          state: 'active',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          pid: 9998,
          restartCount: 0,
          startedAt: 1,
          runtime: {
            environment: {
              [CANONICAL_RELEASE_ENV_NAMES.sha]: fixture.sha,
              [CANONICAL_RELEASE_ENV_NAMES.root]: layout.releaseRoot,
            },
            cwd: layout.releaseRoot,
            argv: ['bun', 'a.js'],
            executable: process.execPath,
          },
        },
        'web.service': {
          unit: 'web.service',
          state: 'active',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          pid: 9999,
          restartCount: 0,
          startedAt: 1,
          runtime: {
            environment: {
              [CANONICAL_RELEASE_ENV_NAMES.sha]: SHA_B,
              [CANONICAL_RELEASE_ENV_NAMES.root]: '/srv/other',
            },
            cwd: '/srv/other',
            argv: ['bun', 'other.js'],
            executable: process.execPath,
          },
        },
      },
      foreignStopped,
    );
    const foreignSupervisor = createSystemdSupervisorWithHandoff(
      {
        processes: { a: { unit: 'a.service' }, web: { unit: 'web.service' } },
        driver: foreignDriver,
      },
      null,
    );
    const foreignOptions = ReleaseOptionsSchema.parse({
      ...options,
      project: {
        ...project,
        processSupervisor: {
          ...project.processSupervisor,
          recoverInitial: async (context: ReleaseProcessContext) =>
            (await foreignSupervisor.recoverInitial?.(context)) ?? false,
        },
      },
    });
    expect(await recoverInitialRelease(foreignOptions)).toBe(false);
    expect(foreignStopped).toEqual([]);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    await expect(admitRelease(foreignOptions)).rejects.toMatchObject({
      code: 'serving-composition-unsettled',
    });
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);

    /* Supervisor without recoverInitial also fails closed with serving-composition-unsettled. */
    const { recoverInitial: _omitted, ...supervisorWithoutRecover } =
      project.processSupervisor;
    await expect(
      clearUnsettledInitialRelease(
        ReleaseOptionsSchema.parse({
          ...options,
          project: { ...project, processSupervisor: supervisorWithoutRecover },
        }),
      ),
    ).rejects.toMatchObject({ code: 'serving-composition-unsettled' });

    /* Next auto run to a new commit SHA_B clears unsettled SHA_A via admitRelease and succeeds. */
    await rm(hadReleaseMetaDir ? path.dirname(artifactPath) : releaseMetaDir, {
      recursive: true,
      force: true,
    });
    const commitRun = await runProcess(
      [
        'git',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'second candidate',
      ],
      fixture.publisherRoot,
    );
    expect(commitRun.exitCode).toBe(0);
    const pushRun = await runProcess(
      ['git', 'push', 'origin', 'HEAD:refs/heads/main'],
      fixture.publisherRoot,
    );
    expect(pushRun.exitCode).toBe(0);
    const nextSha = (
      await runProcess(['git', 'rev-parse', 'HEAD'], fixture.publisherRoot)
    ).stdout.trim();
    expect(nextSha).not.toBe(fixture.sha);
    const stoppedBeforeRetry = stopped.length;
    const nextOptions = ReleaseOptionsSchema.parse({ ...options, sha: nextSha });
    const nextLayout = createReleaseLayout(nextOptions);
    await runRelease(nextOptions);
    expect(stopped.length).toBeGreaterThan(stoppedBeforeRetry);
    expect(await getActiveReleaseSha(nextLayout)).toBe(nextSha);
    const retryAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(nextLayout.attemptReportPath, 'utf8')),
    );
    expect(retryAttempt.previousSha).toBeNull();
    const succeededMetadata = await readReleaseMetadata(nextLayout);
    expect(succeededMetadata.processActivationIntent).toBeNull();
    expect(succeededMetadata.activatedAt).not.toBeNull();
    if (!succeededMetadata.processActivation) {
      throw new Error('expected processActivation after successful release');
    }

    /* Verify assertMaintenanceAdmission runs before assertServingComposition (even with servingComposition set). */
    await writeReleaseMetadata(nextLayout, {
      ...succeededMetadata,
      previousSha: null,
      activatedAt: null,
      processActivationIntent: sampleIntent(nextSha, fixture.runtimeRoot),
    });
    const inspection: {
      surface: 'active';
      processes: Record<string, 'stopped'>;
      details: string;
    } = { surface: 'active', processes: { web: 'stopped' }, details: 'fixture' };
    await writeEvidence(
      maintenancePath(nextOptions),
      DatabaseMaintenanceEvidenceSchema.parse({
        capabilityId: 'prisma',
        status: 'manual-required',
        processes: ['web'],
        pendingMigrations: ['0001_init'],
        compatibility: [
          {
            migration: '0001_init',
            basis: 'sql-scan',
            reason: null,
            compatibility: 'maintenance-required',
            sha256: DIGEST_A,
          },
        ],
        initialInspection: inspection,
        lastInspection: inspection,
        backup: null,
        startedAt: NOW,
        updatedAt: NOW,
        interruptionStartedAt: NOW,
        interruptionFinishedAt: null,
        interruptionMs: null,
        mutationStartedAt: NOW,
        recovery: 'manual-required',
        failure: 'migration failed',
      }),
    );
    const withServingComposition = ReleaseOptionsSchema.parse({
      ...clearOptions,
      sha: nextSha,
      plan: {
        ...clearOptions.plan,
        servingComposition: { releaseSha: SHA_B, processes: {} },
      },
    });
    await expect(admitRelease(withServingComposition)).rejects.toThrow(
      'Database maintenance requires explicit recovery before a new release',
    );
    expect(await getActiveReleaseSha(nextLayout)).toBe(nextSha);

    /* Initial failure with databaseChanged and settled activation avoids contradicting "predecessor restoration". */
    const settledManual = await recoverFailedActivation({
      options: nextOptions,
      previousSha: null,
      activeAfterFailure: nextSha,
      databaseChanged: true,
      activationAttempt: {
        invocationId: null,
        attemptId: '00000000-0000-4000-8000-000000000002',
        activationId: '00000000-0000-4000-8000-000000000004',
        sha: nextSha,
        purpose: 'activation',
      },
      privateEnvironment: {},
    });
    expect(settledManual.recovery).toBe('manual-required');
    expect(settledManual.steps[0]).toContain('no previous release to roll back to');
    expect(settledManual.steps[0]).toContain('database mutation evidence');
    expect(settledManual.steps[0]).not.toContain('predecessor restoration');

    /* Initial failure with databaseChanged and unfinished activation says there is no predecessor. */
    const manualOutcome = await recoverFailedActivation({
      options: clearOptions,
      previousSha: null,
      activeAfterFailure: fixture.sha,
      databaseChanged: true,
      activationAttempt: {
        invocationId: null,
        attemptId: '00000000-0000-4000-8000-000000000001',
        activationId: '00000000-0000-4000-8000-000000000003',
        sha: fixture.sha,
        purpose: 'activation',
      },
      processActivation: ProcessActivationEvidenceSchema.parse({
        ...succeededMetadata.processActivation,
        progress: {
          candidateStart: 'observed',
          currentSwitch: 'completed',
          activationCompleted: false,
        },
      }),
      privateEnvironment: {},
    });
    expect(manualOutcome.recovery).toBe('manual-required');
    expect(manualOutcome.reasons).toEqual(['activation-unfinished']);
    expect(manualOutcome.steps[0]).toContain('no previous release to roll back to');

    /* Pre-activation failure before commitProcessActivation does not invoke recoverInitial. */
    const preflightFixture = await createReleaseFixture();
    let recoverCalls = 0;
    const preflightOptions = ReleaseOptionsSchema.parse({
      ...preflightFixture.options,
      command: 'auto',
      processMode: 'supervisor',
      plan: { ...fixtureReleasePlan, databaseImpact: false, probes: [] },
      project: boundReleaseProject({
        ...preflightFixture.project,
        database: undefined,
        processSupervisor: {
          ...preflightFixture.project.processSupervisor,
          async preflightAccess() {
            throw new Error('acl-tool-missing');
          },
          async recoverInitial() {
            recoverCalls += 1;
            return true;
          },
        },
      }),
    });
    await expect(runRelease(preflightOptions)).rejects.toThrow('acl-tool-missing');
    expect(recoverCalls).toBe(0);
  }, 60_000);
});

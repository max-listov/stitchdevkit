import path from 'node:path';
import { canonicalDigest, canonicalJson, durableFiles } from '../../../../src/index.ts';
import {
  attachFailedRoleLogs,
  collectFailedRoleLogTails,
  formatFailedRoleLogTails,
} from '../../cli/failed-role-logs.ts';
import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import type { ReleaseActivationAttempt } from '../../managed-application/application-activation-attempt.ts';
import {
  assertExactKeys,
  type ProcessActivationEvidence,
  validateSuccessfulProcessActivation,
} from '../../process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../../process/process-binding.ts';
import { hashOutputTrees } from '../candidate.ts';
import {
  type MaintenanceVerificationLifecycle,
  maintenanceVerificationLifecycle,
} from '../database-maintenance-verification.ts';
import {
  type ReleaseLogWindow,
  type ReleaseVerification,
  ReleaseVerificationSchema,
} from '../evidence-schema.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  type ReleaseLayout,
} from '../layout.ts';
import { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { sealEngineProductRelease } from '../product-release.ts';
import { readReleaseArtifactManifest } from '../release-artifact.ts';
import { databaseInspectionContextFor } from '../release-binding.ts';
import { releaseNodeEvidence } from '../release-node-evidence.ts';
import { type ReusedOutputBindingMap, reusedOutputForProcess } from '../reused-output.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { readVerificationProcessContract } from '../verification-process-contract.ts';
import { assertSnapshotMatchesBinding } from './activation-bindings.ts';
import { assertNoNewRuntimeErrors, captureLogOffsets } from './logs.ts';
import { runProbePhase } from './preflight.ts';
import { assertDeclaredProcessEnvironment } from './undeclared-environment.ts';

function driftedOutputNames(
  observed: Record<string, string>,
  recorded: Record<string, string>,
): string {
  const drifted = [...new Set([...Object.keys(observed), ...Object.keys(recorded)])]
    .filter((output) => observed[output] !== recorded[output])
    .sort();
  return drifted.length > 0 ? ` (${drifted.join(', ')})` : '';
}

async function verifyServingOutputIntegrity(input: {
  bindings: ProcessActivationEvidence['bindings'];
  processOutputs: Record<string, string[]>;
  runtimeStatePaths: Record<string, string[]>;
  verifiedReusedOutputBindings: ReusedOutputBindingMap | undefined;
}): Promise<void> {
  const verified = input.verifiedReusedOutputBindings ?? {};
  for (const [name, binding] of Object.entries(input.bindings)) {
    const canReuseVerifiedIdentity = (input.processOutputs[name] ?? []).every(
      (output) => {
        const evidence = reusedOutputForProcess(verified, output, name);
        return (
          evidence?.sha === binding.sha &&
          evidence.releaseRoot === binding.releaseRoot &&
          evidence.digest === binding.outputs[output]
        );
      },
    );
    if (canReuseVerifiedIdentity) continue;
    const observed = await hashOutputTrees(
      binding.releaseRoot,
      input.processOutputs[name] ?? [],
      { runtimeStatePaths: input.runtimeStatePaths[name] ?? [] },
    );
    if (canonicalJson(observed) !== canonicalJson(binding.outputs)) {
      throw new Error(
        `Process runtime output digest changed: ${name}${driftedOutputNames(observed, binding.outputs)}`,
      );
    }
  }
}

async function reportVerificationFailureLogs(
  error: unknown,
  options: ReleaseOptions,
  layout: ReleaseLayout,
  logOffsets: NonNullable<Awaited<ReturnType<typeof readReleaseMetadata>>['logOffsets']>,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<never> {
  if (options.processMode !== 'filesystem' && error instanceof Error) {
    const tails = await collectFailedRoleLogTails({
      project: options.project,
      stateRoot: layout.stateRoot,
      offsets: logOffsets,
      context: {
        project: options.project,
        sha: options.sha,
        releaseRoot: layout.releaseRoot,
        currentLink: layout.currentLink,
        stateRoot: layout.stateRoot,
        nodeProfileFile: options.nodeProfileFile,
      },
      privateEnvironment,
      // tolerates: failed log tail collection is diagnostic only and must never hide the verification error.
    }).catch(() => []);
    if (tails.length > 0) {
      attachFailedRoleLogs(error, tails);
      for (const line of formatFailedRoleLogTails(tails)) console.error(line);
    }
  }
  throw error;
}

/**
 * Verify the active release. Probes and the database check run with `privateEnvironment`, the
 * snapshot of the operation that verifies: the release run's own, or one a recovery read at its start.
 */
export async function verifyRelease(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  input: {
    activation?: ReleaseActivationAttempt;
    databaseMode?: 'verify' | 'not-checked';
    processActivation?: ProcessActivationEvidence;
    logWindow?: ReleaseLogWindow;
    verifiedReusedOutputBindings?: ReusedOutputBindingMap;
    beforePublicVerification?: () => Promise<void>;
    maintenanceVerification?: MaintenanceVerificationLifecycle;
    /** Exact restored instances, authenticated independently of historic activation actions. */
    recoveryProcessSnapshots?: Record<string, ReleaseProcessSnapshot>;
    /** Read-only operator preview runs the normal probes without publishing verification or retiring evidence. */
    persistVerification?: boolean;
  } = {},
): Promise<ReleaseVerification> {
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  if (metadata.sha !== options.sha) throw new Error('Release metadata SHA mismatch');
  const processActivation = input.processActivation ?? metadata.processActivation;
  const operations: ReleaseVerification['operations'] = [];
  const measure = async <T>(
    id: (typeof operations)[number]['id'],
    action: () => Promise<T>,
  ): Promise<T> => {
    const startedAt = Date.now();
    try {
      /* Also the stage's own account: the `verify-time` line names this check instead of `unnamed`. */
      return await measureStageOperation(id, action);
    } finally {
      operations.push({ id, durationMs: Date.now() - startedAt });
    }
  };
  const activeSha = await getActiveReleaseSha(layout);
  if (activeSha !== options.sha) throw new Error(`Active release is ${activeSha}`);
  if (!metadata.activatedAt) throw new Error('Release has no activation timestamp');
  const verificationPlan = options.plan ?? metadata.activationPlan ?? null;
  if (
    verificationPlan &&
    processActivation?.planDigest !== canonicalDigest(verificationPlan)
  ) {
    throw new Error('Verification plan differs from the activated process plan');
  }
  /*
   * A standalone audit takes its own baseline here, before any probe runs, so
   * it judges the span it actually observed. The release path keeps the
   * activation baseline, where every later line is attributable to this release.
   */
  const logWindow = input.logWindow ?? 'activation';
  if (logWindow === 'activation' && !metadata.logOffsets) {
    throw new Error('Release has no activation log offsets');
  }
  const logOffsets =
    logWindow === 'activation'
      ? metadata.logOffsets
      : await captureLogOffsets(options.project, layout.stateRoot, {
          project: options.project,
          sha: options.sha,
          releaseRoot: layout.releaseRoot,
          currentLink: layout.currentLink,
          stateRoot: layout.stateRoot,
          nodeProfileFile: options.nodeProfileFile,
        });
  if (!logOffsets) throw new Error('Release has no log offsets to verify against');

  const capabilities: Record<string, 'passed' | 'not-configured' | 'not-checked'> = {};
  await measure('database', async () => {
    if (
      options.project.database &&
      (input.databaseMode === 'not-checked' || verificationPlan?.databaseImpact === false)
    ) {
      capabilities[options.project.database.adapter.id] = 'not-checked';
      console.log(
        input.databaseMode === 'not-checked'
          ? '→ database migration state not checked during code rollback'
          : '→ database migration state not checked: activated plan excludes database impact',
      );
    } else if (options.project.database) {
      const migrationStatus = await options.project.database.adapter.inspect(
        databaseInspectionContextFor(options, privateEnvironment),
      );
      if (!migrationStatus.ready) throw new Error('Database has pending migrations');
      capabilities[options.project.database.adapter.id] = 'passed';
    } else {
      capabilities.database = 'not-configured';
    }
  });

  const processes: Record<string, 'online'> = {};
  let postActivationProbes: Record<string, 'passed' | 'optional-disabled'> = {};
  let undeclaredEnvironment: Record<string, string[]> | undefined;
  let postActivationProbeAttempts: Record<string, number> = {};
  let postActivationProbeAttemptEvidence: Awaited<
    ReturnType<typeof runProbePhase>
  >['attemptEvidence'] = {};
  if (options.processMode === 'filesystem') {
    console.log(
      '✓ filesystem activation verified; process and network checks are not requested',
    );
  } else {
    if (!processActivation) throw new Error('Release has no process activation evidence');
    if (metadata.processActivationIntent) {
      throw new Error('Release has an unresolved process activation intent');
    }
    const { processOutputs, runtimeStatePaths } = await readVerificationProcessContract(
      options,
      processActivation,
      verificationPlan,
    );
    validateSuccessfulProcessActivation({
      processOutputs,
      expectedSelectedProcesses:
        options.command === 'rollback'
          ? (options.rollbackProcesses ?? processActivation.selectedProcesses)
          : (verificationPlan?.processes ?? processActivation.selectedProcesses),
      planDigest: verificationPlan ? canonicalDigest(verificationPlan) : undefined,
      evidence: processActivation,
    });
    if (input.recoveryProcessSnapshots) {
      assertExactKeys(
        'Recovery process snapshot',
        Object.keys(processActivation.bindings).sort(),
        input.recoveryProcessSnapshots,
      );
      for (const [name, binding] of Object.entries(processActivation.bindings))
        assertSnapshotMatchesBinding(name, input.recoveryProcessSnapshots[name], binding);
    }
    await measure('output-integrity', () =>
      verifyServingOutputIntegrity({
        bindings: processActivation.bindings,
        processOutputs,
        runtimeStatePaths,
        verifiedReusedOutputBindings: input.verifiedReusedOutputBindings,
      }),
    );
    try {
      await measure('process-stability', () =>
        options.project.processSupervisor.assertHealthy(
          {
            project: options.project,
            sha: options.sha,
            releaseRoot: layout.releaseRoot,
            currentLink: layout.currentLink,
            stateRoot: layout.stateRoot,
            nodeProfileFile: options.nodeProfileFile,
          },
          {
            evidence: processActivation,
            expectedSnapshots: input.recoveryProcessSnapshots,
          },
        ),
      );
      undeclaredEnvironment = await assertDeclaredProcessEnvironment(
        options,
        privateEnvironment,
        processActivation,
        logWindow,
      );
      const probeResult = await measure('probes', () =>
        runProbePhase(options, privateEnvironment, 'post-activation', input.activation),
      );
      postActivationProbes = probeResult.statuses;
      postActivationProbeAttempts = probeResult.attempts;
      postActivationProbeAttemptEvidence = probeResult.attemptEvidence;
      await measure('logs', () =>
        assertNoNewRuntimeErrors(options.project, layout.stateRoot, logOffsets, {
          project: options.project,
          sha: options.sha,
          releaseRoot: layout.releaseRoot,
          currentLink: layout.currentLink,
          stateRoot: layout.stateRoot,
          nodeProfileFile: options.nodeProfileFile,
        }),
      );
    } catch (error) {
      await reportVerificationFailureLogs(
        error,
        options,
        layout,
        logOffsets,
        privateEnvironment,
      );
    }
    for (const name of Object.keys(processActivation.bindings))
      processes[name] = 'online';
  }
  const report = ReleaseVerificationSchema.parse({
    sha: options.sha,
    verifiedAt: new Date().toISOString(),
    logWindow,
    runtime: metadata.runtime,
    capabilities,
    processes,
    processActions: processActivation?.actions ?? {},
    processDecisions: processActivation?.decisions ?? {},
    processBindings: processActivation?.bindings ?? {},
    processActivation,
    ...(undeclaredEnvironment ? { undeclaredEnvironment } : {}),
    probes: { ...metadata.preflightProbes, ...postActivationProbes },
    probeAttempts: {
      ...metadata.preflightProbeAttempts,
      ...postActivationProbeAttempts,
    },
    probeAttemptEvidence: {
      ...metadata.preflightProbeAttemptEvidence,
      ...postActivationProbeAttemptEvidence,
    },
    plan: verificationPlan,
    /*
     * Read from the node's own files, not from what the release was told. An
     * unreadable surface is recorded as unknown rather than replaced by the
     * version this build happens to offer.
     */
    node: await releaseNodeEvidence(layout.stateRoot),
    artifact: options.releaseArtifact
      ? await readReleaseArtifactManifest(options.releaseArtifact).then((manifest) => ({
          identityDigest: manifest.identity.digest,
          contentDigest: manifest.contentDigest,
          files: manifest.files.length,
        }))
      : null,
    operations,
  });
  const confirmedSha = await getActiveReleaseSha(layout);
  if (confirmedSha !== options.sha) {
    throw new Error(
      `Current release changed during verification: ${options.sha} → ${confirmedSha}`,
    );
  }
  const maintenance =
    input.maintenanceVerification ??
    maintenanceVerificationLifecycle(options, input.beforePublicVerification);
  await maintenance.protectedVerified();
  await maintenance.beforePublic();
  if (options.processMode !== 'filesystem' && options.publicVerification === 'run') {
    try {
      if (options.project.probes.some((probe) => probe.phase === 'public')) {
        const publicProbes = await measure('public-probes', () =>
          runProbePhase(options, privateEnvironment, 'public', input.activation, {
            statuses: postActivationProbes,
            attempts: postActivationProbeAttempts,
            attemptEvidence: postActivationProbeAttemptEvidence,
          }),
        );
        report.probes = { ...metadata.preflightProbes, ...publicProbes.statuses };
        report.probeAttempts = {
          ...metadata.preflightProbeAttempts,
          ...publicProbes.attempts,
        };
        report.probeAttemptEvidence = {
          ...metadata.preflightProbeAttemptEvidence,
          ...publicProbes.attemptEvidence,
        };
        await assertNoNewRuntimeErrors(options.project, layout.stateRoot, logOffsets, {
          project: options.project,
          sha: options.sha,
          releaseRoot: layout.releaseRoot,
          currentLink: layout.currentLink,
          stateRoot: layout.stateRoot,
          nodeProfileFile: options.nodeProfileFile,
        });
      }
      if ((await getActiveReleaseSha(layout)) !== options.sha)
        throw new Error('Current release changed during public verification');
      await maintenance.publicVerified({ status: 'passed' });
    } catch (error) {
      try {
        await maintenance.publicVerified({ status: 'failed', error });
      } catch (evidenceError) {
        throw new AggregateError(
          [error, evidenceError],
          'Public verification failed and maintenance evidence could not be recorded',
        );
      }
      await reportVerificationFailureLogs(
        error,
        options,
        layout,
        logOffsets,
        privateEnvironment,
      );
    }
  }
  const verifiedReport = ReleaseVerificationSchema.parse({
    ...report,
    operations,
    verifiedAt: new Date().toISOString(),
  });
  if (input.persistVerification !== false) {
    await durableFiles.replace(
      `${JSON.stringify(verifiedReport, null, 2)}\n`,
      path.join(layout.stateRoot, options.project.verificationReportFile),
    );
    await sealEngineProductRelease(options);
  }
  console.log(JSON.stringify({ releaseVerification: verifiedReport }));
  console.log('✓ runtime and public release verification passed');
  return verifiedReport;
}

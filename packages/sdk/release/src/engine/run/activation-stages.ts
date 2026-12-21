import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { revisionServingDigest } from '../../node/revision/revision-publication.ts';
import type { ProcessActivationEvidence } from '../../process/process-activation.ts';
import { readReleasePassportFacts } from '../../release/passport-read.ts';
import { publishActiveRuntimeManifest } from '../../runtime/manifest-publication.ts';
import { readPublishedRuntimeManifestSha } from '../../runtime/manifest-registry.ts';
import {
  exitDatabaseMaintenance,
  markDatabaseMaintenanceActivated,
} from '../database-maintenance.ts';
import { retainDatabaseMaintenanceBackups } from '../database-maintenance-backup-retention.ts';
import { readDatabaseMaintenanceEvidence } from '../database-maintenance-state.ts';
import { type ReleaseOptions, ReleaseOptionsSchema } from '../options-schema.ts';
import { activateRelease } from '../stages/activate.ts';
import { verifyRelease } from '../stages/verify.ts';
import type { ReleaseRunContext } from './context.ts';
import { startAvailabilityObserver } from './database-stages.ts';
import { runRuntimeStage } from './runtime-admission.ts';
import { settleSwitchBootstrap } from './switch-bootstrap.ts';

/**
 * The options activation and verification run with.
 *
 * A database in maintenance has no serving process to keep up, and a node whose front proxy does
 * not yet send the routes through its switch cannot take a move through it (`settleSwitchBootstrap`),
 * so in both the target binds disruptively whatever the project declared for ordinary releases.
 * Recovery from a failed activation restores the predecessor with the same options.
 */
export function activationOptions(context: ReleaseRunContext): ReleaseOptions {
  const { options } = context;
  return context.databaseEvidence.strategy === 'maintenance' || context.switchBootstrap
    ? ReleaseOptionsSchema.parse({
        ...options,
        project: {
          ...options.project,
          processActivation: {
            ...options.project.processActivation,
            targetBindingStrategy: 'disruptive',
          },
        },
        /* The plan names the strategy too, and must agree with the project it is activated with. */
        ...(options.plan
          ? { plan: { ...options.plan, targetBindingStrategy: 'disruptive' } }
          : {}),
      })
    : options;
}

/**
 * Publishes the runtime manifest of the release now serving.
 *
 * The expected previous release is the one the registry recorded when the run opened, so a
 * manifest another run moved in the meantime is refused instead of overwritten.
 */
export async function publishRuntimeManifest(context: ReleaseRunContext): Promise<void> {
  const { options, layout } = context;
  context.runtimePublication.status = 'attempted';
  try {
    const published = await publishActiveRuntimeManifest({
      ...readReleasePassportFacts(layout.releaseRoot),
      issuedPorts: options.nodeIssuedPorts,
      layout,
      project: options.project,
      nodeStateRoot: options.nodeStateRoot,
      expectedActiveReleaseSha: context.publishedManifestSha,
      mode: options.command === 'rollback' ? 'retained' : 'candidate',
    });
    context.runtimePublication = {
      status: published ? 'published' : 'not-configured',
      targetSha: options.sha,
      observedSha: published ? options.sha : null,
      observedAt: new Date().toISOString(),
    };
  } catch (error) {
    try {
      const observedSha = await readPublishedRuntimeManifestSha({
        layout,
        project: options.project,
      });
      context.runtimePublication = {
        status: observedSha === options.sha ? 'published' : 'refused',
        targetSha: options.sha,
        observedSha,
        observedAt: new Date().toISOString(),
      };
    } catch {
      context.runtimePublication = {
        status: 'unknown',
        targetSha: options.sha,
        observedSha: null,
        observedAt: null,
      };
    }
    throw error;
  }
}

/** Activates the sealed candidate, starting the availability measurement first and marking an open maintenance window activated. */
async function activateTargetRelease(
  context: ReleaseRunContext,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<ProcessActivationEvidence> {
  const { options, databaseEvidence } = context;
  await settleSwitchBootstrap(context);
  await startAvailabilityObserver(context, context.availability.targetBindingStrategy);
  const activation = await activateRelease(
    activationOptions(context),
    privateEnvironment,
    {
      onEvidence: (evidence) => {
        context.processActivation = evidence;
      },
      activation: context.activationAttempt,
      verifiedReusedOutputBindings: context.verifiedReusedOutputBindings,
      ...(context.candidateOutputTrees
        ? { verifiedCandidateOutputTrees: context.candidateOutputTrees }
        : {}),
    },
  );
  if (databaseEvidence.strategy === 'maintenance') {
    databaseEvidence.maintenance = await markDatabaseMaintenanceActivated(options);
    if (!databaseEvidence.maintenance) {
      throw new Error('Database maintenance evidence disappeared after activation');
    }
  }
  return activation;
}

/**
 * Verifies the activated target; a maintenance window is exited before public verification,
 * and the manifest is published afterwards when `publishManifest` says this is where it goes.
 */
async function verifyActivatedTarget(
  context: ReleaseRunContext,
  privateEnvironment: PrivateRuntimeEnvironment,
  activation: ProcessActivationEvidence,
  publishManifest: boolean,
): Promise<void> {
  const { options, databaseEvidence } = context;
  await verifyRelease(activationOptions(context), privateEnvironment, {
    activation: context.activationAttempt,
    processActivation: activation,
    verifiedReusedOutputBindings: context.verifiedReusedOutputBindings,
    ...(databaseEvidence.strategy === 'maintenance'
      ? {
          beforePublicVerification: async () => {
            databaseEvidence.maintenance = await exitDatabaseMaintenance(
              options,
              privateEnvironment,
            );
            if (databaseEvidence.maintenance?.status !== 'exited')
              throw new Error('Database maintenance did not reach a verified exit');
          },
        }
      : {}),
  });
  if (databaseEvidence.strategy === 'maintenance') {
    await retainDatabaseMaintenanceBackups(options, privateEnvironment);
    databaseEvidence.maintenance = await readDatabaseMaintenanceEvidence(options);
  }
  if (publishManifest) await publishRuntimeManifest(context);
}

/**
 * The `activate` and `verify` stages of a release that built its own candidate.
 *
 * `publishManifest` is false where the run publishes the manifest itself after the fresh
 * verification (`auto`) and true where activation is the last word (`deploy`, `bootstrap`).
 */
export async function activateAndVerify(
  context: ReleaseRunContext,
  publishManifest: boolean,
): Promise<ProcessActivationEvidence> {
  const activation = await runRuntimeStage(
    context,
    'activate',
    'Atomic activation',
    (privateEnvironment) => activateTargetRelease(context, privateEnvironment),
  );
  context.processActivation = activation;
  await runRuntimeStage(
    context,
    'verify',
    'Runtime and public verification',
    (privateEnvironment) =>
      verifyActivatedTarget(context, privateEnvironment, activation, publishManifest),
  );
  return activation;
}

/** The digest of what is serving: the sealed output trees and the process bindings that now run them. */
export function recordServingDigest(
  context: ReleaseRunContext,
  activation: ProcessActivationEvidence,
): void {
  if (!context.candidateOutputTrees)
    throw new Error('Verified publication is missing sealed output-tree evidence');
  context.servingDigest = revisionServingDigest({
    outputTrees: context.candidateOutputTrees,
    processBindings: activation.bindings,
  });
}

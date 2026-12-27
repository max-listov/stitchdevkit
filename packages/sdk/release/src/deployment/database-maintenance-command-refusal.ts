import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { DatabaseMaintenanceInspection } from '../contract/database-adapters.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { describeAttemptFailure } from '../engine/attempt.ts';
import { runHostRequirements } from '../engine/candidate.ts';
import {
  publishVerifiedCurrentRelease,
  resolveCurrentVerificationOptions,
} from '../engine/current-verification.ts';
import { MigrationSafetyEvidenceSchema } from '../engine/database-evidence-schema.ts';
import { assertMaintenanceProcessesQuiesced } from '../engine/database-maintenance-processes.ts';
import { captureRecoveryServingProcesses } from '../engine/database-maintenance-recovery-processes.ts';
import {
  maintenanceRecoveryPaths,
  readMaintenanceRecoverySource,
} from '../engine/database-maintenance-recovery-source.ts';
import {
  preserveMaintenanceRecoveryMetadata,
  writeMaintenanceRecoveryJson,
  writeMaintenanceRecoveryReceipt,
} from '../engine/database-maintenance-recovery-store.ts';
import {
  assertInspection,
  contextFor,
  normalizedInspection,
  operation,
  updateEvidence,
} from '../engine/database-maintenance-state.ts';
import type { MaintenanceVerificationLifecycle } from '../engine/database-maintenance-verification.ts';
import type { ReleaseVerification } from '../engine/evidence-schema.ts';
import {
  createReleaseLayout,
  deployLockFile,
  getActiveReleaseSha,
} from '../engine/layout.ts';
import {
  databaseInspectionContextFor,
  readReleasePrivateEnvironment,
} from '../engine/release-binding.ts';
import { verifyRelease } from '../engine/stages/verify.ts';
import type { ReleaseNodeContext } from '../runner/runner-node-context.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { readMaintenanceRecord } from './database-maintenance-premutation-recovery.ts';
import { assertCandidateTree } from './database-maintenance-recovery.ts';
import {
  type DatabaseMaintenanceRecoveryPreview,
  type DatabaseMaintenanceRecoveryReceipt,
  type DatabaseMaintenanceUnchangedValidation,
  DatabaseMaintenanceUnchangedValidationSchema,
} from './database-maintenance-recovery-contract.ts';

/**
 * A recovery that failed after the predecessor started leaves the surface closed over running
 * processes. They have written, so `verifyUnchanged` can no longer hold and a repeat cannot pass;
 * the way on is the operator's, and the refusal says so instead of naming a surface mismatch.
 */
function assertNotLeftServing(inspection: DatabaseMaintenanceInspection): void {
  if (
    inspection.surface === 'active' &&
    Object.values(inspection.processes).includes('running')
  )
    throw new Error(
      'database-command-refusal-recovery-left-open: an earlier recovery started the predecessor and failed, so the database can no longer be proved unchanged. Read its failed receipt, repair the cause, open the surface, and finish with --acknowledge-operator-recovery',
    );
}

/** A conservative command-start marker needs a positive database proof, never a guessed no-op. */
export async function recoverDatabaseMaintenanceCommandRefusal(input: {
  project: ReleaseProject;
  sha: string;
  servingSha?: string;
  attemptId: string;
  retiredReleaseRoot?: string;
  dryRun: boolean;
  nodeContext?: ReleaseNodeContext;
}): Promise<
  | { databaseMaintenanceRecoveryPreview: DatabaseMaintenanceRecoveryPreview }
  | { databaseMaintenanceRecovery: DatabaseMaintenanceRecoveryReceipt }
  | null
> {
  const sha = GitShaSchema.parse(input.sha);
  if (!input.servingSha || input.servingSha === sha) return null;
  const serving = await resolveCurrentVerificationOptions(
    input.project,
    GitShaSchema.parse(input.servingSha),
    'supervisor',
    undefined,
    input.nodeContext,
  );
  const options = { ...serving, sha };
  const layout = createReleaseLayout(options);
  const record = await readMaintenanceRecord(options);
  if (
    record.status !== 'manual-required' ||
    !record.mutationStartedAt ||
    !record.operations.some((entry) => entry.id === 'migration-start') ||
    record.operations.some((entry) => entry.id === 'migrated')
  )
    return null;
  if (input.retiredReleaseRoot)
    throw new Error('Database command refusal recovery requires the retained candidate');
  const attemptId = z.uuid().parse(input.attemptId);
  return withKernelFileLock(deployLockFile(layout.runtimeRoot), async () => {
    const original = await readMaintenanceRecoverySource(
      options,
      attemptId,
      serving.sha,
      false,
      'command-refusal',
    );
    const database = options.project.database;
    const capability = database?.maintenance;
    const backup = original.maintenance.backup;
    if (!database || !capability?.verifyUnchanged || !backup)
      throw new Error(
        'Database command refusal recovery requires maintenance.verifyUnchanged',
      );
    if (original.maintenance.processQuiescenceFailure?.recoveryAllowed === false)
      throw new Error(
        'Database command refusal recovery has unproven predecessor quiescence',
      );
    const privateEnvironment = await readReleasePrivateEnvironment(options);
    const context = contextFor(
      options,
      original.maintenance.pendingMigrations,
      privateEnvironment,
    );
    const inspectionContext = databaseInspectionContextFor(options, privateEnvironment);
    assertNotLeftServing(normalizedInspection(await capability.inspect(context)));
    const assertSource = async () => {
      if (
        (await getActiveReleaseSha(layout)) !== serving.sha ||
        canonicalJson(
          (
            await readMaintenanceRecoverySource(
              options,
              attemptId,
              serving.sha,
              false,
              'command-refusal',
            )
          ).source,
        ) !== canonicalJson(original.source)
      )
        throw new Error(
          'Database command refusal recovery source or serving SHA changed',
        );
      await assertCandidateTree(options, original.rehearsal, undefined, serving.sha);
    };
    const validate = async (): Promise<DatabaseMaintenanceUnchangedValidation> => {
      await assertSource();
      assertInspection(
        context,
        normalizedInspection(await capability.inspect(context)),
        'active',
        'stopped',
      );
      await assertMaintenanceProcessesQuiesced(options, original.maintenance);
      const status = await database.adapter.inspect(inspectionContext);
      if (
        status.ready ||
        canonicalJson([...status.pending].sort()) !==
          canonicalJson([...context.pendingMigrations].sort())
      )
        throw new Error(
          'Database command refusal recovery pending migration inventory changed',
        );
      const safety = z
        .array(MigrationSafetyEvidenceSchema)
        .parse(await database.adapter.assertSafe(inspectionContext, status));
      if (canonicalJson(safety) !== canonicalJson(original.maintenance.compatibility))
        throw new Error('Database command refusal recovery migration checksums changed');
      const proof = DatabaseMaintenanceUnchangedValidationSchema.parse(
        await capability.verifyUnchanged?.(context, backup),
      );
      if (
        canonicalJson(proof.backup) !== canonicalJson(backup) ||
        proof.snapshotDigest !== proof.databaseDigest
      )
        throw new Error(
          'Database command refusal recovery does not prove the database unchanged',
        );
      await assertSource();
      assertInspection(
        context,
        normalizedInspection(await capability.inspect(context)),
        'active',
        'stopped',
      );
      await assertMaintenanceProcessesQuiesced(options, original.maintenance);
      return proof;
    };
    await runHostRequirements(options, privateEnvironment);
    const proof = await validate();
    if (canonicalJson(await validate()) !== canonicalJson(proof))
      throw new Error(
        'Database command refusal recovery snapshot changed during verification',
      );
    if (input.dryRun)
      return {
        databaseMaintenanceRecoveryPreview: {
          source: original.source,
          servingSha: serving.sha,
          pendingMigrations: context.pendingMigrations,
          databaseReady: true,
          unchangedValidation: proof,
        },
      };
    const recoveryId = randomUUID();
    const startedAt = new Date().toISOString();
    let restored = original.maintenance;
    let verification: ReleaseVerification | null = null;
    let processes: Awaited<ReturnType<typeof captureRecoveryServingProcesses>> | null =
      null;
    let effectsStarted = false;
    await writeMaintenanceRecoveryJson(maintenanceRecoveryPaths(options).pointer, {
      recoveryId,
      receiptDigest: null,
      updatedAt: startedAt,
    });
    const writeReceipt = (status: 'verified' | 'failed', failure: string | null) =>
      writeMaintenanceRecoveryReceipt(options, {
        schema: 'database-maintenance-recovery/v1',
        recoveryId,
        source: original.source,
        status,
        startedAt,
        finishedAt: new Date().toISOString(),
        database: proof,
        maintenance: restored,
        verification,
        ...(processes
          ? {
              servingProcessSnapshots: processes.snapshots,
              servingProcessInstances: processes.instances,
            }
          : {}),
        failure,
      });
    try {
      await assertSource();
      effectsStarted = true;
      await capability.recoverBeforeMutation(
        context,
        original.maintenance.initialInspection,
      );
      await capability.enter(context);
      assertInspection(
        context,
        normalizedInspection(await capability.inspect(context)),
        'active',
        'running',
      );
      if (!original.servingMetadata)
        throw new Error(
          'Database command refusal recovery lost the predecessor metadata',
        );
      processes = await captureRecoveryServingProcesses(
        serving,
        original.servingMetadata,
      );
      const assertServing = async () => {
        await assertSource();
        await processes?.assertUnchanged();
      };
      const lifecycle: MaintenanceVerificationLifecycle = {
        async protectedVerified() {
          await assertServing();
          assertInspection(
            context,
            normalizedInspection(await capability.inspect(context)),
            'active',
            'running',
          );
          restored = updateEvidence(restored, {
            verification: {
              sha: serving.sha,
              protectedAt: new Date().toISOString(),
              public: { status: 'pending', checkedAt: null, failure: null },
            },
          });
        },
        async beforePublic() {
          if (!restored.verification)
            throw new Error(
              'Database command refusal recovery lacks protected verification',
            );
          await assertServing();
          await capability.exit(context);
          assertInspection(
            context,
            normalizedInspection(await capability.inspect(context)),
            'inactive',
            'running',
          );
        },
        async publicVerified(result) {
          if (!restored.verification)
            throw new Error(
              'Database command refusal recovery lost protected verification',
            );
          restored = updateEvidence(restored, {
            verification: {
              ...restored.verification,
              public: {
                status: result.status,
                checkedAt: new Date().toISOString(),
                failure:
                  result.status === 'failed'
                    ? describeAttemptFailure(result.error)
                    : null,
              },
            },
          });
        },
      };
      verification = await verifyRelease(serving, privateEnvironment, {
        logWindow: 'verification',
        maintenanceVerification: lifecycle,
        recoveryProcessSnapshots: processes.snapshots,
      });
      await assertServing();
      await publishVerifiedCurrentRelease(serving);
      await assertServing();
      await preserveMaintenanceRecoveryMetadata(options, original);
      const finishedAt = new Date().toISOString();
      restored = updateEvidence(restored, {
        status: 'recovered',
        recovery: 'verified-without-mutation',
        lastInspection: normalizedInspection(await capability.inspect(context)),
        interruptionFinishedAt: finishedAt,
        interruptionMs: restored.interruptionStartedAt
          ? Math.max(
              0,
              Date.parse(finishedAt) - Date.parse(restored.interruptionStartedAt),
            )
          : null,
        operations: operation(restored, 'recover-before-mutation'),
      });
      return { databaseMaintenanceRecovery: await writeReceipt('verified', null) };
    } catch (error) {
      let failure: unknown = error;
      if (effectsStarted) {
        try {
          await capability.enter(context);
          assertInspection(
            context,
            normalizedInspection(await capability.inspect(context)),
            'active',
            'any',
          );
        } catch (closing) {
          failure = new AggregateError(
            [error, closing],
            'Database command refusal recovery failed and maintenance closure is unproven',
          );
        }
      }
      await writeReceipt('failed', describeAttemptFailure(failure));
      throw failure;
    }
  });
}

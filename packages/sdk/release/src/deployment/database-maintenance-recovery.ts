import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { describeAttemptFailure } from '../engine/attempt.ts';
import { runHostRequirements } from '../engine/candidate.ts';
import {
  publishVerifiedCurrentRelease,
  resolveCurrentVerificationOptions,
} from '../engine/current-verification.ts';
import {
  type DatabaseMaintenanceEvidence,
  MigrationSafetyEvidenceSchema,
} from '../engine/database-evidence-schema.ts';
import {
  assertRecoveryCandidateBytes,
  assertRecoveryIdentityFiles,
} from '../engine/database-maintenance-recovery-boundary.ts';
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
import { resolveExistingReleaseRuntimeProject } from '../engine/node-binding.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import {
  databaseInspectionContextFor,
  readReleasePrivateEnvironment,
} from '../engine/release-binding.ts';
import { verifyRelease } from '../engine/stages/verify.ts';
import type { ReleaseNodeContext } from '../runner/runner-node-context.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  failedBeforeMutation,
  readMaintenanceRecord,
  recoverMaintenanceBeforeMutation,
} from './database-maintenance-premutation-recovery.ts';
import {
  type DatabaseMaintenancePreMutationRecovery,
  type DatabaseMaintenanceRecoveryReceipt,
  DatabaseMaintenanceRecoveryValidationSchema,
} from './database-maintenance-recovery-contract.ts';

/** A live release proves its sealed bytes; a rebuilt tree proves the identity files only. */
export async function assertCandidateTree(
  options: ReleaseOptions,
  rehearsal: Parameters<typeof assertRecoveryCandidateBytes>[1],
  retiredReleaseRoot: string | undefined,
  servingSha: string | undefined,
) {
  if (retiredReleaseRoot !== undefined)
    await assertRecoveryIdentityFiles(retiredReleaseRoot, rehearsal);
  else if (servingSha) await assertRecoveryCandidateBytes(options, rehearsal);
}

async function recoverUnderLock(
  options: ReleaseOptions,
  attemptId: string,
  servingOptions: ReleaseOptions = options,
  retiredReleaseRoot?: string,
): Promise<DatabaseMaintenanceRecoveryReceipt> {
  const layout = createReleaseLayout(options);
  if ((await getActiveReleaseSha(layout)) !== servingOptions.sha)
    throw new Error('Database recovery requires the exact serving SHA');
  const servingSha = servingOptions.sha !== options.sha ? servingOptions.sha : undefined;
  const original = await readMaintenanceRecoverySource(
    options,
    attemptId,
    servingSha,
    retiredReleaseRoot !== undefined,
  );
  await assertCandidateTree(options, original.rehearsal, retiredReleaseRoot, servingSha);
  const servingProcesses = original.servingMetadata
    ? await captureRecoveryServingProcesses(servingOptions, original.servingMetadata)
    : null;
  const database = options.project.database;
  const capability = database?.maintenance;
  const verifyRecovery = capability?.verifyRecovery;
  if (!database || !capability || !verifyRecovery || !original.maintenance.backup)
    throw new Error(
      'Database recovery requires database.maintenance.verifyRecovery; pre-mutation verifyBackup is not a recovery proof',
    );
  const backup = original.maintenance.backup;
  /* One recovery operation, one read of the private file: every check below sees the same values. */
  const privateEnvironment = await readReleasePrivateEnvironment(options);
  const context = contextFor(
    options,
    original.maintenance.pendingMigrations,
    privateEnvironment,
    retiredReleaseRoot,
  );
  const inspectionContext = databaseInspectionContextFor(
    options,
    privateEnvironment,
    retiredReleaseRoot,
  );
  const assertSource = async () => {
    if (
      (await getActiveReleaseSha(layout)) !== servingOptions.sha ||
      canonicalJson(
        (
          await readMaintenanceRecoverySource(
            options,
            attemptId,
            servingSha,
            retiredReleaseRoot !== undefined,
          )
        ).source,
      ) !== canonicalJson(original.source)
    )
      throw new Error(
        'Database recovery source or serving SHA changed during verification',
      );
    await servingProcesses?.assertUnchanged();
    await assertCandidateTree(
      options,
      original.rehearsal,
      retiredReleaseRoot,
      servingSha,
    );
  };
  const validateDatabase = async () => {
    const status = await database.adapter.inspect(inspectionContext);
    if (!status.ready || status.pending.length !== 0)
      throw new Error('Database recovery requires all sealed migrations to be applied');
    const safety = z.array(MigrationSafetyEvidenceSchema).parse(
      await database.adapter.assertSafe(inspectionContext, {
        ready: false,
        pending: context.pendingMigrations,
        details: 'sealed recovery migration inventory',
      }),
    );
    if (canonicalJson(safety) !== canonicalJson(original.maintenance.compatibility))
      throw new Error(
        'Database recovery migration checksums or compatibility evidence changed',
      );
    const proof = DatabaseMaintenanceRecoveryValidationSchema.parse(
      await verifyRecovery.call(capability, context, backup),
    );
    if (proof.schemaDigest !== proof.expectedSchemaDigest)
      throw new Error(
        'Database recovery actual schema differs from the sealed target schema',
      );
    if (
      canonicalJson(proof.backup) !== canonicalJson(backup) ||
      canonicalJson([...proof.appliedMigrations].sort()) !==
        canonicalJson([...context.pendingMigrations].sort())
    )
      throw new Error('Database recovery backup or applied migration inventory differs');
    return proof;
  };
  await runHostRequirements(options, privateEnvironment, retiredReleaseRoot);
  const recoveryId = randomUUID();
  const startedAt = new Date().toISOString();
  let proof: DatabaseMaintenanceRecoveryReceipt['database'] = null;
  let recovered: DatabaseMaintenanceEvidence = original.maintenance;
  let verification: ReleaseVerification | null = null;
  let boundaryEntered = false;
  const paths = maintenanceRecoveryPaths(options);
  await writeMaintenanceRecoveryJson(paths.pointer, {
    recoveryId,
    receiptDigest: null,
    updatedAt: startedAt,
  });
  try {
    const interruptionStartedAt = new Date().toISOString();
    boundaryEntered = true;
    await capability.enter(context);
    const entered = normalizedInspection(await capability.inspect(context));
    assertInspection(context, entered, 'active', 'running');
    recovered = updateEvidence(original.maintenance, {
      lastInspection: entered,
      interruptionStartedAt,
      interruptionFinishedAt: null,
      interruptionMs: null,
    });
    proof = await validateDatabase();
    const lifecycle: MaintenanceVerificationLifecycle = {
      async protectedVerified() {
        await assertSource();
        const checked = normalizedInspection(await capability.inspect(context));
        assertInspection(context, checked, 'active', 'running');
        const fresh = await validateDatabase();
        if (canonicalJson(fresh) !== canonicalJson(proof))
          throw new Error(
            'Database recovery schema or backup changed during protected verification',
          );
        recovered = updateEvidence(recovered, {
          verification: {
            sha: servingOptions.sha,
            protectedAt: new Date().toISOString(),
            public: { status: 'pending', checkedAt: null, failure: null },
          },
          operations: operation(recovered, 'verified'),
        });
      },
      async beforePublic() {
        if (!recovered.verification)
          throw new Error(
            'Database recovery requires protected verification before exit',
          );
        await assertSource();
        await capability.exit(context);
        const exited = normalizedInspection(await capability.inspect(context));
        assertInspection(context, exited, 'inactive', 'running');
        const finishedAt = new Date().toISOString();
        recovered = updateEvidence(recovered, {
          status: 'exited',
          recovery: 'verified-after-mutation',
          lastInspection: exited,
          interruptionFinishedAt: finishedAt,
          interruptionMs: recovered.interruptionStartedAt
            ? Math.max(
                0,
                Date.parse(finishedAt) - Date.parse(recovered.interruptionStartedAt),
              )
            : null,
          operations: operation(recovered, 'exit'),
        });
      },
      async publicVerified(result) {
        if (!recovered.verification)
          throw new Error('Database recovery lost protected verification');
        recovered = updateEvidence(recovered, {
          verification: {
            ...recovered.verification,
            public: {
              status: result.status,
              checkedAt: new Date().toISOString(),
              failure: result.status === 'failed' ? String(result.error) : null,
            },
          },
        });
      },
    };
    verification = await verifyRelease(servingOptions, privateEnvironment, {
      logWindow: 'verification',
      maintenanceVerification: lifecycle,
      ...(servingProcesses
        ? { recoveryProcessSnapshots: servingProcesses.snapshots }
        : {}),
    });
    const fresh = await validateDatabase();
    if (canonicalJson(fresh) !== canonicalJson(proof))
      throw new Error(
        'Database recovery schema or backup changed during public verification',
      );
    await assertSource();
    await publishVerifiedCurrentRelease(servingOptions);
    await assertSource();
    await preserveMaintenanceRecoveryMetadata(options, original);
    await assertSource();
    return await writeMaintenanceRecoveryReceipt(options, {
      schema: 'database-maintenance-recovery/v1',
      recoveryId,
      source: original.source,
      status: 'verified',
      startedAt,
      finishedAt: new Date().toISOString(),
      database: proof,
      maintenance: recovered,
      verification,
      ...(servingProcesses
        ? {
            servingProcessSnapshots: servingProcesses.snapshots,
            servingProcessInstances: servingProcesses.instances,
          }
        : {}),
      failure: null,
    });
  } catch (error) {
    let failure: unknown = error;
    /*
     * A failure after the surface reopened leaves it open only when the schema proof and the
     * source still hold: recovery never mutates, so the serving generation runs on the same
     * proven schema it ran on before. Any other failure, and a recheck that does not hold,
     * closes the surface again.
     */
    const reopened = boundaryEntered && recovered.status === 'exited' && proof !== null;
    let recheckFailure: unknown = null;
    if (reopened) {
      try {
        await assertSource();
        assertInspection(
          context,
          normalizedInspection(await capability.inspect(context)),
          'inactive',
          'running',
        );
        if (canonicalJson(await validateDatabase()) !== canonicalJson(proof))
          throw new Error(
            'Database recovery schema or backup changed after the surface reopened',
          );
      } catch (recheck) {
        recheckFailure = recheck;
      }
    }
    if (boundaryEntered && (!reopened || recheckFailure !== null)) {
      try {
        await capability.enter(context);
        const closed = normalizedInspection(await capability.inspect(context));
        assertInspection(context, closed, 'active', 'any');
        recovered = updateEvidence(recovered, { lastInspection: closed });
        if (recheckFailure !== null)
          failure = new AggregateError(
            [error, recheckFailure],
            'Database recovery failed and the reopened surface no longer held its proof',
          );
      } catch (closeError) {
        failure = new AggregateError(
          [error, ...(recheckFailure === null ? [] : [recheckFailure]), closeError],
          'Database recovery failed and maintenance closure could not be proven',
        );
      }
    }
    await writeMaintenanceRecoveryReceipt(options, {
      schema: 'database-maintenance-recovery/v1',
      recoveryId,
      source: original.source,
      status: 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      database: proof,
      maintenance: recovered,
      verification,
      ...(servingProcesses
        ? {
            servingProcessSnapshots: servingProcesses.snapshots,
            servingProcessInstances: servingProcesses.instances,
          }
        : {}),
      failure: describeAttemptFailure(failure),
    });
    throw failure;
  }
}

/**
 * Close a maintenance that failed before its migration began, when the record is one; `null`
 * when it is not, and the post-mutation recovery is the one that applies.
 */
export async function recoverDatabaseMaintenanceBeforeMutation(input: {
  project: ReleaseProject;
  sha: string;
  servingSha?: string;
  attemptId: string;
  dryRun: boolean;
  nodeContext?: ReleaseNodeContext;
}): Promise<DatabaseMaintenancePreMutationRecovery | null> {
  const failedSha = GitShaSchema.parse(input.sha);
  /* Before a mutation the node serves the predecessor; without `--serving-sha` that is what it serves now. */
  const runtimeRoot = releaseRuntimeRoot(
    await resolveExistingReleaseRuntimeProject(
      input.project,
      input.nodeContext?.nodeStateRoot,
    ),
  );
  const servingSha = input.servingSha
    ? GitShaSchema.parse(input.servingSha)
    : await getActiveReleaseSha({
        currentLink: path.join(runtimeRoot, 'current'),
        releasesRoot: path.join(runtimeRoot, 'releases'),
      });
  if (servingSha === null) return null;
  const servingOptions = await resolveCurrentVerificationOptions(
    input.project,
    servingSha,
    'supervisor',
    undefined,
    input.nodeContext,
  );
  const options: ReleaseOptions = { ...servingOptions, sha: failedSha };
  const record = await readMaintenanceRecord(options).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (record === null || !failedBeforeMutation(record)) return null;
  const attemptId = z.uuid().parse(input.attemptId);
  return await withKernelFileLock(
    deployLockFile(createReleaseLayout(options).runtimeRoot),
    () =>
      recoverMaintenanceBeforeMutation({
        options,
        attemptId,
        servingSha,
        dryRun: input.dryRun,
      }),
  );
}

/** Verify an operator-repaired serving generation; never migrate, seed or restart. */
export async function recoverDatabaseMaintenance(input: {
  project: ReleaseProject;
  sha: string;
  servingSha?: string;
  attemptId: string;
  /** The failed release directory is gone: a tree rebuilt from its commit; requires `servingSha`. */
  retiredReleaseRoot?: string;
  nodeContext?: ReleaseNodeContext;
}): Promise<DatabaseMaintenanceRecoveryReceipt> {
  const failedSha = GitShaSchema.parse(input.sha);
  const servingOptions = await resolveCurrentVerificationOptions(
    input.project,
    input.servingSha ? GitShaSchema.parse(input.servingSha) : failedSha,
    'supervisor',
    undefined,
    input.nodeContext,
  );
  const options: ReleaseOptions = { ...servingOptions, sha: failedSha };
  const attemptId = z.uuid().parse(input.attemptId);
  return await withKernelFileLock(
    deployLockFile(createReleaseLayout(options).runtimeRoot),
    () => recoverUnderLock(options, attemptId, servingOptions, input.retiredReleaseRoot),
  );
}

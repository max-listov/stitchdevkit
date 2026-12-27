import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { DatabaseMaintenanceEvidenceSchema } from '../engine/database-evidence-schema.ts';
import {
  contextFor,
  maintenancePath,
  normalizedInspection,
  operation,
  updateEvidence,
  writeEvidence,
} from '../engine/database-maintenance-state.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../engine/layout.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import {
  databaseInspectionContextFor,
  readReleasePrivateEnvironment,
} from '../engine/release-binding.ts';
import type { DatabaseMaintenancePreMutationRecovery } from './database-maintenance-recovery-contract.ts';

const sorted = (values: readonly string[]) => [...values].sort();

/** The maintenance record as written, without the recovery a receipt may add to it. */
export async function readMaintenanceRecord(options: ReleaseOptions) {
  return DatabaseMaintenanceEvidenceSchema.parse(
    JSON.parse(await readFile(maintenancePath(options), 'utf8')),
  );
}

/** Whether a record is a maintenance that failed before its migration began. */
export function failedBeforeMutation(
  record: Awaited<ReturnType<typeof readMaintenanceRecord>>,
): boolean {
  return (
    record.status === 'manual-required' &&
    record.mutationStartedAt === null &&
    !record.operations.some((entry) => entry.id === 'migration-start') &&
    /* Predecessors whose resources were not proven released are never started over them. */
    record.processQuiescenceFailure?.recoveryAllowed !== false
  );
}

/**
 * Closes a maintenance that failed before its migration began and whose own recovery did not
 * prove itself, so the record stayed `manual-required` and refused every later release.
 *
 * Nothing here migrates. It proves the database untouched — the adapter still reports exactly
 * the migrations the maintenance was opened for as pending — and that the failed attempt is the
 * one the record belongs to, with the predecessor serving again. It then runs the capability's
 * idempotent `recoverBeforeMutation` once more and requires the surface and processes to read as
 * they did before the maintenance began. Only then is the record written as the failing run would
 * have written it had its recovery held: `recovered`, `restored-before-mutation`. The caller holds
 * the deploy lock.
 */
export async function recoverMaintenanceBeforeMutation(input: {
  options: ReleaseOptions;
  attemptId: string;
  servingSha: string | undefined;
  dryRun: boolean;
}): Promise<DatabaseMaintenancePreMutationRecovery> {
  const { options, attemptId } = input;
  const layout = createReleaseLayout(options);
  const record = await readMaintenanceRecord(options);
  if (!failedBeforeMutation(record))
    throw new Error(
      'database-maintenance-premutation-recovery-refused: the record is not a maintenance left open before its migration began',
    );
  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(
      await readFile(
        path.join(layout.attemptsRoot, `${options.sha}-${attemptId}.json`),
        'utf8',
      ),
    ),
  );
  if (
    attempt.sha !== options.sha ||
    attempt.status !== 'failed' ||
    attempt.database.strategy !== 'maintenance' ||
    attempt.database.migrationsApplied
  )
    throw new Error(
      'database-maintenance-premutation-recovery-refused: the attempt is not the failed maintenance of this release',
    );
  const servingSha = input.servingSha ?? attempt.previousSha;
  if (servingSha === null || attempt.previousSha !== servingSha)
    throw new Error(
      'database-maintenance-premutation-recovery-refused: the serving SHA is not the predecessor the failed attempt replaced',
    );
  if ((await getActiveReleaseSha(layout)) !== servingSha)
    throw new Error(
      `database-maintenance-premutation-recovery-refused: ${servingSha} is not the release this node serves`,
    );
  const closed = await closeMaintenanceBeforeMutation(options, record, input.dryRun);
  return {
    schema: 'database-maintenance-premutation-recovery/v1',
    sha: options.sha,
    attemptId,
    servingSha,
    pendingMigrations: record.pendingMigrations,
    status: closed,
  };
}

/**
 * The database half of the closure: the migrations still pending, the capability's recovery run
 * once more, the inspection as it was before the maintenance, and the record written `recovered`.
 */
export async function closeMaintenanceBeforeMutation(
  options: ReleaseOptions,
  record: Awaited<ReturnType<typeof readMaintenanceRecord>>,
  dryRun: boolean,
): Promise<DatabaseMaintenancePreMutationRecovery['status']> {
  const database = options.project.database;
  const capability = database?.maintenance;
  if (!database || !capability)
    throw new Error(
      'database-maintenance-premutation-recovery-refused: the project declares no database maintenance capability',
    );
  const privateEnvironment = await readReleasePrivateEnvironment(options);
  const status = await database.adapter.inspect(
    databaseInspectionContextFor(options, privateEnvironment),
  );
  if (
    canonicalJson(sorted(status.pending)) !==
    canonicalJson(sorted(record.pendingMigrations))
  )
    throw new Error(
      `database-maintenance-premutation-recovery-refused: the database no longer has exactly the migrations this maintenance was opened for pending (pending now: ${status.pending.join(', ') || 'none'})`,
    );
  if (dryRun) return 'would-recover';
  const context = contextFor(options, record.pendingMigrations, privateEnvironment);
  await capability.recoverBeforeMutation(context, record.initialInspection);
  const inspection = normalizedInspection(await capability.inspect(context));
  if (canonicalJson(inspection) !== canonicalJson(record.initialInspection))
    throw new Error(
      'database-maintenance-premutation-recovery-failed: recovery did not restore the inspection taken before the maintenance began',
    );
  await writeEvidence(
    maintenancePath(options),
    updateEvidence(record, {
      status: 'recovered',
      recovery: 'restored-before-mutation',
      lastInspection: inspection,
      backup: null,
      interruptionStartedAt: null,
      interruptionFinishedAt: null,
      interruptionMs: null,
      operations: operation(record, 'recover-before-mutation'),
    }),
  );
  return 'recovered';
}

import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { runHostRequirements } from '../engine/candidate.ts';
import { resolveCurrentVerificationOptions } from '../engine/current-verification.ts';
import { MigrationSafetyEvidenceSchema } from '../engine/database-evidence-schema.ts';
import { readMaintenanceRecoverySource } from '../engine/database-maintenance-recovery-source.ts';
import { contextFor } from '../engine/database-maintenance-state.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../engine/layout.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import {
  databaseInspectionContextFor,
  readReleasePrivateEnvironment,
} from '../engine/release-binding.ts';
import type { ReleaseNodeContext } from '../runner/runner-node-context.ts';
import { assertCandidateTree } from './database-maintenance-recovery.ts';
import type { DatabaseMaintenanceRecoveryPreview } from './database-maintenance-recovery-contract.ts';

/**
 * The recovery's read-only admission: the same sealed source, serving SHA and database
 * inspection `recover-database-maintenance` starts from, without entering maintenance,
 * proving the backup, verifying the release or writing a receipt.
 */
export async function previewDatabaseMaintenanceRecovery(input: {
  project: ReleaseProject;
  sha: string;
  servingSha?: string;
  attemptId: string;
  retiredReleaseRoot?: string;
  nodeContext?: ReleaseNodeContext;
}): Promise<DatabaseMaintenanceRecoveryPreview> {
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
  const servingSha = servingOptions.sha !== options.sha ? servingOptions.sha : undefined;
  if ((await getActiveReleaseSha(createReleaseLayout(options))) !== servingOptions.sha)
    throw new Error('Database recovery requires the exact serving SHA');
  const original = await readMaintenanceRecoverySource(
    options,
    attemptId,
    servingSha,
    input.retiredReleaseRoot !== undefined,
  );
  await assertCandidateTree(
    options,
    original.rehearsal,
    input.retiredReleaseRoot,
    servingSha,
  );
  const privateEnvironment = await readReleasePrivateEnvironment(options);
  await runHostRequirements(options, privateEnvironment, input.retiredReleaseRoot);
  const database = options.project.database;
  if (!database?.maintenance?.verifyRecovery)
    throw new Error('Database recovery requires database.maintenance.verifyRecovery');
  const context = contextFor(
    options,
    original.maintenance.pendingMigrations,
    privateEnvironment,
    input.retiredReleaseRoot,
  );
  const inspectionContext = databaseInspectionContextFor(
    options,
    privateEnvironment,
    input.retiredReleaseRoot,
  );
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
  return {
    source: original.source,
    servingSha: servingOptions.sha,
    pendingMigrations: context.pendingMigrations,
    databaseReady: true,
  };
}

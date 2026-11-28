import { z } from 'zod';
import type {
  AdapterMigrationSafety,
  ReleaseDatabaseInspectionContext,
} from '../contract/database-adapters.ts';
import { databaseDeploymentStrategy } from '../plan/database-deployment-strategy.ts';
import { migrationFingerprint } from './candidate.ts';
import {
  type DatabaseTransitionPlan,
  DatabaseTransitionPlanSchema,
  MigrationSafetyEvidenceSchema,
} from './database-evidence-schema.ts';
import { readDatabaseMaintenanceEvidence } from './database-maintenance-state.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { touchedDatabase } from './release-binding.ts';

/** The transition a release makes to its database, judged with the operation's inspection context. */
export async function planDatabaseTransition(
  options: ReleaseOptions,
  inspectionContext: ReleaseDatabaseInspectionContext,
): Promise<DatabaseTransitionPlan | null> {
  const database = touchedDatabase(options);
  if (!database) return null;
  const existingMaintenance = await readDatabaseMaintenanceEvidence(options);
  if (
    existingMaintenance &&
    ((existingMaintenance.status !== 'exited' &&
      existingMaintenance.status !== 'recovered') ||
      (existingMaintenance.recovery === 'verified-after-mutation' &&
        existingMaintenance.verification?.sha !== options.sha))
  ) {
    return DatabaseTransitionPlanSchema.parse({
      strategy: 'maintenance',
      pendingMigrations: existingMaintenance.pendingMigrations,
      pendingFingerprint: migrationFingerprint(existingMaintenance.pendingMigrations),
      safety: existingMaintenance.compatibility,
      maintenanceCapabilityId: existingMaintenance.capabilityId,
      processes: existingMaintenance.processes,
    });
  }
  const status = await database.adapter.inspect(inspectionContext);
  const safety = z
    .array(MigrationSafetyEvidenceSchema)
    .parse(await database.adapter.assertSafe(inspectionContext, status));
  return createDatabaseTransitionPlan(options, status.pending, safety);
}

export function createDatabaseTransitionPlan(
  options: ReleaseOptions,
  pendingInput: string[],
  safetyInput: AdapterMigrationSafety[],
): DatabaseTransitionPlan {
  const database = options.project.database;
  if (!database) throw new Error('Database capability is not configured');
  const safety = z.array(MigrationSafetyEvidenceSchema).parse(safetyInput);
  const pending = [...pendingInput];
  const pendingSet = new Set(pending);
  if (pendingSet.size !== pending.length) {
    throw new Error('Pending migration inventory contains duplicate names');
  }
  const safetyNames = safety.map((item) => item.migration);
  const strictCompatibility = safety.some(
    (item) => item.compatibility !== 'legacy-undetermined',
  );
  if (
    (strictCompatibility && safetyNames.length !== pending.length) ||
    safetyNames.some((migration) => !pendingSet.has(migration)) ||
    new Set(safetyNames).size !== safetyNames.length
  ) {
    throw new Error('Migration safety evidence differs from the pending inventory');
  }
  const strategy = databaseDeploymentStrategy(pending, safety);
  const maintenance = database.maintenance;
  if (strategy === 'maintenance' && !maintenance) {
    throw new Error(
      'Migration requires maintenance, but database.maintenance is not configured',
    );
  }
  const processes =
    strategy === 'maintenance' ? [...(maintenance?.processes ?? [])].sort() : [];
  if (strategy === 'maintenance' && options.plan) {
    const selected = new Set(options.plan.processes);
    const omitted = processes.filter((process) => !selected.has(process));
    if (omitted.length > 0) {
      throw new Error(
        `Maintenance release plan omits database-dependent processes: ${omitted.join(', ')}`,
      );
    }
  }
  return DatabaseTransitionPlanSchema.parse({
    strategy,
    pendingMigrations: pending,
    pendingFingerprint: migrationFingerprint(pending),
    safety,
    maintenanceCapabilityId: strategy === 'maintenance' ? maintenance?.id : null,
    processes,
  });
}

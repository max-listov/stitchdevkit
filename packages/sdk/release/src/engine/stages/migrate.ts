import { chmod, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent, readdirOrEmpty } from '../../../../src/fs-presence.ts';
import type { ReleaseMigrationsAudit } from '../../../../src/release-observability.ts';
import type { AdapterMigrationSafety } from '../../contract/database-adapters.ts';
import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { resolveReleaseCommand } from '../../contract/environment.ts';
import type { ReleaseActivationAttempt } from '../../managed-application/application-activation-attempt.ts';
import { databaseDeploymentStrategy } from '../../plan/database-deployment-strategy.ts';
import { migrationFingerprint } from '../candidate.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../command.ts';
import { operatorLine } from '../command-output.ts';
import type {
  DatabaseMaintenanceEvidence,
  DatabaseTransitionPlan,
} from '../database-evidence-schema.ts';
import {
  markDatabaseMaintenanceMigrated,
  markDatabaseMaintenanceMigrationStarted,
  prepareDatabaseMaintenance,
} from '../database-maintenance.ts';
import { assertMaintenanceProcessesQuiesced } from '../database-maintenance-processes.ts';
import {
  assertNoConflictingMaintenance,
  databaseMaintenanceHasMigrated,
  readDatabaseMaintenanceEvidence,
} from '../database-maintenance-state.ts';
import {
  createDatabaseTransitionPlan,
  planDatabaseTransition,
} from '../database-transition.ts';
import { createReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { databaseInspectionContextFor, touchedDatabase } from '../release-binding.ts';
import { measureStageOperation } from '../stage-operations.ts';

/**
 * Take the project's restore point, or refuse before anything changes.
 *
 * The engine knows *when* — this is the one moment data is at irreversible
 * risk — and *where*, beside the releases the snapshot is retained with. It
 * does not know *how*: whether this is Postgres or something else is the
 * project's knowledge, and a `pg_dump` here would break the same boundary the
 * database adapter contract already draws.
 *
 * An empty artifact counts as no artifact. A command that exits zero and
 * writes nothing is the failure mode a restore point exists to survive, and it
 * is the one a reader would discover at the worst possible time.
 */
async function takeRestorePoint(
  options: ReleaseOptions,
  layout: ReturnType<typeof createReleaseLayout>,
  command: NonNullable<ReleaseOptions['project']['restorePoint']>,
  environment: Readonly<Record<string, string>>,
): Promise<string> {
  const directory = path.join(layout.stateRoot, 'restore-points');
  await mkdirExactMode(directory, { mode: 0o750, recursive: true });
  const file = path.join(directory, `${options.sha}-${Date.now()}.restore-point`);
  operatorLine(`→ restore point before migrations: ${file}`);
  await runStageCommand({
    ...resolveReleaseCommand(layout.releaseRoot, command),
    env: { ...environment, DEVKIT_RESTORE_POINT: file },
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const written = await orNullWhenAbsent(() => stat(file));
  if (!written || written.size === 0) {
    throw new Error(
      `Restore point was not written before migrations: ${file}. The release stopped here, where nothing has changed yet.`,
    );
  }
  /* A copy of the data is for whoever restores it, whatever mask the command wrote it under. */
  await chmod(file, 0o600);
  operatorLine(`✓ restore point: ${file} (${written.size} bytes)`);
  await pruneRestorePoints(directory, options.project.retainedReleases);
  return file;
}

const RESTORE_POINT_NAME = /^[0-9a-f]+-(\d+)\.restore-point$/u;

/**
 * The restore points beyond the newest `keep`. The name begins with the commit, which says nothing
 * of the time: in the order of names the copy of this very release could be the first to go.
 */
export function staleRestorePoints(entries: readonly string[], keep: number): string[] {
  return entries
    .flatMap((name) => {
      const takenAt = RESTORE_POINT_NAME.exec(name)?.[1];
      return takenAt === undefined ? [] : [{ name, takenAt: Number(takenAt) }];
    })
    .sort((left, right) => right.takenAt - left.takenAt)
    .slice(Math.max(1, keep))
    .map(({ name }) => name)
    .reverse();
}

/**
 * Keep as many restore points as there are retained releases, and no more.
 *
 * A restore point nobody removes ends in a full disk, and a full disk is how
 * the next release fails — the one this snapshot existed to make survivable.
 * The bound is the project's own: a snapshot older than the oldest release it
 * could be restored alongside protects nothing anybody can still deploy.
 */
async function pruneRestorePoints(directory: string, keep: number): Promise<void> {
  for (const stale of staleRestorePoints(await readdirOrEmpty(directory), keep)) {
    await rm(path.join(directory, stale), { force: true });
    operatorLine(`→ pruned restore point beyond retention: ${stale}`);
  }
}

/**
 * Migrate the release's database. Inspection, the maintenance window, the restore point and the
 * migration command all run on `privateEnvironment`, the snapshot of the operation that migrates.
 */
export async function migrateRelease(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  sealedTransition?: DatabaseTransitionPlan | null,
  activation?: ReleaseActivationAttempt,
): Promise<{
  mode: 'executed' | 'skipped-no-impact';
  strategy: 'legacy' | 'online' | 'maintenance';
  pendingDetected: boolean;
  pendingFingerprint: string | null;
  /** Where the pre-migration snapshot went, when the project declares one. */
  restorePoint: string | null;
  migrationsApplied: boolean;
  migrations: ReleaseMigrationsAudit;
  safety: AdapterMigrationSafety[] | null;
  maintenance: DatabaseMaintenanceEvidence | null;
  transition: DatabaseTransitionPlan | null;
  mutationPossible: boolean;
}> {
  await assertNoConflictingMaintenance(options);
  const existingMaintenance = await readDatabaseMaintenanceEvidence(options);
  if (existingMaintenance?.status === 'manual-required')
    throw new Error(
      'Database maintenance requires explicit recovery before any release stage',
    );
  const database = touchedDatabase(options);
  if (!database) {
    operatorLine(
      options.project.database
        ? '→ database migration skipped: sealed plan has no database impact'
        : '→ database migration skipped: not configured',
    );
    return {
      mode: 'skipped-no-impact',
      strategy: 'online',
      pendingDetected: false,
      pendingFingerprint: null,
      restorePoint: null,
      migrationsApplied: false,
      migrations: {
        status: 'not-applicable',
        reason: options.project.database
          ? 'no-database-impact'
          : 'no-database-configured',
      },
      safety: null,
      maintenance: null,
      transition: null,
      mutationPossible: false,
    };
  }
  const layout = createReleaseLayout(options);
  const inspectionContext = databaseInspectionContextFor(options, privateEnvironment);
  const before = await database.adapter.inspect(inspectionContext);
  let transition: DatabaseTransitionPlan | null;
  if (
    existingMaintenance &&
    existingMaintenance.status !== 'exited' &&
    existingMaintenance.status !== 'recovered'
  ) {
    transition = await planDatabaseTransition(options, inspectionContext);
  } else if (sealedTransition === undefined) {
    const safety = await database.adapter.assertSafe(inspectionContext, before);
    transition = createDatabaseTransitionPlan(options, before.pending, safety);
  } else {
    transition = sealedTransition;
  }
  if (!transition) throw new Error('Database transition plan is missing');
  const effectivePending = transition.pendingMigrations;
  const effectiveSafety = transition.safety;
  const strategy = databaseDeploymentStrategy(effectivePending, effectiveSafety);
  if (strategy !== transition.strategy) {
    throw new Error('Sealed database transition strategy is inconsistent');
  }
  if (
    (!existingMaintenance ||
      existingMaintenance.status === 'planned' ||
      existingMaintenance.status === 'recovered') &&
    migrationFingerprint(before.pending) !== transition.pendingFingerprint
  ) {
    throw new Error('Pending migrations differ from the sealed database transition');
  }
  let maintenance =
    strategy === 'maintenance'
      ? await prepareDatabaseMaintenance({
          options,
          activation,
          pendingMigrations: effectivePending,
          compatibility: effectiveSafety,
          privateEnvironment,
        })
      : null;
  const beforeFingerprint = migrationFingerprint(before.pending);
  if (maintenance?.status === 'migration-started') {
    if (!before.ready || before.pending.length > 0) {
      throw new Error(
        'Migration was previously started and its outcome cannot be proven; explicit recovery is required',
      );
    }
    maintenance = await markDatabaseMaintenanceMigrated(options);
  }
  if (maintenance && databaseMaintenanceHasMigrated(maintenance)) {
    if (before.pending.length > 0) {
      throw new Error(
        'Database maintenance says migrated, but migrations are still pending',
      );
    }
    return {
      mode: 'executed',
      strategy,
      restorePoint: null,
      pendingDetected: maintenance.pendingMigrations.length > 0,
      pendingFingerprint: migrationFingerprint(maintenance.pendingMigrations),
      migrationsApplied: true,
      migrations:
        maintenance.pendingMigrations.length > 0
          ? {
              status: 'applied',
              count: maintenance.pendingMigrations.length,
              names: [...maintenance.pendingMigrations],
            }
          : { status: 'none', count: 0, names: [] },
      safety: effectiveSafety,
      maintenance,
      transition,
      mutationPossible: false,
    };
  }
  /*
   * The restore point, taken before the only irreversible step and refused
   * loudly if it did not happen. Its absence stops the release *here*, where
   * nothing has changed yet — after the migration there is nothing left to
   * protect and the refusal would only be a report.
   *
   * Nothing is taken when there is nothing to protect against: a stage with no
   * pending migrations changes no data, and demanding a snapshot for it would
   * be a cost with no risk behind it. An application that applies its own tables
   * changes them when it starts, so its restore point is taken every time.
   */
  const command =
    before.pending.length > 0 || database.appliedByApplication === true
      ? options.project.restorePoint
      : undefined;
  const restorePoint = command
    ? await measureStageOperation('restore-point', () =>
        takeRestorePoint(options, layout, command, inspectionContext.environment),
      )
    : null;
  /*
   * The window's stop was proven once already, after the backup and before anything changed. A
   * restore point taken since is time the predecessors could have come back in, so it is proven
   * again; without one nothing runs between the two, and a second proof would only hash every
   * tree again while production stands still.
   */
  const proven = maintenance;
  if (proven && restorePoint !== null)
    await measureStageOperation('quiescence-proof', () =>
      assertMaintenanceProcessesQuiesced(options, proven, activation),
    );
  let commandCompleted = false;
  let after = before;
  try {
    if (maintenance) {
      maintenance = await markDatabaseMaintenanceMigrationStarted(options);
      if (!maintenance) {
        throw new Error('Database maintenance evidence disappeared before migration');
      }
    }
    await runStageCommand({
      ...resolveReleaseCommand(layout.releaseRoot, database.migrate),
      env: inspectionContext.environment,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    commandCompleted = true;
    after = await database.adapter.inspect(inspectionContext);
  } catch (error) {
    if (before.pending.length > 0 || commandCompleted) {
      throw new AggregateError(
        [error],
        'Migration outcome is unknown; database mutation is possible',
      );
    }
    throw error;
  }
  if (!after.ready)
    throw new Error(`Migrations remain pending: ${after.pending.join(', ')}`);
  operatorLine('✓ database migrations are up to date');
  const afterFingerprint = migrationFingerprint(after.pending);
  const migrationsApplied =
    before.pending.length > 0 && after.ready && beforeFingerprint !== afterFingerprint;
  if (maintenance) {
    maintenance = await markDatabaseMaintenanceMigrated(options);
    if (!maintenance) {
      throw new Error('Database maintenance evidence disappeared after migration');
    }
  }
  const migrations: ReleaseMigrationsAudit = migrationsApplied
    ? {
        status: 'applied',
        count: before.pending.length,
        names: [...before.pending],
      }
    : before.pending.length === 0 && after.ready
      ? { status: 'none', count: 0, names: [] }
      : { status: 'not-measured', reason: 'migration-outcome-unknown' };
  return {
    mode: 'executed',
    strategy,
    restorePoint,
    pendingDetected: before.pending.length > 0,
    pendingFingerprint: beforeFingerprint,
    migrationsApplied,
    migrations,
    safety: effectiveSafety,
    maintenance,
    transition,
    mutationPossible: before.pending.length > 0 && !migrationsApplied,
  };
}

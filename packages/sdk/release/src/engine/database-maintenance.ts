import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type {
  AdapterMigrationSafety,
  DatabaseMaintenanceInspection,
  ReleaseDatabaseMaintenanceContext,
} from '../contract/database-adapters.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import type { ReleaseActivationAttempt } from '../managed-application/application-activation-attempt.ts';
import {
  type DatabaseMaintenanceEvidence,
  MigrationSafetyEvidenceSchema,
} from './database-evidence-schema.ts';
import { recoverBeforeMutation } from './database-maintenance-pre-mutation-recovery.ts';
import {
  admitMaintenanceProcesses,
  assertMaintenanceProcessesQuiesced,
  type MaintenanceProcessAdmission,
  quiesceMaintenanceProcesses,
} from './database-maintenance-processes.ts';
import {
  assertInspection,
  assertNoConflictingMaintenance,
  contextFor,
  type MaintenanceCapability,
  maintenancePath,
  maintenanceRank,
  normalizedInspection,
  operation,
  readDatabaseMaintenanceEvidence,
  updateEvidence,
  writeEvidence,
} from './database-maintenance-state.ts';
import { errorRecordText } from './error-record.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { markOutage, measureStageOperation } from './stage-operations.ts';

const BackupEvidenceSchema = z.object({
  id: z.string().min(1),
  digest: Sha256HexSchema,
});

/** Failures that stopped a window before it opened: nothing of the service or the database moved. */
const unopenedFailures = new WeakSet<object>();

/**
 * Whether the failure, or one it wraps, stopped a maintenance window before the window opened.
 * Such a release changed nothing, so it is classified as untouched and left for no operator. A
 * wrapped cause is read as the value it holds, never through a getter, which may throw.
 */
export function failedBeforeMaintenanceOpened(error: unknown): boolean {
  for (let cause = error, depth = 0; depth < 8; depth++) {
    if (typeof cause !== 'object' || cause === null) return false;
    if (unopenedFailures.has(cause)) return true;
    cause = Object.getOwnPropertyDescriptor(cause, 'cause')?.value;
  }
  return false;
}

/** A failure of work done before the window opens: it stopped nothing and opened nothing. */
function unopenedFailure(error: unknown): Error {
  const refusal = error instanceof Error ? error : new Error(String(error));
  unopenedFailures.add(refusal);
  return refusal;
}

/**
 * The record of the window this attempt works in, and what admission read of the processes it
 * stops. What stopping the predecessors needs is read before a window opens from a closed surface:
 * the candidate's bindings and the supervisor's own reading of the rows it will stop. It changes
 * nothing while production still serves, so a refusal costs no outage and leaves no window for
 * anyone to close: a record the attempt found keeps it as its failure, and a fresh one is not
 * written. A record left between its writing and its entry may stand for an open window, so its
 * processes are admitted inside the window (`undefined` here), where a refusal is recovered from.
 */
async function admittedWindow(input: {
  options: ReleaseOptions;
  activation?: ReleaseActivationAttempt;
  pendingMigrations: string[];
  compatibility: AdapterMigrationSafety[];
  maintenance: MaintenanceCapability;
  context: ReleaseDatabaseMaintenanceContext;
  admit: () => Promise<MaintenanceProcessAdmission | null>;
}): Promise<{
  evidence: DatabaseMaintenanceEvidence;
  admitted: MaintenanceProcessAdmission | null | undefined;
}> {
  const { maintenance, context } = input;
  const target = maintenancePath(input.options);
  const existing = await readDatabaseMaintenanceEvidence(input.options);
  const compatibility = z.array(MigrationSafetyEvidenceSchema).parse(input.compatibility);
  if (existing) {
    if (
      existing.capabilityId !== maintenance.id ||
      existing.processes.join('\0') !== context.processes.join('\0') ||
      existing.pendingMigrations.join('\0') !== input.pendingMigrations.join('\0') ||
      canonicalJson(existing.compatibility) !== canonicalJson(compatibility)
    ) {
      throw new Error('Database maintenance intent differs from the sealed release');
    }
    if (existing.status === 'manual-required') {
      throw new Error(
        `Database maintenance requires explicit recovery: ${existing.failure ?? 'unknown failure'}`,
      );
    }
    if (existing.status === 'exited') return { evidence: existing, admitted: null };
    if (existing.status !== 'recovered')
      return { evidence: existing, admitted: undefined };
  }
  /* The surface is read closed and the processes admitted before the record is written. */
  let initialInspection: DatabaseMaintenanceInspection;
  let admitted: MaintenanceProcessAdmission | null;
  try {
    initialInspection = normalizedInspection(await maintenance.inspect(context));
    assertInspection(context, initialInspection, 'inactive', 'any');
    admitted = await input.admit();
  } catch (error) {
    if (existing)
      await writeEvidence(
        target,
        updateEvidence(existing, { failure: errorRecordText(error) }),
      );
    throw unopenedFailure(error);
  }
  const now = new Date().toISOString();
  const opened: Pick<
    DatabaseMaintenanceEvidence,
    | 'status'
    | 'initialInspection'
    | 'lastInspection'
    | 'backup'
    | 'interruptionStartedAt'
    | 'interruptionFinishedAt'
    | 'interruptionMs'
    | 'mutationStartedAt'
    | 'recovery'
    | 'failure'
  > = {
    status: 'planned',
    initialInspection,
    lastInspection: initialInspection,
    backup: null,
    interruptionStartedAt: null,
    interruptionFinishedAt: null,
    interruptionMs: null,
    mutationStartedAt: null,
    recovery: 'none',
    failure: null,
  };
  const unopened: DatabaseMaintenanceEvidence = existing
    ? updateEvidence(existing, opened)
    : {
        ...opened,
        capabilityId: maintenance.id,
        processes: context.processes,
        pendingMigrations: input.pendingMigrations,
        compatibility,
        startedAt: now,
        updatedAt: now,
        operations: [],
      };
  return { evidence: await writeEvidence(target, unopened), admitted };
}

export async function prepareDatabaseMaintenance(input: {
  options: ReleaseOptions;
  activation?: ReleaseActivationAttempt;
  pendingMigrations: string[];
  compatibility: AdapterMigrationSafety[];
  /** The private snapshot the migration inspected with; the window opens on the same values. */
  privateEnvironment: PrivateRuntimeEnvironment;
}): Promise<DatabaseMaintenanceEvidence> {
  const maintenance = input.options.project.database?.maintenance;
  if (!maintenance) {
    throw new Error(
      'Migration requires maintenance, but database.maintenance is not configured',
    );
  }
  await assertNoConflictingMaintenance(input.options);
  const target = maintenancePath(input.options);
  let context: ReleaseDatabaseMaintenanceContext;
  try {
    context = contextFor(
      input.options,
      input.pendingMigrations,
      input.privateEnvironment,
    );
  } catch (error) {
    throw unopenedFailure(error);
  }
  const admit = () =>
    measureStageOperation('process-admission', () =>
      admitMaintenanceProcesses(input.options, input.activation),
    );
  const window = await admittedWindow({ ...input, maintenance, context, admit });
  let { evidence, admitted } = window;
  if (evidence.status === 'exited') return evidence;
  /* From here the window is open or opens: every step is one an operator watches through. */
  markOutage(true);

  if (maintenanceRank(evidence.status) >= maintenanceRank('migration-started')) {
    const resumed = evidence;
    return measureStageOperation('quiescence-proof', async () => {
      const inspection = normalizedInspection(await maintenance.inspect(context));
      assertInspection(context, inspection, 'active', 'stopped');
      await assertMaintenanceProcessesQuiesced(input.options, resumed, input.activation);
      return writeEvidence(
        target,
        updateEvidence(resumed, { lastInspection: inspection }),
      );
    });
  }

  try {
    if (maintenanceRank(evidence.status) < maintenanceRank('entered')) {
      const startedAt = new Date().toISOString();
      const planned = evidence;
      evidence = await measureStageOperation('maintenance-enter', async () => {
        let inspection = normalizedInspection(await maintenance.inspect(context));
        if (inspection.surface === 'inactive') {
          await maintenance.enter(context);
          inspection = normalizedInspection(await maintenance.inspect(context));
        }
        assertInspection(context, inspection, 'active', 'any');
        return writeEvidence(
          target,
          updateEvidence(planned, {
            status: 'entered',
            interruptionStartedAt:
              planned.interruptionStartedAt ?? new Date().toISOString(),
            lastInspection: inspection,
            recovery: 'none',
            failure: null,
            operations: operation(planned, 'enter', startedAt),
          }),
        );
      });
    } else {
      const inspection = normalizedInspection(await maintenance.inspect(context));
      assertInspection(context, inspection, 'active', 'any');
      evidence = await writeEvidence(
        target,
        updateEvidence(evidence, { lastInspection: inspection }),
      );
    }

    if (maintenanceRank(evidence.status) < maintenanceRank('quiesced')) {
      /* The surface and the processes as entering the window, or resuming it, just read them. */
      let inspection = evidence.lastInspection;
      const alreadyQuiesced = Object.values(inspection.processes).every(
        (status) => status === 'stopped',
      );
      if (alreadyQuiesced && input.options.project.processSupervisor.quiesceMaintenance)
        throw new Error(
          'Maintenance stopped predecessors have no completed quiescence proof',
        );
      if (admitted === undefined) admitted = await admit();
      const admission = admitted;
      let processQuiescence: DatabaseMaintenanceEvidence['processQuiescence'];
      const startedAt = new Date().toISOString();
      if (!alreadyQuiesced) {
        processQuiescence = await measureStageOperation('process-stop', () =>
          quiesceMaintenanceProcesses(
            input.options,
            () => maintenance.quiesce(context),
            admission,
            input.activation,
          ),
        );
        inspection = normalizedInspection(await maintenance.inspect(context));
      }
      assertInspection(context, inspection, 'active', 'stopped');
      evidence = await writeEvidence(
        target,
        updateEvidence(evidence, {
          status: 'quiesced',
          ...(processQuiescence ? { processQuiescence } : {}),
          lastInspection: inspection,
          operations: operation(evidence, 'quiesce', startedAt),
        }),
      );
    }

    if (maintenanceRank(evidence.status) < maintenanceRank('backup-created')) {
      const startedAt = new Date().toISOString();
      const backup = BackupEvidenceSchema.parse(
        await measureStageOperation('backup', () => maintenance.backup(context)),
      );
      evidence = await writeEvidence(
        target,
        updateEvidence(evidence, {
          status: 'backup-created',
          backup,
          operations: operation(evidence, 'backup', startedAt),
        }),
      );
    }
    if (!evidence.backup) {
      throw new Error('Database maintenance backup evidence is missing');
    }
    const backup = evidence.backup;
    if (maintenanceRank(evidence.status) < maintenanceRank('backup-verified')) {
      const startedAt = new Date().toISOString();
      await measureStageOperation('verify-backup', () =>
        maintenance.verifyBackup(context, backup),
      );
      evidence = await writeEvidence(
        target,
        updateEvidence(evidence, {
          status: 'backup-verified',
          operations: operation(evidence, 'verify-backup', startedAt),
        }),
      );
    }
    /* Proven once before any data changes; the migration checks again only if a restore point came between. */
    const verified = evidence;
    await measureStageOperation('quiescence-proof', () =>
      assertMaintenanceProcessesQuiesced(input.options, verified, input.activation),
    );
    return evidence;
  } catch (error) {
    return recoverBeforeMutation({ target, maintenance, context, evidence, error });
  }
}

async function advanceMaintenance(
  options: ReleaseOptions,
  status: 'migration-started' | 'migrated' | 'activated' | 'verified',
  id: DatabaseMaintenanceEvidence['operations'][number]['id'],
): Promise<DatabaseMaintenanceEvidence | null> {
  const target = maintenancePath(options);
  const evidence = await readDatabaseMaintenanceEvidence(options);
  if (!evidence) return null;
  if (evidence.status === 'manual-required') return evidence;
  if (maintenanceRank(evidence.status) >= maintenanceRank(status)) return evidence;
  return writeEvidence(
    target,
    updateEvidence(evidence, {
      status,
      mutationStartedAt:
        status === 'migration-started'
          ? (evidence.mutationStartedAt ?? new Date().toISOString())
          : evidence.mutationStartedAt,
      operations: operation(evidence, id),
    }),
  );
}

export function markDatabaseMaintenanceMigrationStarted(
  options: ReleaseOptions,
): Promise<DatabaseMaintenanceEvidence | null> {
  return advanceMaintenance(options, 'migration-started', 'migration-start');
}

export function markDatabaseMaintenanceMigrated(
  options: ReleaseOptions,
): Promise<DatabaseMaintenanceEvidence | null> {
  return advanceMaintenance(options, 'migrated', 'migrated');
}

export function markDatabaseMaintenanceActivated(
  options: ReleaseOptions,
): Promise<DatabaseMaintenanceEvidence | null> {
  return advanceMaintenance(options, 'activated', 'activated');
}

export async function exitDatabaseMaintenance(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<DatabaseMaintenanceEvidence | null> {
  const maintenance = options.project.database?.maintenance;
  let evidence = await readDatabaseMaintenanceEvidence(options);
  if (!evidence || evidence.status === 'exited') return evidence;
  if (evidence.status === 'manual-required')
    throw new Error('Database maintenance exit requires explicit post-mutation recovery');
  if (evidence.verification?.sha !== options.sha)
    throw new Error(
      'Database maintenance exit requires protected verification for this SHA',
    );
  evidence = await advanceMaintenance(options, 'verified', 'verified');
  if (!evidence) throw new Error('Database maintenance evidence disappeared before exit');
  if (!maintenance) throw new Error('Database maintenance capability disappeared');
  const context = contextFor(options, evidence.pendingMigrations, privateEnvironment);
  const exitStartedAt = new Date().toISOString();
  const inspection = await measureStageOperation('maintenance-exit', async () => {
    let inspected = normalizedInspection(await maintenance.inspect(context));
    assertInspection(context, inspected, inspected.surface, 'running');
    if (inspected.surface === 'active') {
      await maintenance.exit(context);
      inspected = normalizedInspection(await maintenance.inspect(context));
    }
    assertInspection(context, inspected, 'inactive', 'running');
    return inspected;
  });
  markOutage(false);
  const finishedAt = new Date();
  const startedAt = evidence.interruptionStartedAt
    ? new Date(evidence.interruptionStartedAt)
    : null;
  evidence = updateEvidence(evidence, {
    status: 'exited',
    interruptionFinishedAt: finishedAt.toISOString(),
    interruptionMs: startedAt
      ? Math.max(0, finishedAt.getTime() - startedAt.getTime())
      : null,
    lastInspection: inspection,
    operations: operation(evidence, 'exit', exitStartedAt),
  });
  return writeEvidence(maintenancePath(options), evidence);
}

export async function requireManualDatabaseRecovery(
  options: ReleaseOptions,
  failure: unknown,
): Promise<DatabaseMaintenanceEvidence | null> {
  const evidence = await readDatabaseMaintenanceEvidence(options);
  /*
   * An ended maintenance stays as it ended, and one already left for an operator keeps the
   * failure that left it there: the outer error that reaches here only wraps it.
   */
  if (
    !evidence ||
    evidence.status === 'exited' ||
    evidence.status === 'recovered' ||
    evidence.status === 'manual-required'
  )
    return evidence;
  return writeEvidence(
    maintenancePath(options),
    updateEvidence(evidence, {
      status: 'manual-required',
      recovery: 'manual-required',
      failure: errorRecordText(failure),
      operations: operation(evidence, 'manual-required'),
    }),
  );
}

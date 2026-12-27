import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type {
  DatabaseMaintenanceInspection,
  ReleaseDatabaseMaintenanceContext,
} from '../contract/database-adapters.ts';
import { ProcessMaintenanceQuiescenceFailure } from '../process/process-maintenance-quiescence-failure.ts';
import type { DatabaseMaintenanceEvidence } from './database-evidence-schema.ts';
import {
  type MaintenanceCapability,
  normalizedInspection,
  operation,
  updateEvidence,
  writeEvidence,
} from './database-maintenance-state.ts';
import { errorRecordText } from './error-record.ts';
import { markOutage, measureStageOperation } from './stage-operations.ts';

/**
 * A window that failed before its migration: the product restores the surface and the processes
 * as they were found, and the record says it is closed — or, when that cannot be proven, or the
 * predecessors' resources are not proven released, that an operator closes it. The restoring is a
 * step of the window (`recover-before-mutation`), so the operator sees what the outage still waits
 * for after the step that failed, and the steps after it are no longer the outage's.
 */
export async function recoverBeforeMutation(input: {
  target: string;
  maintenance: MaintenanceCapability;
  context: ReleaseDatabaseMaintenanceContext;
  evidence: DatabaseMaintenanceEvidence;
  error: unknown;
}): Promise<never> {
  const { target, maintenance, context, error } = input;
  let evidence = input.evidence;
  if (error instanceof ProcessMaintenanceQuiescenceFailure) {
    evidence = await writeEvidence(
      target,
      updateEvidence(evidence, {
        processQuiescenceFailure: {
          recoveryAllowed: error.recoveryAllowed,
          stops: error.stops,
          resourceClosures: error.resourceClosures,
        },
      }),
    );
    if (!error.recoveryAllowed) {
      await writeEvidence(
        target,
        updateEvidence(evidence, {
          status: 'manual-required',
          recovery: 'manual-required',
          failure: `${error.name}: native predecessor resources are not proven released`,
          operations: operation(evidence, 'manual-required'),
        }),
      );
      throw error;
    }
  }
  const initial = evidence.initialInspection;
  let recoveryError: unknown = null;
  let inspection: DatabaseMaintenanceInspection | null = null;
  try {
    inspection = await measureStageOperation('recover-before-mutation', async () => {
      await maintenance.recoverBeforeMutation(context, initial);
      const restored = normalizedInspection(await maintenance.inspect(context));
      if (canonicalJson(restored) !== canonicalJson(initial))
        throw new Error('Pre-mutation recovery did not restore the initial inspection');
      return restored;
    });
  } catch (caughtRecoveryError) {
    recoveryError = caughtRecoveryError;
  }
  if (recoveryError === null && inspection !== null) {
    markOutage(false);
    await writeEvidence(
      target,
      updateEvidence(evidence, {
        status: 'recovered',
        lastInspection: inspection,
        backup: null,
        interruptionStartedAt: null,
        interruptionFinishedAt: null,
        interruptionMs: null,
        recovery: 'restored-before-mutation',
        failure: errorRecordText(error),
        operations: operation(evidence, 'recover-before-mutation'),
      }),
    );
    throw error;
  }
  await writeEvidence(
    target,
    updateEvidence(evidence, {
      status: 'manual-required',
      recovery: 'manual-required',
      failure: errorRecordText(recoveryError),
      operations: operation(evidence, 'manual-required'),
    }),
  );
  throw new AggregateError(
    [error, recoveryError],
    'Database maintenance failed and pre-mutation recovery could not be proven',
    { cause: error },
  );
}

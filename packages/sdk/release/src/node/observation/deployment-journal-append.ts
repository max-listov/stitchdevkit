import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import {
  deploymentJournalRegression,
  type ObservationJournalRegression,
} from './journal-regression.ts';
import type {
  ObservationEventInput,
  ObservationJournalRecord,
} from './observation-event-input.ts';
import { appendObservationEventOutcome } from './observation-journal.ts';
import { registerNodeReleaseObservationSource } from './release-exporter.ts';

/** How the node's lane took the deployment: registered now, already known, held by another root, or not a node at all. */
export type DeploymentJournalRegistration =
  | Awaited<ReturnType<typeof registerNodeReleaseObservationSource>>
  | 'not-a-node';

export type DeploymentJournalAppend =
  | {
      status: 'appended' | 'replayed';
      record: ObservationJournalRecord;
      registration: DeploymentJournalRegistration;
    }
  | {
      status: 'journal-regressed';
      regression: ObservationJournalRegression;
      registration: DeploymentJournalRegistration;
    };

/**
 * Write one event into a deployment's release journal from outside a release the engine runs.
 *
 * Two writers do this — the launcher's guardian, for a run the engine never admitted, and the
 * operator, for a release refused before its launcher was invoked — and both owe the node the
 * same three steps in the same order, so the order exists here once:
 *
 * 1. Ask whether the node read this journal further than it now reaches. Written into such a
 *    journal, the event would carry it back to the node's cursor: the owner's reseal would find
 *    nothing lost and the node would never read the new journal's first records. Asked before
 *    registering, so the answer is about the index as the writer found it.
 * 2. Register the deployment's source, so an observer learns of the journal even when this is
 *    the first record it will ever hold.
 * 3. Append, unless step 1 said not to. A registration that fails does not stop the append —
 *    the record is the evidence and the lane only lists it — and the failure is raised after.
 *
 * `stateRoot` is the node's observation lane; null means the machine is not a node, and the
 * journal is written without a lane to list it in, as the engine does on such a machine.
 */
export async function appendDeploymentJournalEvent(input: {
  runtimeRoot: string;
  identity: ReleaseObservationIdentity;
  stateRoot: string | null;
  event: ObservationEventInput;
}): Promise<DeploymentJournalAppend> {
  const regression = input.stateRoot
    ? await deploymentJournalRegression({
        stateRoot: input.stateRoot,
        identity: input.identity,
        runtimeRoot: input.runtimeRoot,
      })
    : null;
  let registration: DeploymentJournalRegistration = 'not-a-node';
  let appended: { record: ObservationJournalRecord; created: boolean } | null = null;
  try {
    if (input.stateRoot)
      registration = await registerNodeReleaseObservationSource({
        identity: input.identity,
        runtimeRoot: input.runtimeRoot,
        stateRoot: input.stateRoot,
      });
  } finally {
    if (!regression)
      appended = await appendObservationEventOutcome(input.runtimeRoot, input.event);
  }
  if (regression) return { status: 'journal-regressed', regression, registration };
  if (!appended) throw new Error('deployment-journal-append-unwritten');
  return {
    status: appended.created ? 'appended' : 'replayed',
    record: appended.record,
    registration,
  };
}

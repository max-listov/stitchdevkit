import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { observationJournalRegression } from './journal-regression-read.ts';
import { entryNames, roots } from './observation-journal-layout.ts';
import { identityKey } from './release-identity.ts';
import { appendControl } from './release-records.ts';
import { readState, withObservationIndexLock, writeState } from './release-state.ts';
import type { IndexState } from './release-state-schema.ts';
import {
  deploymentRetireCommand,
  removedOutsideRetirement,
} from './retirement-resolution.ts';

type ObservationJournalResealResult =
  | {
      /** `would-reseal` when asked for a preview: the same answer, and nothing written. */
      status: 'resealed' | 'would-reseal';
      identity: ReleaseObservationIdentity;
      sealedThrough: string;
      firstAvailableOwnerCursor: string | null;
    }
  | {
      status: 'refused';
      reason:
        | 'source-unknown'
        | 'source-not-followed'
        | 'journal-intact'
        | 'deployment-removed';
      detail: string;
    };

/**
 * The owner's way past a journal that went back: the lost part is sealed by a `gap` boundary the
 * consumers read — `source-record-missing`, naming where the new journal starts — and the node
 * follows the journal at the root from its beginning. Nothing is retired: the deployment keeps
 * releasing under its name. A journal that did not go back is refused, so the command cannot hide
 * records the node has not read yet.
 */
export async function resealObservationJournal(input: {
  stateRoot: string;
  /** The node's catalog; a deployment gone from it and from its root is retired, not resealed. */
  catalogFile: string;
  identity: ReleaseObservationIdentity;
  /** Answer what the reseal would do and write nothing. */
  dryRun?: boolean;
}): Promise<ObservationJournalResealResult> {
  return withObservationIndexLock(input.stateRoot, async () => {
    const { state } = await readState(input.stateRoot);
    const checkpoint: IndexState['checkpoints'][string] | undefined =
      state.checkpoints[identityKey(input.identity)];
    if (!checkpoint)
      return {
        status: 'refused',
        reason: 'source-unknown',
        detail: `this node follows no journal of ${input.identity.projectId}/${input.identity.deploymentId}/${input.identity.environment}`,
      };
    if (!checkpoint.active && !checkpoint.accepted)
      return {
        status: 'refused',
        reason: 'source-not-followed',
        detail: `this node no longer follows the journal of ${input.identity.projectId}/${input.identity.deploymentId}/${input.identity.environment}: the deployment was retired, and there is nothing to reseal`,
      };
    if (
      await removedOutsideRetirement({
        catalogFile: input.catalogFile,
        identity: input.identity,
        runtimeRoot: checkpoint.runtimeRoot,
        ownerCursor: checkpoint.ownerCursor,
      })
    )
      return {
        status: 'refused',
        reason: 'deployment-removed',
        detail: `the catalog no longer holds this deployment and ${checkpoint.runtimeRoot} is gone, so no journal will come back to follow; retire it instead (preview with --dry-run): ${deploymentRetireCommand(input.identity, 'runtime-root-removed')}`,
      };
    const regression = await observationJournalRegression(checkpoint);
    if (!regression)
      return {
        status: 'refused',
        reason: 'journal-intact',
        detail: `the journal at ${checkpoint.runtimeRoot} reaches past ${checkpoint.ownerCursor ?? 'its start'}, which the node read; nothing was lost`,
      };
    const first = (await entryNames(roots(checkpoint.runtimeRoot).entries)).at(0);
    const firstAvailableOwnerCursor = first ? first.slice(0, -'.json'.length) : null;
    if (input.dryRun)
      return {
        status: 'would-reseal',
        identity: input.identity,
        sealedThrough: regression.read,
        firstAvailableOwnerCursor,
      };
    appendControl(state, {
      status: 'gap',
      identity: input.identity,
      reason: 'source-record-missing',
      firstAvailableOwnerCursor,
    });
    checkpoint.ownerCursor = null;
    await writeState(input.stateRoot, state);
    return {
      status: 'resealed',
      identity: input.identity,
      sealedThrough: regression.read,
      firstAvailableOwnerCursor,
    };
  });
}

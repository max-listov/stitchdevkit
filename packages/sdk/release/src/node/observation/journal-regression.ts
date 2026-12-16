import path from 'node:path';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import {
  discardedThrough,
  entryNames,
  journalHeadCursor,
  roots,
  sequenceOf,
} from './observation-journal-layout.ts';
import { identityKey } from './release-identity.ts';
import { appendControl } from './release-records.ts';
import { readState, withObservationIndexLock, writeState } from './release-state.ts';
import type { IndexState } from './release-state-schema.ts';
import {
  deploymentRetireCommand,
  removedOutsideRetirement,
} from './retirement-resolution.ts';

/** The last cursor a journal holds, counting what retention discarded; null for no journal at all. */
async function observationJournalHead(runtimeRoot: string): Promise<string | null> {
  const layout = roots(path.resolve(runtimeRoot));
  const [names, discarded] = await Promise.all([
    entryNames(layout.entries),
    discardedThrough(layout),
  ]);
  return journalHeadCursor(names, discarded);
}

/** The node read a journal further than the journal at its root now reaches. */
export interface ObservationJournalRegression {
  /** How far the node read the deployment's journal. */
  read: string;
  /** How far the journal at the root reaches now; null when there is none. */
  head: string | null;
}

/**
 * Whether the journal at a source's root is behind what the node read of it: removed, or removed
 * and begun again under the same name. Read further, such a journal would hand the node only the
 * records after its old cursor and lose the ones before it without a word.
 */
export async function observationJournalRegression(checkpoint: {
  ownerCursor: string | null;
  runtimeRoot: string;
}): Promise<ObservationJournalRegression | null> {
  if (checkpoint.ownerCursor === null) return null;
  const head = await observationJournalHead(checkpoint.runtimeRoot);
  if (head !== null && sequenceOf(head) >= sequenceOf(checkpoint.ownerCursor))
    return null;
  return { read: checkpoint.ownerCursor, head };
}

/** The node command that seals what a deployment's journal lost and follows its new one. */
export function observationJournalResealCommand(
  identity: ReleaseObservationIdentity,
): string {
  return `observation-journal-reseal --project ${identity.projectId} --deployment ${identity.deploymentId} --environment ${identity.environment}`;
}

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

/**
 * Refuse a release whose deployment's journal went back behind what the node read of it, before
 * the release writes its first record there: the record would begin a journal whose early records
 * the node would never read, and the deployment's history would stop on the node without a word.
 * The refusal names the owner's command that seals the loss.
 */
export async function assertObservationJournalFollowed(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
}): Promise<void> {
  const regression = await deploymentJournalRegression(input);
  if (!regression) return;
  throw new Error(observationJournalRegressionRefusal({ ...input, regression }));
}

/** The words of that refusal, for every writer that declines to write into such a journal. */
export function observationJournalRegressionRefusal(input: {
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  regression: ObservationJournalRegression;
}): string {
  const { identity, regression } = input;
  return `node-observation-journal-regressed: this node read the release journal of ${identity.projectId}/${identity.deploymentId}/${identity.environment} through ${regression.read}, and ${path.resolve(input.runtimeRoot)} holds ${regression.head === null ? 'no journal' : `one only through ${regression.head}`}: the root was removed, or removed and made again. Seal the loss on the node, then release again: ${observationJournalResealCommand(identity)}`;
}

/**
 * Whether the journal of a deployment at `runtimeRoot` went back behind what the node read of it.
 * Whoever writes into that journal asks first: a record written there begins a journal the node
 * would read only past its old cursor, and hides the regression the owner's reseal looks for.
 */
export async function deploymentJournalRegression(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
}): Promise<ObservationJournalRegression | null> {
  /*
   * The node's index is read only to learn whether the journal went back. One that cannot be read
   * answers nothing, and the writer goes on: its records reach the node as they always do, and
   * observation failures never change what a release does.
   */
  let state: IndexState;
  try {
    ({ state } = await readState(input.stateRoot));
  } catch {
    // tolerates: an index that cannot be read; the writer is not the place its reading fails.
    return null;
  }
  const checkpoint = state.checkpoints[identityKey(input.identity)];
  if (!checkpoint || checkpoint.runtimeRoot !== path.resolve(input.runtimeRoot))
    return null;
  return observationJournalRegression(checkpoint);
}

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
import { readState } from './release-state.ts';
import type { IndexState } from './release-state-schema.ts';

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

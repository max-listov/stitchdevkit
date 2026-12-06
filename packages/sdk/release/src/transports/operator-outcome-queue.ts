import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  canonicalDigest,
  isMissing,
  mkdirExactMode,
  UtcInstantSchema,
} from '../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { OPERATOR_OUTCOMES_PER_DELIVERY } from '../node/observation/operator-outcome-record.ts';
import { releaseProgressDirectory } from '../progress/progress-location.ts';
import {
  type ReleaseLifecycleEvent,
  ReleaseLifecycleEventSchema,
} from '../release/lifecycle-events-contract.ts';
import { sameReleaseIdentity } from '../release/sealed-identity.ts';

/** Outcomes a checkout keeps undelivered; the oldest beyond it is dropped and named. */
export const OPERATOR_OUTCOMES_RETAINED = OPERATOR_OUTCOMES_PER_DELIVERY;

const PendingOperatorOutcomeSchema = z.strictObject({
  schema: z.literal('release-operator-outcome-pending/v1'),
  queuedAt: UtcInstantSchema,
  event: ReleaseLifecycleEventSchema,
});

/** One outcome this checkout owes its deployment's journal, and the file that holds it. */
export interface PendingOperatorOutcome {
  file: string;
  queuedAt: string;
  event: ReleaseLifecycleEvent;
}

/**
 * The directory of a checkout's undelivered outcomes: beside its progress streams, inside its git
 * directory, where no release snapshot, artifact staging or ignore rule reaches.
 */
export async function operatorOutcomeQueueDirectory(
  projectRoot: string,
): Promise<string> {
  return path.join(
    path.dirname(await releaseProgressDirectory(projectRoot)),
    'release-observation-pending',
  );
}

/**
 * One file per record, named by the record's identity: queueing the same outcome again replaces
 * it with the same bytes, and two outcomes never share a file.
 */
function fileOf(directory: string, event: ReleaseLifecycleEvent): string {
  return path.join(directory, `${canonicalDigest(event.eventId).slice(0, 32)}.json`);
}

/**
 * Keep an outcome until the node's journal holds it. Written before anything goes over the
 * network, so a run that loses the node — or its own process — leaves the outcome for the next
 * one. Returns the outcomes dropped to keep the queue bounded, oldest first, for the caller to
 * name: a dropped outcome is a hole in the deployment's history, and a hole nobody mentioned is
 * the thing this queue exists to prevent.
 */
export async function queueOperatorOutcome(input: {
  directory: string;
  event: ReleaseLifecycleEvent;
  now?: () => Date;
  retained?: number;
}): Promise<PendingOperatorOutcome[]> {
  await mkdirExactMode(input.directory, { mode: 0o750, recursive: true });
  const queuedAt = (input.now ?? (() => new Date()))().toISOString();
  await writeFileAtomic(
    fileOf(input.directory, input.event),
    `${JSON.stringify(
      PendingOperatorOutcomeSchema.parse({
        schema: 'release-operator-outcome-pending/v1',
        queuedAt,
        event: input.event,
      }),
    )}\n`,
    { mode: 0o640 },
  );
  const pending = await readPendingOperatorOutcomes(input.directory);
  const dropped = pending.slice(
    0,
    Math.max(0, pending.length - (input.retained ?? OPERATOR_OUTCOMES_RETAINED)),
  );
  for (const outcome of dropped) await rm(outcome.file, { force: true });
  return dropped;
}

/** Every undelivered outcome of the checkout, oldest first; with an identity, only that deployment's. */
export async function readPendingOperatorOutcomes(
  directory: string,
  identity?: ReleaseObservationIdentity,
): Promise<PendingOperatorOutcome[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const pending: PendingOperatorOutcome[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    const file = path.join(directory, name);
    const record = PendingOperatorOutcomeSchema.parse(
      JSON.parse(await readFile(file, 'utf8')),
    );
    if (identity && !sameReleaseIdentity(record.event.observation, identity)) continue;
    pending.push({ file, queuedAt: record.queuedAt, event: record.event });
  }
  return pending.sort(
    (left, right) =>
      left.event.occurredAt.localeCompare(right.event.occurredAt) ||
      left.queuedAt.localeCompare(right.queuedAt),
  );
}

/** The node's journal holds it, or will never take it: either way the checkout no longer owes it. */
export async function forgetOperatorOutcome(
  outcome: PendingOperatorOutcome,
): Promise<void> {
  await rm(outcome.file, { force: true });
}

import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { ProductPublicationSchema } from '../../product/product-release-contract.ts';
import {
  ReleaseContentSchema,
  sourceNotCaptured,
} from '../../release/content-contract.ts';
import { ReleaseIntentEvidenceSchema } from '../../release/intent-evidence.ts';
import type { NodeReleaseObservationEvent } from '../observation/release-contract.ts';
import { NodeReleaseObservationCursorSchema } from '../read/read-cursors.ts';

/**
 * States a run does not come back from.
 *
 * Everything else is a run still in flight, and the distinction is the whole
 * question a reader asks: a stage that has been quiet for six minutes and a
 * publisher that died in it look identical from outside, and only the node
 * knows which one it is holding.
 */
const TERMINAL_RELEASE_STATES: ReadonlySet<string> = new Set([
  'verified',
  'failed',
  'rejected',
  'no-op',
  'abandoned',
]);

export const NodeReleaseRunSchema = z.strictObject({
  releaseContent: ReleaseContentSchema.optional(),
  releaseIntent: ReleaseIntentEvidenceSchema.optional(),
  productRelease: ProductPublicationSchema.optional(),
  identity: ReleaseObservationIdentitySchema,
  sha: GitShaSchema,
  invocationId: z.string().min(1),
  attemptId: z.uuid().nullable(),
  /** The latest lifecycle state this node recorded for the run. */
  state: z.string().min(1),
  /** Where it is, and out of how many the run said it would take. */
  stage: z.string().nullable(),
  ordinal: z.number().int().nonnegative(),
  plannedStages: z.number().int().nonnegative().nullable(),
  startedAt: UtcInstantSchema,
  lastEventAt: UtcInstantSchema,
  /** True when `state` is one a run does not come back from. */
  terminal: z.boolean(),
  /** Whether a `release.verified` event was recorded, which is separate. */
  verified: z.boolean(),
  events: z.number().int().positive(),
  /**
   * The cursor of this run's last event.
   *
   * This is what makes a consumer's summary diffable against the node's: a
   * reader that believes a run is still in flight can say which cursor it
   * stopped at, and the node can say which cursor closed it.
   */
  lastCursor: NodeReleaseObservationCursorSchema,
});
export type NodeReleaseRun = z.infer<typeof NodeReleaseRunSchema>;

function runKey(event: NodeReleaseObservationEvent): string {
  return [
    event.identity.projectId,
    event.identity.deploymentId,
    event.identity.environment,
    event.invocationId,
    event.attemptId ?? '-',
  ].join('\0');
}

/**
 * What this node believes about the runs in its own lane.
 *
 * The publication lane got this and the deployment lane — the older of the two
 * — never did, so a consumer asking "is this run finished?" had to fold the raw
 * events itself. Two folds of one journal are two answers to one question, and
 * they diverge exactly where it matters: a page showed a run stopped at stage
 * two of nine with a timer past forty minutes while the node held all twelve of
 * its events, the last of them terminal. Nobody could diff the two, because one
 * side had no answer to diff against.
 *
 * The fold is deliberately dumb: last state wins, because the lane is ordered
 * and append-only, and a run that reports `running` after `verified` would be a
 * defect worth seeing rather than smoothing over.
 */
export function foldNodeReleaseRuns(
  events: readonly NodeReleaseObservationEvent[],
): NodeReleaseRun[] {
  const runs = new Map<string, NodeReleaseRun>();
  for (const event of events) {
    if (event.event.eventType === 'application.stop-ready/v1') continue;
    const key = runKey(event);
    const previous = runs.get(key);
    const lifecycle =
      event.event.eventType === 'release.lifecycle/v1' ? event.event.payload : null;
    const verified = previous?.verified === true || lifecycle === null;
    const state = lifecycle?.state ?? previous?.state ?? 'verified';
    const payload = event.event.payload;
    const productRelease =
      ('productRelease' in payload ? payload.productRelease : undefined) ??
      previous?.productRelease;
    runs.set(
      key,
      NodeReleaseRunSchema.parse({
        releaseContent:
          ('releaseContent' in payload ? payload.releaseContent : undefined) ??
          previous?.releaseContent ??
          sourceNotCaptured(),
        releaseIntent: ('releaseIntent' in payload ? payload.releaseIntent : undefined) ??
          previous?.releaseIntent ?? { status: 'not-provided' },
        ...(productRelease ? { productRelease } : {}),
        identity: event.identity,
        sha: event.sha,
        invocationId: event.invocationId,
        attemptId: event.attemptId,
        state,
        stage: lifecycle?.productionStage ?? previous?.stage ?? null,
        ordinal: lifecycle?.transitionOrdinal ?? previous?.ordinal ?? 0,
        plannedStages:
          lifecycle?.plannedStages?.length ?? previous?.plannedStages ?? null,
        startedAt: previous?.startedAt ?? event.event.occurredAt,
        lastEventAt: event.event.occurredAt,
        terminal: TERMINAL_RELEASE_STATES.has(state),
        verified,
        events: (previous?.events ?? 0) + 1,
        lastCursor: event.cursor,
      }),
    );
  }
  return [...runs.values()].sort((left, right) =>
    right.lastEventAt.localeCompare(left.lastEventAt),
  );
}

/** One line a person can compare with what their own page is showing. */
export function describeNodeReleaseRun(run: NodeReleaseRun): string {
  const mark = run.terminal ? (run.state === 'verified' ? '✓' : '✗') : '→';
  const progress =
    run.plannedStages === null ? `${run.ordinal}` : `${run.ordinal}/${run.plannedStages}`;
  return (
    `${mark} ${run.identity.projectId}/${run.identity.deploymentId}/${run.identity.environment} ` +
    `${run.sha.slice(0, 12)} ${run.state} at ${run.stage ?? 'unknown'} (${progress}) ` +
    `· ${run.events} event(s) · last ${run.lastEventAt} · ${run.lastCursor}`
  );
}

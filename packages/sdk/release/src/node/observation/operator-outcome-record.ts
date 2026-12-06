import { z } from 'zod';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../../contract/observation.ts';
import { ReleaseLifecycleEventSchema } from '../../release/lifecycle-events-contract.ts';
import { sameReleaseIdentity } from '../../release/sealed-identity.ts';
import { appendDeploymentJournalEvent } from './deployment-journal-append.ts';
import { observationJournalRegressionRefusal } from './journal-regression.ts';

/** Outcomes one delivery carries at most: the operator's queue never holds more. */
export const OPERATOR_OUTCOMES_PER_DELIVERY = 50;

/** What the operator hands the node: the lifecycle records of releases the node never saw. */
export const OperatorOutcomeDeliverySchema = z.strictObject({
  schema: z.literal('release-operator-outcomes/v1'),
  events: z.array(z.unknown()).min(1).max(OPERATOR_OUTCOMES_PER_DELIVERY),
});
export type OperatorOutcomeDelivery = z.infer<typeof OperatorOutcomeDeliverySchema>;

const EventIdSchema = z.string().min(1).max(200);

const OperatorOutcomeRecordedSchema = z.discriminatedUnion('status', [
  /** Written now, or found already written with the same body; `cursor` is where it is. */
  z.strictObject({
    eventId: EventIdSchema,
    status: z.enum(['appended', 'replayed']),
    cursor: z.string().regex(/^v1-[0-9]{20}$/),
  }),
  /** Not written: the journal went back behind what the node read; the detail names the reseal. */
  z.strictObject({
    eventId: EventIdSchema,
    status: z.literal('journal-regressed'),
    detail: z.string().min(1),
  }),
  /** Not written: not an operator outcome of this deployment, so the node does not take it. */
  z.strictObject({
    eventId: EventIdSchema.nullable(),
    status: z.literal('refused'),
    detail: z.string().min(1),
  }),
]);
export type OperatorOutcomeRecorded = z.infer<typeof OperatorOutcomeRecordedSchema>;

/** The node's answer, one entry per event in the order they were delivered. */
export const OperatorOutcomeRecordAnswerSchema = z.strictObject({
  schema: z.literal('release-operator-outcome-record/v1'),
  outcomes: z.array(OperatorOutcomeRecordedSchema),
});
export type OperatorOutcomeRecordAnswer = z.infer<
  typeof OperatorOutcomeRecordAnswerSchema
>;

/**
 * Write the operator's outcomes into this deployment's release journal.
 *
 * The node takes only what it can stand behind: a lifecycle record of the operator's phase, with
 * no attempt, carrying the operator's outcome, of the deployment this runner was built for. Each
 * record is written by the one rule every writer outside the engine follows
 * (`appendDeploymentJournalEvent`), so a journal that went back is not written into here either.
 * The answer is per record, because one refused record is no reason to lose the others.
 */
export async function recordOperatorOutcomes(input: {
  runtimeRoot: string;
  /** The deployment this runner's project names; null when it names none. */
  identity: ReleaseObservationIdentity | null;
  /** This node's observation lane; null on a machine that is not a node. */
  stateRoot: string | null;
  delivery: unknown;
}): Promise<OperatorOutcomeRecordAnswer> {
  const delivery = OperatorOutcomeDeliverySchema.parse(input.delivery);
  const identity = input.identity
    ? ReleaseObservationIdentitySchema.parse(input.identity)
    : null;
  const outcomes: OperatorOutcomeRecorded[] = [];
  for (const raw of delivery.events) {
    const parsed = ReleaseLifecycleEventSchema.safeParse(raw);
    if (!parsed.success) {
      outcomes.push({
        eventId: null,
        status: 'refused',
        detail: `operator-outcome-unreadable: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      continue;
    }
    const event = parsed.data;
    if (!identity) {
      outcomes.push({
        eventId: event.eventId,
        status: 'refused',
        detail:
          'operator-outcome-unobserved: this deployment declares no observation identity',
      });
      continue;
    }
    const refusal = !sameReleaseIdentity(event.observation, identity)
      ? `operator-outcome-identity-differs: the record names ${event.observation.projectId}/${event.observation.deploymentId}/${event.observation.environment}`
      : event.payload.phase !== 'operator' ||
          event.attemptId !== null ||
          !event.payload.operatorOutcome
        ? 'operator-outcome-not-operator: only an operator transition without an attempt is taken from the operator'
        : null;
    if (refusal) {
      outcomes.push({ eventId: event.eventId, status: 'refused', detail: refusal });
      continue;
    }
    const appended = await appendDeploymentJournalEvent({
      runtimeRoot: input.runtimeRoot,
      identity,
      stateRoot: input.stateRoot,
      event,
    });
    outcomes.push(
      appended.status === 'journal-regressed'
        ? {
            eventId: event.eventId,
            status: 'journal-regressed',
            detail: observationJournalRegressionRefusal({
              identity,
              runtimeRoot: input.runtimeRoot,
              regression: appended.regression,
            }),
          }
        : {
            eventId: event.eventId,
            status: appended.status,
            cursor: appended.record.cursor,
          },
    );
  }
  return OperatorOutcomeRecordAnswerSchema.parse({
    schema: 'release-operator-outcome-record/v1',
    outcomes,
  });
}

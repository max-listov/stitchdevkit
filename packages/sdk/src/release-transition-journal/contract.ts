import { z } from 'zod';
import type { ReleaseTransition } from '../release-transition.ts';
import {
  type ReleaseCard,
  type ReleaseCardPresentation,
  ReleaseCardSchema,
  ReleaseIncidentSchema,
} from '../release-transition-card/contract.ts';
import { UtcInstantSchema } from '../wire-primitives.ts';

/** The deployment a journal belongs to; one file never serves two. */
export const ReleaseCardJournalScopeSchema = z.strictObject({
  projectId: z.string().min(1).max(128),
  deploymentId: z.string().min(1).max(128),
  environment: z.string().min(1).max(128),
});
export type ReleaseCardJournalScope = z.infer<typeof ReleaseCardJournalScopeSchema>;

const JournalEntrySchema = z.strictObject({
  key: z.string().min(1).max(512),
  card: ReleaseCardSchema,
});

/**
 * What must outlive a restart: the open release incident, the time of the newest terminal event
 * that counted, and the card each invocation/outcome was given. The application's store is given
 * this schema, so a file written by anything else is refused by the store itself.
 */
export const ReleaseCardJournalStateSchema = z.strictObject({
  schema: z.literal('release-card-journal/v1'),
  scope: ReleaseCardJournalScopeSchema,
  latestAt: UtcInstantSchema.nullable(),
  incident: ReleaseIncidentSchema.nullable(),
  entries: z.array(JournalEntrySchema),
});
export type ReleaseCardJournalState = z.infer<typeof ReleaseCardJournalStateSchema>;

/**
 * The atomic store the journal writes through, by shape: `update` owns the read/modify/write
 * critical section. An application passes the state store it already uses for its own small
 * state machines; the journal imports no storage and no application framework.
 */
export interface ReleaseCardJournalStore {
  read(): Promise<ReleaseCardJournalState | null>;
  update<TResult>(
    transition: (
      current: ReleaseCardJournalState | null,
    ) =>
      | { state: ReleaseCardJournalState; result: TResult }
      | Promise<{ state: ReleaseCardJournalState; result: TResult }>,
  ): Promise<TResult>;
}

export interface ReleaseCardJournalConfig {
  store: ReleaseCardJournalStore;
  scope: ReleaseCardJournalScope;
  presentation: ReleaseCardPresentation;
  /** Cards kept for replay; at least the replay window of whatever delivers transitions. */
  retain?: number;
}

export interface ReleaseCardJournalAcceptance {
  /** Stable for one invocation/outcome of this deployment: the delivery's deduplication key. */
  key: string;
  /** The card chosen when the transition was first accepted, unchanged on every replay. */
  card: ReleaseCard;
  replayed: boolean;
}

export interface ReleaseCardJournal {
  accept(transition: ReleaseTransition): Promise<ReleaseCardJournalAcceptance>;
  /** `null` until the first transition is accepted. */
  state(): Promise<ReleaseCardJournalState | null>;
}

import { z } from 'zod';
import {
  type ReleaseTransition,
  ReleaseTransitionSchema,
} from '../release-transition.ts';
import { ReleaseCardPresentationSchema } from '../release-transition-card/contract.ts';
import {
  describeReleaseTransition,
  resolvesReleaseIncident,
} from '../release-transition-card/describe.ts';
import {
  type ReleaseCardJournal,
  type ReleaseCardJournalAcceptance,
  type ReleaseCardJournalConfig,
  type ReleaseCardJournalScope,
  ReleaseCardJournalScopeSchema,
  type ReleaseCardJournalState,
} from './contract.ts';

/** One invocation/outcome of one deployment, as a key any channel can deduplicate on. */
async function cardKey(
  scope: ReleaseCardJournalScope,
  transition: ReleaseTransition,
): Promise<string> {
  const identity = JSON.stringify([
    scope.projectId,
    scope.deploymentId,
    scope.environment,
    transition.invocationId,
    transition.outcome,
  ]);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(identity),
  );
  return `release:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function journalState(
  current: ReleaseCardJournalState | null,
  scope: ReleaseCardJournalScope,
): ReleaseCardJournalState {
  if (
    current &&
    (current.scope.projectId !== scope.projectId ||
      current.scope.deploymentId !== scope.deploymentId ||
      current.scope.environment !== scope.environment)
  )
    throw new Error(
      'release-card-journal-scope-conflict: this journal belongs to another deployment',
    );
  return (
    current ?? {
      schema: 'release-card-journal/v1',
      scope,
      latestAt: null,
      incident: null,
      entries: [],
    }
  );
}

/**
 * The release incident and the card of every terminal transition, committed in one atomic write.
 *
 * `accept` is idempotent: the first call for an invocation/outcome chooses the card from the
 * incident open at that moment and freezes it; every later call returns the same card and key.
 * A delivery that failed is therefore simply repeated by whoever delivers transitions — the
 * recovery card stays a recovery card although the incident it closed is long gone.
 *
 * Order is the order of events, not of arrival: a transition older than the newest one that
 * counted neither opens nor closes an incident, and an equal timestamp proves no order.
 */
export function createReleaseCardJournal(
  config: ReleaseCardJournalConfig,
): ReleaseCardJournal {
  const scope = ReleaseCardJournalScopeSchema.parse(config.scope);
  const presentation = ReleaseCardPresentationSchema.parse(config.presentation);
  const retain = z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .parse(config.retain ?? 1000);
  return {
    async accept(value) {
      const transition = ReleaseTransitionSchema.parse(value);
      const key = await cardKey(scope, transition);
      return config.store.update<ReleaseCardJournalAcceptance>((current) => {
        const state = journalState(current, scope);
        const previous = state.entries.find((entry) => entry.key === key);
        if (previous) {
          // Both sides went through the same schema, so equal facts are equal text.
          if (JSON.stringify(previous.card.transition) !== JSON.stringify(transition))
            throw new Error(
              'release-card-journal-conflict: one invocation/outcome has different facts',
            );
          return { state, result: { key, card: previous.card, replayed: true } };
        }
        const newer =
          state.latestAt === null ||
          Date.parse(transition.at) > Date.parse(state.latestAt);
        const card = describeReleaseTransition(
          transition,
          presentation,
          newer ? state.incident : null,
        );
        let incident = state.incident;
        if (newer && (card.kind === 'failed' || card.kind === 'rejected'))
          incident = { invocationId: transition.invocationId, at: transition.at };
        else if (newer && resolvesReleaseIncident(transition, incident)) incident = null;
        return {
          state: {
            ...state,
            incident,
            latestAt: newer && card.kind !== 'no-op' ? transition.at : state.latestAt,
            entries: [...state.entries, { key, card }].slice(-retain),
          },
          result: { key, card, replayed: false },
        };
      });
    },
    async state() {
      const current = await config.store.read();
      return current ? journalState(current, scope) : null;
    },
  };
}

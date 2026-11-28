import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import {
  appendObservationEvent,
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  projectPublicationEventsFromTransaction,
  type ReleaseContent,
  readDeclaredReleaseContent,
} from 'stitchdevkit/release';
import { ReleaseContentSourceUnavailableError } from 'stitchdevkit/release/artifacts';
import { readObservationEventById } from '../../packages/sdk/release/src/node/observation/observation-journal.ts';
import type { ReleaseTransactionState } from './contract.ts';
import { publicationIdentityFromDeclaration } from './publication-identity.ts';
import { candidateReleaseIntent } from './publication-intent.ts';

/**
 * Publish one already-persisted canonical transition into the operator journal.
 *
 * The canonical transaction remains the authority. This projection carries only
 * facts already committed there and is idempotent by the publication event id,
 * so retrying a resumed state cannot create a second transition.
 */
export async function projectCanonicalReleaseTransition(input: {
  publicationRoot: string;
  state: ReleaseTransactionState;
  terminalOutcome?: string | null;
  occurredAt?: string;
  repositoryRoot?: string;
  /** The publisher's account of the transition, for a failed one its cause. */
  detail?: string;
}): Promise<string> {
  const repositoryRoot = input.repositoryRoot ?? path.resolve(import.meta.dir, '../..');
  // tolerates: a candidate commit this checkout does not hold; the run is still projected, without a declaration of what it is for.
  const releaseIntent = await candidateReleaseIntent({
    repositoryRoot,
    candidateSha: input.state.candidateSha,
  }).catch(() => null);
  const releaseContent =
    input.state.releaseContent ??
    (await readDeclaredReleaseContent({
      repositoryRoot,
      sha: input.state.candidateSha,
    }).catch((error: unknown) => {
      if (error instanceof ReleaseContentSourceUnavailableError)
        return {
          status: 'unavailable',
          reason: 'source-unavailable',
        } satisfies ReleaseContent;
      throw error;
    }));
  assertReleaseContentIdentity(releaseContent, {
    sha: input.state.candidateSha,
    version: input.state.version,
  });
  assertReleaseContentNotes(releaseContent);
  const events = projectPublicationEventsFromTransaction({
    identity: await publicationIdentityFromDeclaration(repositoryRoot),
    events: [
      {
        invocationId: input.state.invocationId,
        version: input.state.version,
        candidateSha: input.state.candidateSha,
        stage: input.state.state,
        occurredAt: input.occurredAt ?? input.state.updatedAt,
        plannedStages: input.state.plannedStages,
        terminalOutcome:
          input.terminalOutcome === undefined
            ? input.state.state === 'release-verified'
              ? 'release-verified'
              : null
            : input.terminalOutcome,
        ...(input.detail ? { detail: input.detail } : {}),
        ...(input.terminalOutcome && input.detail
          ? {
              transitionKey: canonicalDigest({
                transitionDigest: input.state.transitionDigest,
                outcome: input.terminalOutcome,
                detail: input.detail,
              }),
            }
          : {}),
        ...(releaseIntent === null ? {} : { releaseIntent }),
        releaseContent,
      },
    ],
  });
  const event = events[0];
  if (!event) throw new Error('Canonical release transition produced no projection');
  // A resumed transition keeps its first occurrence; another failure cause has
  // its own transition key and must not overwrite the earlier failure evidence.
  const prior = await readObservationEventById(input.publicationRoot, event.eventId);
  return (
    await appendObservationEvent(input.publicationRoot, {
      ...event,
      occurredAt: prior?.occurredAt ?? event.occurredAt,
    })
  ).cursor;
}

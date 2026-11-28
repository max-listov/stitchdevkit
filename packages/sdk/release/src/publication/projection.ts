import type { z } from 'zod';
import type { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import type { ReleaseContent } from '../release/content-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import { publicationEvent } from './observation.ts';
import {
  PUBLICATION_STAGE_DETAIL_MAX,
  type PublicationRun,
  type ReleasePublicationEvent,
} from './observation-contract.ts';

/**
 * This project's own release, said in the same words it offers everybody else.
 *
 * The canonical transaction already records nine stages with timestamps, a run
 * id, a version and a commit — everything a publication run is — in a lane of
 * its own that the ledger never read. Projecting it is not a second record of
 * the same facts: nothing new is claimed here, and every field comes from an
 * event the transaction already wrote and signed for.
 *
 * The registry is the signed internal origin, because that is where this
 * project actually publishes. Calling it `npm` would be the same lie in the
 * other direction.
 */
export function projectPublicationEventsFromTransaction(input: {
  identity: z.input<typeof ReleasePublicationIdentitySchema>;
  events: ReadonlyArray<{
    invocationId: string;
    version: string;
    candidateSha: string;
    stage: string;
    occurredAt: string;
    plannedStages: readonly string[];
    terminalOutcome: string | null;
    transitionKey?: string;
    detail?: string;
    releaseIntent?: ReleaseIntentDeclaration;
    releaseContent?: ReleaseContent;
  }>;
}): ReleasePublicationEvent[] {
  return input.events.map((event) => {
    const plannedStages = [...event.plannedStages];
    return publicationEvent({
      run: {
        identity: input.identity,
        invocationId: event.invocationId,
        sha: event.candidateSha,
        version: event.version,
        tag: `v${event.version}`,
        plannedStages,
        ...(event.releaseIntent ? { releaseIntent: event.releaseIntent } : {}),
        ...(event.releaseContent ? { releaseContent: event.releaseContent } : {}),
      },
      transition: {
        stage: event.stage,
        state:
          event.terminalOutcome === null
            ? 'running'
            : event.terminalOutcome === 'release-verified'
              ? 'verified'
              : event.terminalOutcome === 'superseded'
                ? 'superseded'
                : 'failed',
        transitionOrdinal: plannedStages.indexOf(event.stage) + 1,
        ...(event.transitionKey ? { transitionKey: event.transitionKey } : {}),
        occurredAt: event.occurredAt,
        ...(event.detail ? { detail: event.detail } : {}),
      },
    });
  });
}

/** One line an operator can read without opening the record. */
export function describePublicationRun(run: PublicationRun): string {
  const where = `${run.identity.packageName}@${run.version} → ${run.identity.registry}`;
  const measured =
    run.durationMs === null ? '' : ` in ${Math.round(run.durationMs / 1000)}s`;
  if (run.state === 'failed') return `✗ ${where} failed at ${run.stage}${measured}`;
  if (run.state === 'superseded') return `↪ ${where} superseded before publication`;
  if (run.state === 'running') {
    return `→ ${where} at ${run.stage} (${run.stages.length}/${run.plannedStages.length})`;
  }
  return `✓ ${where}${measured}`;
}

/**
 * The account of a failed publication a reader can act on, from the failure message: the command
 * that failed and the tests it names as failed, or the first line of any other refusal, within
 * `PUBLICATION_STAGE_DETAIL_MAX` characters. The whole message stays with the publisher.
 */
export function publicationFailureDetail(message: string): string {
  const lines = message.split('\n').map((line) => line.trim());
  const failed = [
    ...new Set(
      lines
        .filter((line) => line.startsWith('(fail) '))
        .map((line) => line.slice('(fail) '.length).replace(/\s*\[[\d.]+m?s\]$/u, '')),
    ),
  ];
  const first = lines.find((line) => line.length > 0) ?? 'failed without a message';
  const command = /^(.+? exited -?\d+)(?::|$)/u.exec(first)?.[1];
  const text =
    failed.length > 0
      ? `${command ?? 'failed'}: ${failed.length} failed test(s): ${failed.join('; ')}`
      : first;
  return text.length > PUBLICATION_STAGE_DETAIL_MAX
    ? `${text.slice(0, PUBLICATION_STAGE_DETAIL_MAX - 1)}…`
    : text;
}

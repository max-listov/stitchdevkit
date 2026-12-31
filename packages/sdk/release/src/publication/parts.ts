import type { z } from 'zod';
import type { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import {
  observationJournalTail,
  roots,
} from '../node/observation/observation-journal-layout.ts';
import {
  type PublicationTransitionRead,
  readPublicationTransitions,
} from './transition-read.ts';

/** The part of a release one start runs: from a named stage, up to and with a named stage. */
export interface PublicationPart {
  readonly from?: string | undefined;
  readonly until?: string | undefined;
}

/** What the journal holds of a release that has begun before. */
export interface EarlierPublicationParts {
  /** The record this part goes on in; `null` when none stopped right before it. */
  readonly continues: string | null;
  /** When the version came out, in whichever record of it said so. */
  readonly publishedAt: string | null;
}

export interface EarlierPublicationPartsQuestion {
  readonly identity: Pick<
    z.infer<typeof ReleasePublicationIdentitySchema>,
    'projectId' | 'registry' | 'packageName'
  >;
  readonly version: string;
  readonly sha: string;
  /** The whole plan of the release. */
  readonly stages: readonly string[];
  readonly from?: string | undefined;
}

/** The place of a part in the plan: its first stage, and the one after its last. */
export function publicationPartBounds(
  stages: readonly string[],
  { from, until }: PublicationPart,
): { readonly first: number; readonly end: number } {
  const place = (stage: string): number => {
    const index = stages.indexOf(stage);
    if (index < 0)
      throw new Error(`unknown stage ${stage}; stages are ${stages.join(', ')}`);
    return index;
  };
  const first = from === undefined ? 0 : place(from);
  const end = until === undefined ? stages.length : place(until) + 1;
  if (end <= first)
    throw new Error(
      `the stage ${until} comes before ${from}; stages are ${stages.join(', ')}`,
    );
  return { first, end };
}

const samePlan = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((stage, index) => stage === right[index]);

/** Whether the run ended a stage and has not begun the next one, which is `from`. */
function stoppedBefore(
  last: PublicationTransitionRead,
  { stages, from }: EarlierPublicationPartsQuestion,
): boolean {
  const { state, durationMs, stage, plannedStages } = last.payload;
  return (
    from !== undefined &&
    state === 'running' &&
    durationMs !== null &&
    samePlan(plannedStages, stages) &&
    stages[stages.indexOf(stage) + 1] === from
  );
}

/**
 * What a publication journal knows of a release that has begun before: the record a part goes on in, and
 * whether the version is already out.
 *
 * The whole journal is read, because the earlier part may be of any age. A record that ended in a failure
 * is never gone on in: a second try is a second record, or nobody could count the tries.
 */
export async function readEarlierPublicationParts(
  root: string,
  question: EarlierPublicationPartsQuestion,
): Promise<EarlierPublicationParts> {
  const layout = roots(root);
  const tail = await observationJournalTail(layout, null);
  if (tail.status !== 'ok') return { continues: null, publishedAt: null };
  const { identity, version, sha } = question;
  const last = new Map<string, PublicationTransitionRead>();
  let publishedAt: string | null = null;
  for (const outcome of await readPublicationTransitions(layout, tail.names)) {
    if (outcome.status !== 'transition') continue;
    const { transition } = outcome;
    const { payload } = transition;
    if (
      transition.identity.projectId !== identity.projectId ||
      transition.identity.registry !== identity.registry ||
      transition.identity.packageName !== identity.packageName ||
      transition.sha !== sha ||
      payload.version !== version ||
      (payload.evidence?.coordination ?? null) !== null
    )
      continue;
    last.set(transition.invocationId, transition);
    publishedAt ??= payload.publishedAt ?? null;
  }
  const newest = [...last.values()].findLast((entry) => stoppedBefore(entry, question));
  return { continues: newest?.invocationId ?? null, publishedAt };
}

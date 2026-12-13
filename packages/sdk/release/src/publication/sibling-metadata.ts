import { canonicalDigest } from '../../../src/index.ts';
import {
  type ReleaseActor,
  type ReleaseAttemptNumber,
  ReleaseAttemptNumberSchema,
  StrictReleaseActorSchema,
} from '../../../src/release-actor.ts';
import { readSelectedObservationRecords } from '../node/observation/observation-journal.ts';
import {
  observationJournalTail,
  roots,
} from '../node/observation/observation-journal-layout.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  type ReleaseContent,
  StrictReleaseContentSchema,
} from '../release/content-contract.ts';
import {
  type ReleaseIntentDeclaration,
  ReleaseIntentDeclarationSchema,
} from '../release/intent-evidence.ts';

const SIBLING_METADATA_TAIL_LIMIT = 5_000;
const SIBLING_METADATA_BATCH_SIZE = 24;

interface SiblingReleaseMetadata {
  releaseContent?: ReleaseContent;
  releaseIntent?: ReleaseIntentDeclaration;
  actor?: ReleaseActor;
  attemptNumber?: ReleaseAttemptNumber;
}

interface EnrichedCoordinationMetadata extends SiblingReleaseMetadata {
  transitionKey: string;
}

function validSiblingReleaseContent(
  raw: unknown,
  expected: { sha: string; version: string },
): ReleaseContent | undefined {
  const parsed = StrictReleaseContentSchema.safeParse(raw);
  if (!parsed.success || parsed.data.status !== 'declared') return undefined;
  try {
    assertReleaseContentIdentity(parsed.data, expected);
    assertReleaseContentNotes(parsed.data);
    return parsed.data;
  } catch {
    // tolerates: invalid or mismatched sibling releaseContent is skipped fail-open instead of blocking publication
    return undefined;
  }
}

function validSiblingReleaseIntent(raw: unknown): ReleaseIntentDeclaration | undefined {
  const parsed = ReleaseIntentDeclarationSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function validSiblingReleaseActor(raw: unknown): ReleaseActor | undefined {
  const parsed = StrictReleaseActorSchema.safeParse(raw);
  if (!parsed.success || parsed.data.kind === 'unknown') return undefined;
  return parsed.data;
}

function validSiblingAttemptNumber(raw: unknown): ReleaseAttemptNumber | undefined {
  const parsed = ReleaseAttemptNumberSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function collectValidSiblingFields(
  found: SiblingReleaseMetadata,
  payload: Readonly<Record<string, unknown>>,
  expected: { sha: string; version: string },
): void {
  if (found.releaseContent === undefined) {
    const content = validSiblingReleaseContent(payload.releaseContent, expected);
    if (content !== undefined) found.releaseContent = content;
  }
  if (found.releaseIntent === undefined) {
    const intent = validSiblingReleaseIntent(payload.releaseIntent);
    if (intent !== undefined) found.releaseIntent = intent;
  }
  if (found.actor === undefined) {
    const actor = validSiblingReleaseActor(payload.actor);
    if (actor !== undefined) found.actor = actor;
  }
  if (found.attemptNumber === undefined) {
    const attemptNumber = validSiblingAttemptNumber(payload.attemptNumber);
    if (attemptNumber !== undefined) found.attemptNumber = attemptNumber;
  }
}

function hasAllSiblingFields(metadata: SiblingReleaseMetadata): boolean {
  return (
    metadata.releaseContent !== undefined &&
    metadata.releaseIntent !== undefined &&
    metadata.actor !== undefined &&
    metadata.attemptNumber !== undefined
  );
}

/**
 * Look up release metadata recorded by a sibling registry publication of the same
 * `(projectId, packageName, sha, version)` in the publication journal.
 *
 * Walks the journal tail backwards from newest sequence to oldest across every run state
 * (`running`, `verified`, `failed`, `superseded`) so a sibling still in flight shares its
 * declared `releaseContent`, `releaseIntent`, `actor` and `attemptNumber`, and a fresher
 * attempt supplies a new run on the same commit. A continuing observer keeps what it has
 * already published, including fields inherited after the declaration was checkpointed.
 */
export async function findSiblingReleaseMetadata(input: {
  root: string;
  identity: { projectId: string; registry: string; packageName: string };
  sha: string;
  version: string;
  observer?: { invocationId: string; initial: boolean };
  tailLimit?: number;
}): Promise<SiblingReleaseMetadata> {
  const limit = input.tailLimit ?? SIBLING_METADATA_TAIL_LIMIT;
  if (limit <= 0) return {};
  try {
    const layout = roots(input.root);
    const tail = await observationJournalTail(layout, null);
    if (tail.status !== 'ok' || tail.names.length === 0) return {};
    const selected = tail.names.length > limit ? tail.names.slice(-limit) : tail.names;
    const sibling: SiblingReleaseMetadata = {};
    const recorded: SiblingReleaseMetadata = {};
    let sawStart = input.observer === undefined;
    for (let end = selected.length; end > 0; end -= SIBLING_METADATA_BATCH_SIZE) {
      const start = Math.max(0, end - SIBLING_METADATA_BATCH_SIZE);
      const batch = selected.slice(start, end).toReversed();
      const page = await readSelectedObservationRecords(
        layout,
        batch,
        batch.length,
        null,
      );
      if (page.status !== 'ok') return recorded;
      for (const record of page.records) {
        if (record.eventType !== 'release.publication/v1') continue;
        if (
          !('kind' in record.observation) ||
          record.observation.kind !== 'publication'
        ) {
          continue;
        }
        if (
          record.observation.projectId !== input.identity.projectId ||
          record.observation.packageName !== input.identity.packageName ||
          record.sha !== input.sha ||
          record.payload.version !== input.version
        ) {
          continue;
        }
        if (record.observation.registry === input.identity.registry) {
          if (record.invocationId !== input.observer?.invocationId) continue;
          collectValidSiblingFields(recorded, record.payload, input);
          if (hasAllSiblingFields(recorded)) return recorded;
          if (record.payload.stage === 'intent') sawStart = true;
        } else {
          collectValidSiblingFields(sibling, record.payload, input);
        }
        if (sawStart && hasAllSiblingFields(sibling)) break;
      }
      if (sawStart && hasAllSiblingFields(sibling)) break;
    }
    // Outside the retained window an absent field might already have been published.
    if (!sawStart && !input.observer?.initial) return recorded;
    if (
      recorded.releaseIntent &&
      sibling.releaseIntent &&
      recorded.releaseIntent.digest !== sibling.releaseIntent.digest
    )
      return recorded;
    return { ...sibling, ...recorded };
  } catch {
    // tolerates: missing or unreadable publication journal skips sibling metadata fail-open without blocking publication
    return {};
  }
}

/**
 * Fill missing release metadata on a coordination event from a sibling registry publication
 * without mutating the candidate's `intentDigest`.
 *
 * When sibling enrichment supplies one or more fields, folds only the enriched fragment into
 * the effective `transitionKey` so replaying the same transition after a crash before checkpoint
 * write never collides on `eventId` with different payload bytes. When no sibling enrichment
 * occurs, keeps `transitionKey` byte-for-byte unchanged.
 */
export async function enrichCoordinationMetadata(input: {
  root: string;
  initial: boolean;
  declaration: {
    invocationId: string;
    identity: { projectId: string; registry: string; packageName: string };
    sha: string;
    version: string;
    releaseContent?: ReleaseContent;
    releaseIntent?: ReleaseIntentDeclaration;
    actor?: ReleaseActor;
    attemptNumber?: ReleaseAttemptNumber;
  };
  transitionKey: string;
}): Promise<EnrichedCoordinationMetadata> {
  const { declaration } = input;
  const needsReleaseContent = declaration.releaseContent?.status !== 'declared';
  const needsReleaseIntent = declaration.releaseIntent === undefined;
  const needsActor =
    declaration.actor === undefined || declaration.actor.kind === 'unknown';
  const needsAttemptNumber = declaration.attemptNumber === undefined;

  if (!needsReleaseContent && !needsReleaseIntent && !needsActor && !needsAttemptNumber) {
    return {
      ...(declaration.releaseContent
        ? { releaseContent: declaration.releaseContent }
        : {}),
      ...(declaration.releaseIntent ? { releaseIntent: declaration.releaseIntent } : {}),
      ...(declaration.actor ? { actor: declaration.actor } : {}),
      ...(declaration.attemptNumber !== undefined
        ? { attemptNumber: declaration.attemptNumber }
        : {}),
      transitionKey: input.transitionKey,
    };
  }

  const sibling = await findSiblingReleaseMetadata({
    root: input.root,
    identity: declaration.identity,
    observer: { invocationId: declaration.invocationId, initial: input.initial },
    sha: declaration.sha,
    version: declaration.version,
  });

  const enriched: SiblingReleaseMetadata = {};
  if (needsReleaseContent && sibling.releaseContent !== undefined) {
    enriched.releaseContent = sibling.releaseContent;
  }
  if (needsReleaseIntent && sibling.releaseIntent !== undefined) {
    enriched.releaseIntent = sibling.releaseIntent;
  }
  if (needsActor && sibling.actor !== undefined) {
    enriched.actor = sibling.actor;
  }
  if (needsAttemptNumber && sibling.attemptNumber !== undefined) {
    enriched.attemptNumber = sibling.attemptNumber;
  }

  const hasEnriched =
    enriched.releaseContent !== undefined ||
    enriched.releaseIntent !== undefined ||
    enriched.actor !== undefined ||
    enriched.attemptNumber !== undefined;

  const releaseContent = enriched.releaseContent ?? declaration.releaseContent;
  const releaseIntent = enriched.releaseIntent ?? declaration.releaseIntent;
  const actor = enriched.actor ?? declaration.actor;
  const attemptNumber = enriched.attemptNumber ?? declaration.attemptNumber;

  return {
    ...(releaseContent ? { releaseContent } : {}),
    ...(releaseIntent ? { releaseIntent } : {}),
    ...(actor ? { actor } : {}),
    ...(attemptNumber !== undefined ? { attemptNumber } : {}),
    transitionKey: hasEnriched
      ? canonicalDigest({
          transitionKey: input.transitionKey,
          enriched,
        })
      : input.transitionKey,
  };
}

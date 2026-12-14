import path from 'node:path';
import type { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import { canonicalDigest } from '../../../src/index.ts';
import type { ReleaseAttemptNumber } from '../../../src/release-observability.ts';
import {
  type ReleasePublicationIdentitySchema,
  StrictReleasePublicationIdentitySchema,
} from '../contract/observation.ts';
import type { ObservationJournalRecord } from '../node/observation/observation-event-input.ts';
import {
  appendObservationEvent,
  readObservationEventById,
} from '../node/observation/observation-journal.ts';
import type { ProductPublication } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  producerNotDeclared,
  type ReleaseContent,
} from '../release/content-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import {
  PUBLICATION_STAGE_DETAIL_MAX,
  type PublicationEvidenceSchema,
  type PublicationRun,
  type ReleasePublicationEvent,
  StrictReleasePublicationEventSchema,
} from './observation-contract.ts';
import { readPublicationRuns } from './runs-read.ts';

/**
 * A release that publishes rather than deploys.
 *
 * The ledger showed runs only for projects that go out through the production
 * lifecycle, so a library going to a registry appeared nowhere — and neither did
 * this project's own releases. The owner asks one question, "what went out and
 * when", and got an answer about half the fleet.
 *
 * The cause is vocabulary, not transport. `ReleaseStage` describes a deploy:
 * `sync · prepare · preflight · candidate · migrate · activate · verify ·
 * cleanup`. A publication has no `migrate`, no `activate`, no runtime root and
 * no host. Measured on a real publication run of a consumer library — seven
 * steps, gate through attestation — **not one of them changes a running
 * system**. Failing before the registry accepts the package leaves no trace
 * outside; failing after it cannot be undone at all, because a published
 * version is not withdrawn, it is replaced. That is not a subset of a deploy,
 * it is its opposite in reversibility, and writing it into the deploy stages
 * would put steps in an operator's console that nobody ran.
 *
 * Three decisions shape what is here, and each rules out a cheaper one.
 *
 * **The kind discriminates the identity, not a flag beside it.** A deployment is
 * `projectId × deploymentId × environment`, a triplet that presupposes a place
 * something was put. A publication has no such place: its coordinates are a
 * registry and a package name, and `environment` is not merely unknown, it is
 * undefined. Writing `deploymentId: 'npm'` would be exactly the lie this exists
 * to remove.
 *
 * **The stages are declared by the run, not fixed by the vocabulary.** One
 * consumer's publication is gate, commit, push, certify, tag, publish, attest.
 * This project's own is candidate-sealed through release-verified — nine stages
 * with no overlap. Any closed enum that fits one lies about the other, and a
 * ledger that renders the list a run declared is strictly better informed than
 * one that renders a list it assumed.
 *
 * **The record is written locally, and names the authority that is not local.**
 * A package is published by CI, not by one of our machines, so the right to say
 * "published" belongs there. But a public repository cannot carry the name of a
 * private tool, in its sources, its workflows or its documentation — so the
 * workflow cannot write to this ledger, and must not learn that it exists. The
 * step that waited for CI writes the event and carries the CI run as evidence.
 * The record is ours; the authority stays where it is.
 */

/**
 * The transition, digested.
 *
 * What identifies a transition is the run it belongs to, the stage and the
 * state — not when it was observed or how long it took. So a pipeline that
 * calls twice for the same transition appends once, which is what lets a shell
 * script retry without thinking about it.
 */
export function publicationEventId(input: {
  invocationId: string;
  stage: string;
  state: string;
  transitionOrdinal: number;
  transitionKey?: string;
}): string {
  return `release-publication-${canonicalDigest(input)}`;
}

export interface PublicationTransition {
  stage: string;
  state: 'running' | 'verified' | 'failed' | 'superseded';
  transitionOrdinal: number;
  occurredAt: string;
  durationMs?: number | null;
  /** Stable provider snapshot identity; observation timestamps do not belong here. */
  transitionKey?: string;
  /** The publisher's account of the stage, at most `PUBLICATION_STAGE_DETAIL_MAX` characters. */
  detail?: string;
}

export interface PublicationRunDeclaration {
  productRelease?: ProductPublication;
  releaseContent?: ReleaseContent;
  identity: z.input<typeof ReleasePublicationIdentitySchema>;
  invocationId: string;
  sha: string;
  version: string;
  tag?: string | null;
  plannedStages: string[];
  evidence?: z.input<typeof PublicationEvidenceSchema>;
  releaseIntent?: ReleaseIntentDeclaration;
  actor?: Actor;
  attemptNumber?: ReleaseAttemptNumber;
}

export function publicationEvent(input: {
  run: PublicationRunDeclaration;
  transition: PublicationTransition;
}): ReleasePublicationEvent {
  if (input.run.releaseContent)
    assertReleaseContentIdentity(input.run.releaseContent, {
      sha: input.run.sha,
      version: input.run.version,
      ...(input.run.productRelease
        ? { unitId: input.run.productRelease.release.unit.id }
        : {}),
    });
  if (input.run.releaseContent && input.transition.state === 'verified')
    assertReleaseContentNotes(input.run.releaseContent);
  const product = input.run.productRelease?.release;
  if (
    product &&
    (product.version !== input.run.version ||
      product.tag !== input.run.tag ||
      product.identity.sha !== input.run.sha)
  ) {
    throw new Error('product-publication-event-identity-mismatch');
  }
  const identity = StrictReleasePublicationIdentitySchema.parse(input.run.identity);
  return StrictReleasePublicationEventSchema.parse({
    eventId: publicationEventId({
      invocationId: input.run.invocationId,
      stage: input.transition.stage,
      state: input.transition.state,
      transitionOrdinal: input.transition.transitionOrdinal,
      ...(input.transition.transitionKey
        ? { transitionKey: input.transition.transitionKey }
        : {}),
    }),
    eventType: 'release.publication/v1',
    occurredAt: input.transition.occurredAt,
    observation: identity,
    invocationId: input.run.invocationId,
    attemptId: null,
    sha: input.run.sha,
    payload: {
      ...(input.run.productRelease ? { productRelease: input.run.productRelease } : {}),
      releaseContent: input.run.releaseContent ?? producerNotDeclared(),
      schemaVersion: 1,
      state: input.transition.state,
      stage: input.transition.stage,
      transitionOrdinal: input.transition.transitionOrdinal,
      plannedStages: input.run.plannedStages,
      version: input.run.version,
      tag: input.run.tag ?? null,
      durationMs: input.transition.durationMs ?? null,
      ...(input.transition.detail ? { detail: input.transition.detail } : {}),
      ...(input.run.releaseIntent ? { releaseIntent: input.run.releaseIntent } : {}),
      ...(input.run.actor ? { actor: input.run.actor } : {}),
      ...(input.run.attemptNumber !== undefined
        ? { attemptNumber: input.run.attemptNumber }
        : {}),
      evidence: input.run.evidence ?? { ci: null, release: null },
    },
  });
}

interface TrackedOpenRun {
  run: PublicationRun;
  firstSequence: number;
}

interface RootPublicationIndex {
  cursor: string | null;
  openRunning: Map<string, TrackedOpenRun>;
  firstSequenceByRun: Map<string, number>;
}

const rootIndexes = new Map<string, RootPublicationIndex>();

function runTargetKey(
  invocationId: string,
  identity: { projectId: string; packageName: string; registry: string },
): string {
  return JSON.stringify([
    invocationId,
    identity.projectId,
    identity.packageName,
    identity.registry,
  ]);
}

function cursorSequence(cursor: string): number {
  const match = /^v1-(\d+)$/u.exec(cursor);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

const SEMVER_CORE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

/** Compare two semantic versions when both match `major.minor.patch`; returns `null` otherwise. */
function compareSemverIfParsed(left: string, right: string): number | null {
  const a = SEMVER_CORE.exec(left);
  const b = SEMVER_CORE.exec(right);
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index += 1) {
    const diff = Number(a[index]) - Number(b[index]);
    if (diff !== 0) return diff;
  }
  const aPre = a[4];
  const bPre = b[4];
  if (aPre === bPre) return 0;
  if (aPre === undefined) return 1;
  if (bPre === undefined) return -1;
  return aPre.localeCompare(bPre);
}

function samePublicationTarget(
  left: { projectId: string; packageName: string; registry: string },
  right: { projectId: string; packageName: string; registry: string },
): boolean {
  return (
    left.projectId === right.projectId &&
    left.packageName === right.packageName &&
    left.registry === right.registry
  );
}

async function advanceRootPublicationIndex(
  root: string,
): Promise<RootPublicationIndex | null> {
  const resolved = path.resolve(root);
  let index = rootIndexes.get(resolved);
  if (index === undefined) {
    index = { cursor: null, openRunning: new Map(), firstSequenceByRun: new Map() };
    rootIndexes.set(resolved, index);
  }
  for (let pass = 0; pass < 2; pass += 1) {
    let reset = false;
    for (;;) {
      const page = await readPublicationRuns({
        root: resolved,
        cursor: index.cursor,
        limit: 500,
        strict: false,
      });
      if (page.status !== 'ok') {
        index = { cursor: null, openRunning: new Map(), firstSequenceByRun: new Map() };
        rootIndexes.set(resolved, index);
        reset = true;
        break;
      }
      for (const run of page.runs) {
        const key = runTargetKey(run.invocationId, run.identity);
        const earliestInPage = run.stages.reduce(
          (min, stage) => Math.min(min, cursorSequence(stage.ownerCursor)),
          Number.MAX_SAFE_INTEGER,
        );
        const existingFirst = index.firstSequenceByRun.get(key);
        const firstSequence =
          existingFirst === undefined
            ? earliestInPage
            : Math.min(existingFirst, earliestInPage);
        index.firstSequenceByRun.set(key, firstSequence);
        if (run.state === 'running') {
          index.openRunning.set(key, { run, firstSequence });
        } else {
          index.openRunning.delete(key);
        }
      }
      const previousCursor = index.cursor;
      index.cursor = page.nextCursor;
      if (page.complete || page.recordsRead === 0 || page.nextCursor === null) {
        return index;
      }
      if (page.nextCursor === previousCursor) return index;
    }
    if (!reset) return index;
  }
  return null;
}

function supersededDetailFor(verified: ReleasePublicationEvent): string {
  const text = `superseded by verified publication ${verified.payload.version} (${verified.sha.slice(0, 8)}, run ${verified.invocationId})`;
  return text.length > PUBLICATION_STAGE_DETAIL_MAX
    ? `${text.slice(0, PUBLICATION_STAGE_DETAIL_MAX - 1)}…`
    : text;
}

/**
 * Close earlier unclosed `running` publication attempts for the same `(projectId, packageName,
 * registry)` once a newer verified publication lands, appending an idempotent `superseded`
 * transition for each stale run without rewriting history.
 *
 * A run is superseded only if it opened strictly before the verified run's first journal record
 * and does not carry a strictly higher semantic version, so concurrent newer runs are untouched.
 */
async function supersedeStaleRunningPublications(input: {
  root: string;
  verified: ReleasePublicationEvent;
  verifiedRecordCursor: string;
}): Promise<void> {
  const index = await advanceRootPublicationIndex(input.root);
  if (index === null || index.openRunning.size === 0) return;
  const verifiedKey = runTargetKey(
    input.verified.invocationId,
    input.verified.observation,
  );
  const verifiedFirstSequence =
    index.firstSequenceByRun.get(verifiedKey) ??
    cursorSequence(input.verifiedRecordCursor);
  const transitionKey = canonicalDigest({
    supersededByInvocationId: input.verified.invocationId,
    supersededByVersion: input.verified.payload.version,
    supersededBySha: input.verified.sha,
  });
  const detail = supersededDetailFor(input.verified);
  const candidates = [...index.openRunning.values()];
  for (const { run: stale, firstSequence } of candidates) {
    if (!samePublicationTarget(stale.identity, input.verified.observation)) continue;
    if (stale.invocationId === input.verified.invocationId) continue;
    if (firstSequence >= verifiedFirstSequence) continue;
    if (stale.startedAt > input.verified.occurredAt) continue;
    const versionOrder = compareSemverIfParsed(
      input.verified.payload.version,
      stale.version,
    );
    if (versionOrder !== null && versionOrder < 0) continue;
    const plannedStages = [...stale.plannedStages];
    const stageIndex = plannedStages.indexOf(stale.stage);
    const stage = stageIndex >= 0 ? stale.stage : (plannedStages[0] ?? stale.stage);
    const transitionOrdinal = Math.max(1, plannedStages.indexOf(stage) + 1);
    const event = publicationEvent({
      run: {
        identity: stale.identity,
        invocationId: stale.invocationId,
        sha: stale.sha,
        version: stale.version,
        tag: stale.tag,
        plannedStages,
        ...(stale.productRelease ? { productRelease: stale.productRelease } : {}),
        ...(stale.releaseContent ? { releaseContent: stale.releaseContent } : {}),
        ...(stale.releaseIntent ? { releaseIntent: stale.releaseIntent } : {}),
        ...(stale.actor ? { actor: stale.actor } : {}),
        ...(stale.attemptNumber !== undefined
          ? { attemptNumber: stale.attemptNumber }
          : {}),
        evidence: stale.evidence,
      },
      transition: {
        stage,
        state: 'superseded',
        transitionOrdinal,
        transitionKey,
        occurredAt: input.verified.occurredAt,
        detail,
      },
    });
    const prior = await readObservationEventById(input.root, event.eventId);
    await appendObservationEvent(input.root, {
      ...event,
      occurredAt: prior?.occurredAt ?? event.occurredAt,
    });
    index.openRunning.delete(runTargetKey(stale.invocationId, stale.identity));
  }
  await advanceRootPublicationIndex(input.root);
}

/**
 * Append one transition to the publisher's own journal.
 *
 * The same journal machinery a deployment uses — one cursor, one retention, one
 * page reader — because the ledger is one page and a second lane would be a
 * second thing to keep in step. What differs is the root: a publication belongs
 * to whoever published it, and never to a node, which has nothing to do with it.
 *
 * When a `verified` publication is appended, any older unclosed `running` attempt
 * for the same `(projectId, packageName, registry)` is automatically closed with
 * a deterministic `superseded` transition.
 */
export async function appendPublicationEvent(input: {
  root: string;
  run: PublicationRunDeclaration;
  transition: PublicationTransition;
}): Promise<ObservationJournalRecord> {
  const event = publicationEvent({ run: input.run, transition: input.transition });
  const prior = await readObservationEventById(input.root, event.eventId);
  // Retrying one transition observes its original occurrence. Freeze that timestamp
  // at the producer; the journal still compares every other source field exactly.
  const record = await appendObservationEvent(input.root, {
    ...event,
    occurredAt: prior?.occurredAt ?? event.occurredAt,
  });
  if (input.transition.state === 'verified') {
    await supersedeStaleRunningPublications({
      root: input.root,
      verified: {
        ...event,
        occurredAt: record.occurredAt,
      },
      verifiedRecordCursor: record.cursor,
    });
  }
  return record;
}

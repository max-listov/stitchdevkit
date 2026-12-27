import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import {
  appendPublicationCoordination,
  declarePublicationCandidate,
  reconcilePublicationCandidate,
} from '../src/publication/candidate-observer.ts';
import { readPublicationCandidateCheckpoint } from '../src/publication/candidate-storage.ts';
import { appendPublicationEvent } from '../src/publication/observation.ts';
import { findSiblingReleaseMetadata } from '../src/publication/sibling-metadata.ts';
import { producerNotDeclared } from '../src/release/content-contract.ts';
import {
  AGENT_ACTOR,
  CLI_RUN,
  createContentFixture,
  githubDefinition,
  HUMAN_ACTOR,
  makeDeclaration,
  makeIntent,
  NPM_RUN_1,
  NPM_RUN_3,
  npmIdentity,
  publishedSnapshot,
  readRuns,
  TAG,
  VERSION,
} from './fixtures/publication-sibling-fixture.ts';

const tempRoot = temporaryRoots();

describe('publication coordination sibling metadata retries, replays, and negative controls', () => {
  test('github-release declared before npm inherits metadata at verify time without intentDigest drift or evidence collision on replay', async () => {
    const root = await tempRoot('devkit-sibling-late-');
    const { sha, releaseContent } = await createContentFixture();
    const releaseIntent = makeIntent('Coordinate release metadata across registries.');
    const declared = makeDeclaration(sha);

    const declaredOutcome = await declarePublicationCandidate({
      root,
      declaration: declared,
    });
    expect(declaredOutcome.status).toBe('declared');
    if (declaredOutcome.status !== 'declared') {
      throw new Error('expected declared outcome');
    }
    const originalIntentDigest = declaredOutcome.checkpoint.intentDigest;

    const initialRuns = await readRuns(root);
    expect(initialRuns).toHaveLength(1);
    expect(initialRuns[0]?.releaseContent).toEqual(producerNotDeclared());
    expect(initialRuns[0]?.releaseIntent).toBeUndefined();
    expect(initialRuns[0]?.actor).toBeUndefined();
    expect(initialRuns[0]?.attemptNumber).toBeUndefined();

    // Simulate a crash-before-checkpoint replay: first append a coordination transition
    // while no sibling exists, then let npm open running and replay the exact same transitionKey.
    const replayCoordination = {
      ...declaredOutcome.checkpoint.coordination,
      health: {
        ...declaredOutcome.checkpoint.coordination.health,
        observedAt: '2026-10-10T10:00:15.000Z',
      },
    };
    const fixedTransitionKey = canonicalDigest({ step: 'pre-npm-replay-probe' });
    await appendPublicationCoordination({
      root,
      declaration: declared,
      coordination: replayCoordination,
      transitionKey: fixedTransitionKey,
      transition: { stage: 'ci', state: 'running', ordinal: 2 },
    });

    await appendPublicationEvent({
      root,
      run: {
        identity: npmIdentity(),
        invocationId: NPM_RUN_3,
        sha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['gates', 'npm'],
        releaseContent,
        releaseIntent,
        actor: AGENT_ACTOR,
        attemptNumber: 3,
      },
      transition: {
        stage: 'npm',
        state: 'running',
        transitionOrdinal: 2,
        occurredAt: '2026-10-10T10:00:20.000Z',
      },
    });

    // Replaying the exact same transitionKey after npm appeared must not collide on eventId.
    await appendPublicationCoordination({
      root,
      declaration: declared,
      coordination: replayCoordination,
      transitionKey: fixedTransitionKey,
      transition: { stage: 'ci', state: 'running', ordinal: 2 },
    });
    // Replaying again with identical sibling metadata remains idempotent.
    await appendPublicationCoordination({
      root,
      declaration: declared,
      coordination: replayCoordination,
      transitionKey: fixedTransitionKey,
      transition: { stage: 'ci', state: 'running', ordinal: 2 },
    });

    const verifiedAt = '2026-10-10T10:00:35.000Z';
    await reconcilePublicationCandidate({
      root,
      observerId: declared.observerId,
      observer: { observe: async () => publishedSnapshot(verifiedAt) },
      now: new Date(verifiedAt),
      ignoreSchedule: true,
    });

    const checkpointAfter = await readPublicationCandidateCheckpoint({
      root,
      observerId: declared.observerId,
    });
    expect(checkpointAfter?.intentDigest).toBe(originalIntentDigest);

    const runs = await readRuns(root);
    const githubRun = runs.find((run) => run.identity.registry === 'github-release');
    expect(githubRun?.state).toBe('verified');
    expect(githubRun?.releaseContent).toEqual(releaseContent);
    expect(githubRun?.releaseIntent).toEqual(releaseIntent);
    expect(githubRun?.actor).toEqual(AGENT_ACTOR);
    expect(githubRun?.attemptNumber).toBe(3);
  });

  test('a retry on the same commit supplies a new observer run but cannot rewrite the first one', async () => {
    const root = await tempRoot('devkit-sibling-freshest-');
    const { sha, releaseContent } = await createContentFixture();
    const attempt1Intent = makeIntent(
      'Initial failed release attempt.',
      '2026-10-10T09:00:00.000Z',
    );
    const attempt3Intent = makeIntent(
      'Third release attempt after fixing checks.',
      '2026-10-10T10:00:00.000Z',
    );

    await appendPublicationEvent({
      root,
      run: {
        identity: npmIdentity(),
        invocationId: NPM_RUN_1,
        sha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['gates', 'npm'],
        releaseContent,
        releaseIntent: attempt1Intent,
        actor: HUMAN_ACTOR,
        attemptNumber: 1,
      },
      transition: {
        stage: 'gates',
        state: 'failed',
        transitionOrdinal: 1,
        occurredAt: '2026-10-10T09:05:00.000Z',
      },
    });

    const declaration = makeDeclaration(sha);
    await declarePublicationCandidate({ root, declaration });
    const first = {
      releaseContent,
      releaseIntent: attempt1Intent,
      actor: HUMAN_ACTOR,
      attemptNumber: 1,
    };
    const observerRun = async (id: string) =>
      (await readRuns(root)).find((run) => run.invocationId === id);
    expect(await observerRun(declaration.invocationId)).toMatchObject(first);

    await appendPublicationEvent({
      root,
      run: {
        identity: npmIdentity(),
        invocationId: NPM_RUN_3,
        sha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['gates', 'npm'],
        releaseContent,
        releaseIntent: attempt3Intent,
        actor: AGENT_ACTOR,
        attemptNumber: 3,
      },
      transition: {
        stage: 'gates',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-10-10T10:05:00.000Z',
      },
    });

    const found = await findSiblingReleaseMetadata({
      root,
      identity: githubDefinition().identity,
      sha,
      version: VERSION,
    });
    const latest = {
      releaseContent,
      releaseIntent: attempt3Intent,
      actor: AGENT_ACTOR,
      attemptNumber: 3,
    };
    expect(found).toEqual(latest);
    // The sibling is visible, but this window cannot establish the observer's prior intent.
    const window = {
      root,
      identity: declaration.identity,
      sha,
      version: VERSION,
      tailLimit: 1,
    };
    expect(
      await findSiblingReleaseMetadata({
        ...window,
        observer: { invocationId: declaration.invocationId, initial: false },
      }),
    ).toEqual({});
    expect(
      await findSiblingReleaseMetadata({
        ...window,
        observer: { invocationId: CLI_RUN, initial: true },
      }),
    ).toEqual(latest);

    const verifiedAt = '2026-10-10T10:06:00.000Z';
    await reconcilePublicationCandidate({
      root,
      observerId: declaration.observerId,
      observer: { observe: async () => publishedSnapshot(verifiedAt) },
      now: new Date(verifiedAt),
      ignoreSchedule: true,
    });
    expect(await observerRun(declaration.invocationId)).toMatchObject({
      ...first,
      state: 'verified',
    });
    await declarePublicationCandidate({
      root,
      declaration: makeDeclaration(sha, {
        invocationId: CLI_RUN,
        declaredAt: verifiedAt,
      }),
    });
    expect(await observerRun(CLI_RUN)).toMatchObject(latest);
  });

  test('negative control: absent, unavailable, mismatched or malformed sibling metadata is never fabricated', async () => {
    const root = await tempRoot('devkit-sibling-negative-');
    const { sha, releaseContent } = await createContentFixture();
    const otherSha = 'f'.repeat(40);

    // Missing journal returns empty metadata fail-open.
    expect(
      await findSiblingReleaseMetadata({
        root: path.join(root, 'absent-root'),
        identity: githubDefinition().identity,
        sha,
        version: VERSION,
      }),
    ).toEqual({});

    // Sibling on a different SHA must never leak into this SHA.
    await appendPublicationEvent({
      root,
      run: {
        identity: npmIdentity(),
        invocationId: NPM_RUN_1,
        sha: otherSha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['gates', 'npm'],
        actor: AGENT_ACTOR,
        attemptNumber: 2,
      },
      transition: {
        stage: 'gates',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-10-10T09:50:00.000Z',
      },
    });

    // Sibling on the exact SHA with unavailable content and unknown actor must stay absent.
    await appendPublicationEvent({
      root,
      run: {
        identity: npmIdentity(),
        invocationId: NPM_RUN_3,
        sha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['gates', 'npm'],
        releaseContent: producerNotDeclared(),
        actor: { kind: 'unknown' },
      },
      transition: {
        stage: 'gates',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-10-10T09:55:00.000Z',
      },
    });

    // Inject a journal entry carrying malformed notes (empty notes) and an unstrict
    // extra field on actor (as a newer producer might write) to verify strict fail-open filtering.
    if (releaseContent.status !== 'declared')
      throw new Error('expected declared content');
    const badContent = {
      ...releaseContent,
      units: releaseContent.units.map((unit) => ({
        ...unit,
        notes: { status: 'empty' },
      })),
    };
    await appendObservationEvent(root, {
      eventId: `release-publication-${'d'.repeat(64)}`,
      eventType: 'release.publication/v1',
      occurredAt: '2026-10-10T09:56:00.000Z',
      observation: npmIdentity(),
      invocationId: '70000000-0000-4000-8000-000000000099',
      attemptId: null,
      sha,
      payload: {
        schemaVersion: 1,
        state: 'running',
        stage: 'gates',
        transitionOrdinal: 1,
        plannedStages: ['gates', 'npm'],
        version: VERSION,
        tag: TAG,
        durationMs: null,
        releaseContent: badContent,
        actor: { ...AGENT_ACTOR, futureField: 'ignored-strictly' },
        evidence: { ci: null, release: null },
      },
    });

    // Corrupt journal in a separate root fails open without throwing.
    const corruptRoot = await tempRoot('devkit-sibling-corrupt-');
    const corruptEntries = path.join(corruptRoot, 'state/runtime/observation/entries');
    await mkdir(corruptEntries, { recursive: true });
    await writeFile(
      path.join(corruptEntries, 'v1-00000000000000000001.json'),
      '{not-json',
    );
    expect(
      await findSiblingReleaseMetadata({
        root: corruptRoot,
        identity: githubDefinition().identity,
        sha,
        version: VERSION,
      }),
    ).toEqual({});

    expect(
      await findSiblingReleaseMetadata({
        root,
        identity: githubDefinition().identity,
        sha,
        version: VERSION,
      }),
    ).toEqual({});

    const declared = makeDeclaration(sha);
    await declarePublicationCandidate({ root, declaration: declared });
    const verifiedAt = '2026-10-10T10:00:30.000Z';
    await reconcilePublicationCandidate({
      root,
      observerId: declared.observerId,
      observer: { observe: async () => publishedSnapshot(verifiedAt) },
      now: new Date(verifiedAt),
      ignoreSchedule: true,
    });

    const runs = await readRuns(root);
    const githubRun = runs.find((run) => run.identity.registry === 'github-release');
    expect(githubRun?.state).toBe('verified');
    expect(githubRun?.releaseContent).toEqual({
      status: 'unavailable',
      reason: 'producer-not-declared',
    });
    expect(githubRun?.releaseIntent).toBeUndefined();
    expect(githubRun?.actor).toBeUndefined();
    expect(githubRun?.attemptNumber).toBeUndefined();
  });
});

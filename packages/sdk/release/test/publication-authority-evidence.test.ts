import { expect, test } from 'bun:test';
import { mergePublicationAuthorityEvidence } from '../src/publication/authority-evidence.ts';
import {
  type PublicationAuthoritySnapshot,
  PublicationHeldAuthorityEvidenceSchema,
} from '../src/publication/candidate-contract.ts';

test('refreshing multiple later runs keeps their order, preserves job evidence and refuses an older attempt', () => {
  const primary = PublicationHeldAuthorityEvidenceSchema.parse({
    state: 'succeeded',
    runId: 'primary',
    attempt: 1,
    url: null,
    eventAt: null,
    jobs: [],
  });
  const failedJob = {
    id: 'test-1',
    name: 'test',
    state: 'failed',
    url: null,
    startedAt: null,
    completedAt: null,
  } satisfies PublicationAuthoritySnapshot['ci']['jobs'][number];
  const secondary = {
    ...primary,
    runId: 'secondary',
    state: 'failed',
    jobs: [failedJob],
  } satisfies PublicationAuthoritySnapshot['ci'];
  const other = {
    ...primary,
    runId: 'other',
    state: 'running',
  } satisfies PublicationAuthoritySnapshot['ci'];
  const first = mergePublicationAuthorityEvidence(primary, secondary);
  const second = mergePublicationAuthorityEvidence(first, other);
  const refreshed = mergePublicationAuthorityEvidence(second, secondary);
  expect(refreshed).toEqual(second);
  const rerun = {
    ...secondary,
    attempt: 2,
    state: 'running',
    jobs: [],
  } satisfies PublicationAuthoritySnapshot['ci'];
  const latest = mergePublicationAuthorityEvidence(refreshed, rerun);
  expect(latest.laterRuns.map((run) => run.runId)).toEqual(['secondary', 'other']);
  expect(latest.priorAttempts).toEqual([
    {
      runId: 'secondary',
      attempt: 1,
      state: 'failed',
      url: null,
      eventAt: null,
      jobs: [failedJob],
    },
  ]);
  expect(mergePublicationAuthorityEvidence(latest, secondary)).toEqual(latest);
  expect(mergePublicationAuthorityEvidence(latest, rerun)).toEqual(latest);
  expect(latest.runId).toBe('primary');
  expect(latest.state).toBe('succeeded');
});

test('terminal siblings replace held running copies once and retain jobs, failed attempts and unrelated runs', () => {
  const failedJob = {
    id: 'tests',
    name: 'tests',
    state: 'failed',
    url: null,
    startedAt: null,
    completedAt: null,
  };
  const branch = PublicationHeldAuthorityEvidenceSchema.parse({
    state: 'succeeded',
    runId: 'branch',
    attempt: 2,
    url: null,
    eventAt: null,
    jobs: [],
    laterRuns: [
      {
        state: 'running',
        runId: 'master',
        attempt: 1,
        url: null,
        eventAt: null,
        jobs: [{ ...failedJob, state: 'running' }],
      },
      { state: 'running', runId: 'other', attempt: 1, url: null, eventAt: null },
    ],
    priorAttempts: [
      {
        state: 'failed',
        runId: 'branch',
        attempt: 1,
        url: null,
        eventAt: null,
        jobs: [failedJob],
      },
    ],
  });
  const incoming = {
    ...branch,
    siblingRuns: [
      { state: 'succeeded', runId: 'master', attempt: 1, url: null, eventAt: null },
    ],
  } satisfies PublicationAuthoritySnapshot['ci'];
  const held = mergePublicationAuthorityEvidence(branch, incoming);
  expect(held.runId).toBe('branch');
  expect(held.siblingRuns.map((run) => run.runId)).toEqual(['master']);
  expect(held.siblingRuns[0]).toMatchObject({
    state: 'succeeded',
    jobs: [{ id: 'tests', state: 'running' }],
  });
  expect(held.laterRuns.map((run) => run.runId)).toEqual(['other']);
  expect(held.priorAttempts).toEqual(branch.priorAttempts);
  expect(mergePublicationAuthorityEvidence(held, incoming)).toEqual(held);
});

test('a sibling rerun archives its own failed job history and refuses stale attempt or moving state', () => {
  const failed = PublicationHeldAuthorityEvidenceSchema.parse({
    state: 'succeeded',
    runId: 'primary',
    attempt: 1,
    url: null,
    eventAt: null,
    jobs: [],
    siblingRuns: [
      {
        state: 'failed',
        runId: 'sibling',
        attempt: 1,
        url: null,
        eventAt: null,
        jobs: [
          {
            id: 'job',
            name: 'job',
            state: 'failed',
            url: null,
            startedAt: null,
            completedAt: null,
          },
        ],
      },
    ],
  });
  const rerun = {
    ...failed,
    siblingRuns: [
      { state: 'succeeded', runId: 'sibling', attempt: 2, url: null, eventAt: null },
    ],
  } satisfies PublicationAuthoritySnapshot['ci'];
  const held = mergePublicationAuthorityEvidence(failed, rerun);
  expect(held.siblingRuns).toEqual(rerun.siblingRuns);
  const archived = failed.siblingRuns[0];
  if (!archived) throw new Error('fixture sibling missing');
  expect(held.priorAttempts).toEqual([{ ...archived, jobs: archived.jobs ?? [] }]);
  expect(mergePublicationAuthorityEvidence(held, failed)).toEqual(held);
  const moving = {
    ...rerun,
    siblingRuns: rerun.siblingRuns.map((run) => ({ ...run, state: 'running' })),
  } satisfies PublicationAuthoritySnapshot['ci'];
  expect(mergePublicationAuthorityEvidence(held, moving)).toEqual(held);
});

test('conflicting current provider classifications refuse rather than hiding one identity', () => {
  const held = PublicationHeldAuthorityEvidenceSchema.parse({
    state: 'succeeded',
    runId: 'primary',
    attempt: 1,
    url: null,
    eventAt: null,
    jobs: [],
  });
  const duplicate = {
    runId: 'same-run',
    attempt: 1,
    state: 'succeeded',
    url: null,
    eventAt: null,
  } satisfies PublicationAuthoritySnapshot['ci']['siblingRuns'][number];
  expect(() =>
    mergePublicationAuthorityEvidence(held, {
      ...held,
      siblingRuns: [duplicate],
      supersededRuns: [duplicate],
    }),
  ).toThrow('publication-authority-run-identity-conflict');
  expect(() =>
    mergePublicationAuthorityEvidence(held, {
      ...held,
      siblingRuns: [{ ...duplicate, runId: 'primary' }],
    }),
  ).toThrow('publication-authority-run-identity-conflict');
});

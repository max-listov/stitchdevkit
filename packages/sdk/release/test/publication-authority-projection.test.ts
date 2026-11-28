import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  PublicationAuthoritySnapshotSchema,
  PublicationCandidateDeclarationSchema,
} from '../src/publication/candidate-contract.ts';
import {
  declarePublicationCandidate,
  reconcilePublicationCandidate,
} from '../src/publication/candidate-observer.ts';
import { findPublicationRuns } from '../src/publication/runs-read.ts';

const tempRoot = temporaryRoots();

test('reconcile moves running master into terminal siblings and read projection agrees with settled checkpoint', async () => {
  const root = await tempRoot('publication-projection-');
  const declaration = PublicationCandidateDeclarationSchema.parse({
    schema: 'publication-candidate/v1',
    observerId: 'fixture-package',
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'fixture-package',
      registry: 'github-release',
      packageName: 'fixture-package',
    },
    invocationId: '60000000-0000-4000-8000-000000000006',
    sha: 'c'.repeat(40),
    version: '1.2.3',
    tag: 'v1.2.3',
    declaredAt: '2026-01-01T00:00:00.000Z',
    policy: {
      schema: 'publication-observer-policy/v1',
      id: 'fixture-package',
      provider: 'github-release',
      publicationAuthority: 'provider-registry',
      repository: 'example/fixture-package',
      ciWorkflow: 'ci.yml',
      publicationWorkflow: 'release.yml',
      pollIntervalMs: 10000,
      staleAfterMs: 60000,
      maxBackoffMs: 300000,
    },
  });
  await declarePublicationCandidate({ root, declaration });
  let snapshot = PublicationAuthoritySnapshotSchema.parse({
    observedAt: '2026-01-01T00:00:20.000Z',
    ci: {
      state: 'failed',
      runId: 'branch',
      attempt: 1,
      url: null,
      eventAt: '2026-01-01T00:00:20.000Z',
      jobs: [
        {
          id: 'failed-test',
          name: 'test',
          state: 'failed',
          url: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    },
    publication: {
      state: 'succeeded',
      runId: 'publish',
      attempt: 1,
      url: null,
      eventAt: null,
      jobs: [],
    },
    registry: {
      state: 'published',
      releaseId: 'release',
      url: null,
      eventAt: null,
      digest: 'b'.repeat(64),
    },
  });
  const refresh = () =>
    reconcilePublicationCandidate({
      root,
      observerId: declaration.observerId,
      observer: { observe: async () => snapshot },
      now: new Date(snapshot.observedAt),
      ignoreSchedule: true,
      refreshSettled: true,
    });
  await refresh();
  snapshot = {
    ...snapshot,
    observedAt: '2026-01-01T00:01:00.000Z',
    ci: {
      ...snapshot.ci,
      state: 'succeeded',
      attempt: 2,
      eventAt: '2026-01-01T00:01:00.000Z',
      jobs: [
        {
          ...snapshot.ci.jobs[0],
          id: 'passed-test',
          name: 'test',
          state: 'succeeded',
          url: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    },
  };
  await refresh();
  const branch = snapshot.ci;
  snapshot = {
    ...snapshot,
    observedAt: '2026-01-01T00:02:00.000Z',
    ci: {
      ...snapshot.ci,
      runId: 'master',
      attempt: 1,
      state: 'running',
      eventAt: '2026-01-01T00:02:00.000Z',
      jobs: [],
      siblingRuns: [
        {
          runId: 'branch',
          attempt: 2,
          state: 'succeeded',
          url: null,
          eventAt: branch.eventAt,
        },
      ],
    },
  };
  const running = await refresh();
  if (running.status !== 'observed') throw new Error('expected running observation');
  expect(running.checkpoint.coordination.ci.laterRuns).toMatchObject([
    { runId: 'master', state: 'running' },
  ]);
  snapshot = {
    ...snapshot,
    observedAt: '2026-01-01T00:03:00.000Z',
    ci: {
      ...branch,
      siblingRuns: [
        {
          runId: 'master',
          attempt: 1,
          state: 'succeeded',
          url: null,
          eventAt: '2026-01-01T00:03:00.000Z',
        },
        {
          runId: 'other',
          attempt: 1,
          state: 'succeeded',
          url: null,
          eventAt: '2026-01-01T00:03:00.000Z',
        },
      ],
    },
  };
  const terminal = await refresh();
  if (terminal.status !== 'observed') throw new Error('expected terminal observation');
  const coordination = terminal.checkpoint.coordination;
  expect(coordination.ci).toMatchObject({
    runId: 'branch',
    attempt: 2,
    state: 'succeeded',
    laterRuns: [],
    siblingRuns: [
      { runId: 'master', state: 'succeeded' },
      { runId: 'other', state: 'succeeded' },
    ],
    priorAttempts: [
      {
        runId: 'branch',
        attempt: 1,
        state: 'failed',
        jobs: [{ id: 'failed-test', state: 'failed' }],
      },
    ],
  });
  expect(coordination.health).toMatchObject({ status: 'settled', nextPollAt: null });
  const page = await findPublicationRuns({
    root,
    projectId: 'fixture-package',
    version: '1.2.3',
  });
  expect(page.complete).toBe(true);
  expect(page.runs).toHaveLength(1);
  expect(page.runs[0]?.state).toBe('verified');
  expect(page.runs[0]?.evidence.coordination).toEqual(coordination);
  const repeated = await refresh();
  expect(repeated.status === 'observed' && repeated.appended).toBe(false);
  const settled = await reconcilePublicationCandidate({
    root,
    observerId: declaration.observerId,
    observer: {
      observe: async () => {
        throw new Error('settled timer must not read provider');
      },
    },
    now: new Date('2026-01-01T01:00:00.000Z'),
  });
  expect(settled.status).toBe('settled');
});

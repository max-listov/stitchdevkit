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
import { retirePublicationCandidate } from '../src/publication/candidate-retire.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';

const tempRoot = temporaryRoots();
const now = new Date('2026-10-07T01:00:00.000Z');
const declared = PublicationCandidateDeclarationSchema.parse({
  schema: 'publication-candidate/v1',
  observerId: 'example-stable',
  identity: {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'example',
    registry: 'github-release',
    packageName: 'example',
  },
  invocationId: '60000000-0000-4000-8000-000000000001',
  sha: 'a'.repeat(40),
  version: '1.2.3',
  tag: 'v1.2.3',
  declaredAt: now.toISOString(),
  policy: {
    schema: 'publication-observer-policy/v1',
    id: 'example-stable',
    provider: 'github-release',
    publicationAuthority: 'provider-registry',
    repository: 'example/library',
    ciWorkflow: 'ci.yml',
    publicationWorkflow: 'release.yml',
    pollIntervalMs: 10000,
    staleAfterMs: 60000,
    maxBackoffMs: 300000,
  },
});

/*
 * What the GitHub observer reports: CI green on the declared commit; a release published from
 * another commit is `unknown` to it, with its id and publication time.
 */
function authority(
  tag: { state: 'absent' | 'present'; sha: string | null },
  published: boolean,
) {
  return PublicationAuthoritySnapshotSchema.parse({
    observedAt: now.toISOString(),
    tag,
    ci: {
      state: 'succeeded',
      runId: '1',
      attempt: 1,
      url: 'https://example.invalid/ci/1',
      eventAt: now.toISOString(),
      jobs: [],
      supersededRuns: [],
    },
    publication: {
      state: 'queued',
      runId: null,
      attempt: null,
      url: null,
      eventAt: null,
      jobs: [],
      supersededRuns: [],
    },
    registry: published
      ? {
          state: tag.sha === 'a'.repeat(40) ? 'published' : 'unknown',
          releaseId: '9',
          url: 'https://example.invalid/releases/v1.2.3',
          eventAt: now.toISOString(),
          digest: null,
        }
      : { state: 'absent', releaseId: null, url: null, eventAt: null, digest: null },
  });
}

async function stuckCandidate(): Promise<string> {
  const root = await tempRoot('candidate-retire-');
  await declarePublicationCandidate({ root, declaration: declared });
  await reconcilePublicationCandidate({
    root,
    observerId: declared.observerId,
    observer: { observe: async () => authority({ state: 'absent', sha: null }, false) },
    now,
    ignoreSchedule: true,
  });
  return root;
}

const request = {
  observerId: declared.observerId,
  expectedInvocationId: declared.invocationId,
  expectedSha: declared.sha,
  reason: 'the release commit was fixed on top and tagged',
};

test('a candidate whose version was published from another commit is retired, and the next one is accepted', async () => {
  const root = await stuckCandidate();
  const elsewhere = {
    observe: async () => authority({ state: 'present', sha: 'b'.repeat(40) }, true),
  };
  const outcome = await retirePublicationCandidate({
    root,
    request,
    observer: elsewhere,
    now,
  });
  expect(outcome.status).toBe('retired');
  expect(outcome.checkpoint.coordination.retired?.tagSha).toBe('b'.repeat(40));
  const page = await readPublicationRuns({ root });
  if (page.status !== 'ok') throw new Error('publication page unavailable');
  expect(
    page.runs.find((run) => run.invocationId === declared.invocationId)?.state,
  ).not.toBe('running');
  expect(
    (await retirePublicationCandidate({ root, request, observer: elsewhere, now }))
      .status,
  ).toBe('already-retired');
  const nextVersion = {
    ...declared,
    invocationId: '60000000-0000-4000-8000-000000000002',
    sha: 'c'.repeat(40),
    version: '1.2.4',
    tag: 'v1.2.4',
  };
  await declarePublicationCandidate({ root, declaration: nextVersion });
});

test('a candidate still on its way to publication is not retired', async () => {
  const root = await stuckCandidate();
  for (const observer of [
    { observe: async () => authority({ state: 'absent', sha: null }, false) },
    { observe: async () => authority({ state: 'present', sha: 'b'.repeat(40) }, false) },
    { observe: async () => authority({ state: 'present', sha: 'a'.repeat(40) }, true) },
  ])
    await expect(
      retirePublicationCandidate({ root, request, observer, now }),
    ).rejects.toThrow('publication-retire-requires-tag-elsewhere-and-published');
});

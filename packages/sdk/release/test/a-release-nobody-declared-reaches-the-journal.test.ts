import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runPublicationCandidate } from '../src/publication/candidate-cli.ts';
import {
  PublicationAuthoritySnapshotSchema,
  PublicationCandidateDeclarationSchema,
  PublicationCandidateOutcomeSchema,
  PublicationObserverDefinitionSchema,
} from '../src/publication/candidate-contract.ts';
import type { PublicationRegistryReader } from '../src/publication/candidate-discovery.ts';
import { nextRegistryRelease } from '../src/publication/candidate-discovery.ts';
import { declarePublicationCandidate } from '../src/publication/candidate-observer.ts';
import { retirePublicationCandidate } from '../src/publication/candidate-retire.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';

const tempRoot = temporaryRoots();
const now = new Date('2026-10-07T01:00:00.000Z');
const definition = PublicationObserverDefinitionSchema.parse({
  identity: {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'example',
    registry: 'github-release',
    packageName: 'example',
  },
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

/* Published out of order on purpose: the registry lists by time, the observer follows versions. */
const registry: PublicationRegistryReader = {
  publishedReleases: async () => [
    { tag: 'v1.3.0', version: '1.3.0' },
    { tag: 'v1.2.5', version: '1.2.5' },
    { tag: 'v1.2.3', version: '1.2.3' },
    { tag: 'v1.2.4', version: '1.2.4' },
  ],
  tagCommit: async (_, tag) => (tag === 'v1.2.4' ? 'd'.repeat(40) : 'e'.repeat(40)),
};

/* A provider that has not seen the declared commit yet: the candidate stays running. */
const pending = {
  observe: async () =>
    PublicationAuthoritySnapshotSchema.parse({
      observedAt: now.toISOString(),
      tag: { state: 'absent', sha: null },
      ci: {
        state: 'queued',
        runId: null,
        attempt: null,
        url: null,
        eventAt: null,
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
      registry: {
        state: 'absent',
        releaseId: null,
        url: null,
        eventAt: null,
        digest: null,
      },
    }),
};

async function reconcile(root: string) {
  const lines: string[] = [];
  await runPublicationCandidate({
    args: ['reconcile', '--observer', definition.policy.id],
    root,
    observers: [definition],
    observer: pending,
    registry,
    now,
    write: (line) => lines.push(line),
  });
  return PublicationCandidateOutcomeSchema.parse(JSON.parse(lines.join('')));
}

test('an observer that followed nothing starts at the newest published release', async () => {
  const root = await tempRoot('candidate-discovery-');
  const outcome = await reconcile(root);
  expect(outcome.status).toBe('declared');
  if (outcome.status !== 'declared') throw new Error('not declared');
  expect(outcome.checkpoint.declaration.version).toBe('1.3.0');
  expect(outcome.checkpoint.declaration.sha).toBe('e'.repeat(40));
  const page = await readPublicationRuns({ root });
  if (page.status !== 'ok') throw new Error('publication page unavailable');
  expect(page.runs.map((run) => run.version)).toEqual(['1.3.0']);
});

test('after a finished candidate the next version above it is declared, and nothing while one runs', async () => {
  const root = await tempRoot('candidate-discovery-');
  const followed = PublicationCandidateDeclarationSchema.parse({
    schema: 'publication-candidate/v1',
    observerId: definition.policy.id,
    identity: definition.identity,
    invocationId: '60000000-0000-4000-8000-000000000001',
    sha: 'a'.repeat(40),
    version: '1.2.3',
    tag: 'v1.2.3',
    policy: definition.policy,
    declaredAt: now.toISOString(),
  });
  await declarePublicationCandidate({ root, declaration: followed });
  expect((await reconcile(root)).status).toBe('observed');

  await retirePublicationCandidate({
    root,
    request: {
      observerId: followed.observerId,
      expectedInvocationId: followed.invocationId,
      expectedSha: followed.sha,
      reason: 'published from another commit',
    },
    observer: {
      observe: async () => ({
        ...(await pending.observe()),
        tag: { state: 'present', sha: 'b'.repeat(40) },
        registry: {
          state: 'unknown',
          releaseId: '9',
          url: 'https://example.invalid/releases/v1.2.3',
          eventAt: now.toISOString(),
          digest: null,
        },
      }),
    },
    now,
  });
  const next = await reconcile(root);
  expect(next.status).toBe('declared');
  if (next.status !== 'declared') throw new Error('not declared');
  expect(next.checkpoint.declaration.version).toBe('1.2.4');
  expect(next.checkpoint.declaration.sha).toBe('d'.repeat(40));
  expect((await reconcile(root)).status).toBe('observed');
});

test('a version that is not semver is never followed', () => {
  expect(
    nextRegistryRelease(
      [
        { tag: 'nightly', version: 'nightly' },
        { tag: 'v2.0.0', version: '2.0.0' },
      ],
      '1.0.0',
    )?.version,
  ).toBe('2.0.0');
});

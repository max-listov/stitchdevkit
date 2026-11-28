import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runPublicationCandidate } from '../src/publication/candidate-cli.ts';
import {
  PublicationAuthoritySnapshotSchema,
  PublicationCandidateDeclarationSchema,
} from '../src/publication/candidate-contract.ts';
import {
  declarePublicationCandidate,
  reconcilePublicationCandidate,
} from '../src/publication/candidate-observer.ts';
import {
  readPublicationCandidateCheckpoint,
  writePublicationCandidateCheckpoint,
} from '../src/publication/candidate-storage.ts';
import { supersedePublicationCandidate } from '../src/publication/candidate-supersede.ts';
import { describePublicationRun } from '../src/publication/projection.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';

const tempRoot = temporaryRoots();

const now = new Date('2026-09-28T08:00:00.000Z');
const old = PublicationCandidateDeclarationSchema.parse({
  schema: 'publication-candidate/v1',
  observerId: 'example-stable',
  identity: {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'example',
    registry: 'github-release',
    packageName: 'example',
  },
  invocationId: '50000000-0000-4000-8000-000000000001',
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
const next = {
  ...old,
  sha: 'b'.repeat(40),
  invocationId: '50000000-0000-4000-8000-000000000002',
};
const request = {
  expectedInvocationId: old.invocationId,
  expectedSha: old.sha,
  declaration: next,
  reason: 'include an accepted correctness fix',
};
const snapshot = PublicationAuthoritySnapshotSchema.parse({
  observedAt: now.toISOString(),
  tag: { state: 'absent', sha: null },
  ci: {
    state: 'succeeded',
    runId: '123',
    attempt: 1,
    url: 'https://example.invalid/ci/123',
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
  registry: { state: 'absent', releaseId: null, url: null, eventAt: null, digest: null },
});

async function fixture(action: (root: string) => Promise<void>) {
  const root = await tempRoot('candidate-supersede-');
  await declarePublicationCandidate({ root, declaration: old });
  await reconcilePublicationCandidate({
    root,
    observerId: old.observerId,
    observer: { observe: async () => snapshot },
    now,
    ignoreSchedule: true,
  });
  await action(root);
}

test('pre-tag replacement retains CI truth, links both candidates and replays exactly once', () =>
  fixture(async (root) => {
    const observer = { observe: async () => snapshot };
    expect(
      (await supersedePublicationCandidate({ root, request, observer, now })).status,
    ).toBe('declared');
    expect(
      (await supersedePublicationCandidate({ root, request, observer, now })).status,
    ).toBe('already-superseded');
    const checkpoint = await readPublicationCandidateCheckpoint({
      root,
      observerId: old.observerId,
    });
    expect(checkpoint?.declaration.sha).toBe(next.sha);
    expect(checkpoint?.supersedes?.previousInvocationId).toBe(old.invocationId);
    const page = await readPublicationRuns({ root });
    if (page.status !== 'ok') throw new Error('publication page unavailable');
    const previous = page.runs.find((run) => run.invocationId === old.invocationId);
    expect(previous?.state).toBe('superseded');
    expect(previous?.evidence.coordination?.ci.state).toBe('succeeded');
    expect(previous?.evidence.coordination?.ci.runId).toBe('123');
    expect(previous?.evidence.coordination?.supersededBy?.reason).toBe(request.reason);
    expect(previous?.stages.filter((stage) => stage.state === 'superseded')).toHaveLength(
      1,
    );
    if (!previous) throw new Error('missing previous run');
    expect(describePublicationRun(previous)).toContain('superseded');
    await expect(
      supersedePublicationCandidate({
        root,
        request: { ...request, reason: 'changed request' },
        observer,
        now,
      }),
    ).rejects.toThrow('stale-candidate');
  }));

test('a tag, a scheduled publisher, registry activity and missing evidence all refuse replacement', () =>
  fixture(async (root) => {
    const variants = [
      { ...snapshot, tag: { state: 'present', sha: old.sha } },
      { ...snapshot, tag: undefined },
      { ...snapshot, publication: { ...snapshot.publication, runId: '456' } },
      { ...snapshot, publication: { ...snapshot.publication, state: 'running' } },
      { ...snapshot, registry: { ...snapshot.registry, state: 'publishing' } },
    ];
    for (const variant of variants) {
      const observed = PublicationAuthoritySnapshotSchema.parse(variant);
      await expect(
        supersedePublicationCandidate({
          root,
          request,
          observer: { observe: async () => observed },
          now,
        }),
      ).rejects.toThrow('publication-started-or-unproven');
      expect(
        (await readPublicationCandidateCheckpoint({ root, observerId: old.observerId }))
          ?.declaration.sha,
      ).toBe(old.sha);
    }
  }));

test('replacement resumes after the old checkpoint closed but the new checkpoint did not commit', () =>
  fixture(async (root) => {
    const previous = await readPublicationCandidateCheckpoint({
      root,
      observerId: old.observerId,
    });
    if (!previous) throw new Error('missing old checkpoint');
    const observer = { observe: async () => snapshot };
    await supersedePublicationCandidate({ root, request, observer, now });
    const replacement = await readPublicationCandidateCheckpoint({
      root,
      observerId: old.observerId,
    });
    if (!replacement?.supersedes) throw new Error('missing replacement link');
    await writePublicationCandidateCheckpoint(root, {
      ...previous,
      coordination: { ...previous.coordination, supersededBy: replacement.supersedes },
    });
    await expect(
      declarePublicationCandidate({ root, declaration: next }),
    ).rejects.toThrow('pending-use-supersede');
    await supersedePublicationCandidate({ root, request, observer, now });
    const page = await readPublicationRuns({ root });
    if (page.status !== 'ok') throw new Error('unreadable ledger');
    expect(page.runs).toHaveLength(2);
    expect(
      page.runs
        .find((run) => run.invocationId === old.invocationId)
        ?.stages.filter((stage) => stage.state === 'superseded'),
    ).toHaveLength(1);
  }));

test('CLI replacement shares the reconcile fence and preserves the winning checkpoint', () =>
  fixture(async (root) => {
    let finish: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const observed = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const reconcile = reconcilePublicationCandidate({
      root,
      observerId: old.observerId,
      now,
      ignoreSchedule: true,
      observer: {
        observe: async () => {
          entered?.();
          await release;
          return snapshot;
        },
      },
    });
    await observed;
    let complete = false;
    const replace = runPublicationCandidate({
      root,
      observers: [{ identity: old.identity, policy: old.policy }],
      observer: { observe: async () => snapshot },
      now,
      args: [
        'supersede',
        '--observer',
        old.observerId,
        '--expected-run',
        old.invocationId,
        '--expected-sha',
        old.sha,
        '--run',
        next.invocationId,
        '--sha',
        next.sha,
        '--version',
        next.version,
        '--tag',
        next.tag,
        '--reason',
        request.reason,
      ],
      write: () => {},
    }).then(() => {
      complete = true;
    });
    // sleeps: a quiet window: the reconciliation must stay incomplete while the observer is held.
    await Bun.sleep(40);
    expect(complete).toBe(false);
    finish?.();
    await Promise.all([reconcile, replace]);
    expect(
      (await readPublicationCandidateCheckpoint({ root, observerId: old.observerId }))
        ?.declaration.sha,
    ).toBe(next.sha);
  }));

test('CLI measures authority freshness after the provider request completes', () =>
  fixture(async (root) => {
    const result = await runPublicationCandidate({
      root,
      observers: [{ identity: old.identity, policy: old.policy }],
      observer: {
        observe: async () => {
          // sleeps: an observer slower than the supersede window, which is the condition under test.
          await Bun.sleep(1100);
          return { ...snapshot, observedAt: new Date().toISOString() };
        },
      },
      args: [
        'supersede',
        '--observer',
        old.observerId,
        '--expected-run',
        old.invocationId,
        '--expected-sha',
        old.sha,
        '--run',
        next.invocationId,
        '--sha',
        next.sha,
        '--version',
        next.version,
        '--tag',
        next.tag,
        '--reason',
        request.reason,
      ],
      write: () => {},
    });
    expect(result).toBe(0);
    expect(
      (await readPublicationCandidateCheckpoint({ root, observerId: old.observerId }))
        ?.declaration.sha,
    ).toBe(next.sha);
  }));

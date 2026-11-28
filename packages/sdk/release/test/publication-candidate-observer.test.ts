import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import packageMetadata from '../../package.json' with { type: 'json' };
import { runPublicationCandidate } from '../src/publication/candidate-cli.ts';
import {
  type PublicationAuthoritySnapshot,
  PublicationCandidateCheckpointSchema,
  type PublicationCandidateDeclaration,
  PublicationCandidateOutcomeSchema,
  type PublicationObserverDefinition,
} from '../src/publication/candidate-contract.ts';
import type { PublicationRegistryReader } from '../src/publication/candidate-discovery.ts';
import {
  declarePublicationCandidate,
  reconcilePublicationCandidate,
} from '../src/publication/candidate-observer.ts';
import { readPublicationCandidateCheckpoint } from '../src/publication/candidate-storage.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import { runPublicationRunsRead } from '../src/publication/runs-read-cli.ts';
import { readDeclaredReleaseContent } from '../src/release/content.ts';
import { sealReleaseIntentDeclaration } from '../src/release/intent-evidence.ts';
import { initializeReleaseContentFixture } from './fixtures/release-content.ts';

const tempRoot = temporaryRoots();
const SHA = 'a'.repeat(40);
const RUN = '50000000-0000-4000-8000-000000000005';

async function root(): Promise<string> {
  const value = await tempRoot('devkit-publication-candidate-');
  return value;
}

function definition(): PublicationObserverDefinition {
  return {
    policy: {
      schema: 'publication-observer-policy/v1',
      id: 'example-package',
      provider: 'github-release',
      publicationAuthority: 'provider-registry',
      repository: 'example/example-package',
      ciWorkflow: 'ci.yml',
      publicationWorkflow: 'release.yml',
      pollIntervalMs: 10_000,
      staleAfterMs: 60_000,
      maxBackoffMs: 300_000,
    },
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-package',
      registry: 'github-release',
      packageName: 'example-package',
    },
  };
}

function declaration(at = '2026-08-28T09:00:00.000Z'): PublicationCandidateDeclaration {
  const declared = definition();
  return {
    schema: 'publication-candidate/v1',
    observerId: declared.policy.id,
    identity: declared.identity,
    invocationId: RUN,
    sha: SHA,
    version: '1.2.3',
    tag: 'v1.2.3',
    policy: declared.policy,
    declaredAt: at,
  };
}

/** The refresh cases are about the one-shot read, not the window that precedes it. */
function withoutRerunWindow(): PublicationCandidateDeclaration {
  const declared = declaration();
  return { ...declared, policy: { ...declared.policy, rerunWindowMs: 0 } };
}

function authority(input: {
  observedAt: string;
  ci: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped' | 'unknown';
  publication:
    | 'queued'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'skipped'
    | 'unknown';
  registry?: 'absent' | 'publishing' | 'published' | 'failed' | 'cancelled' | 'unknown';
  attempt?: number;
  /** The provider's run identity, when a case is about which run answered. */
  ciRunId?: string;
}): PublicationAuthoritySnapshot {
  const phase = (
    state: PublicationAuthoritySnapshot['ci']['state'],
    workflow: string,
  ): PublicationAuthoritySnapshot['ci'] => ({
    state,
    runId:
      state === 'queued'
        ? null
        : workflow === 'ci' && input.ciRunId !== undefined
          ? input.ciRunId
          : `${workflow}-run`,
    attempt: state === 'queued' ? null : (input.attempt ?? 1),
    url: state === 'queued' ? null : `https://example.invalid/${workflow}`,
    eventAt: input.observedAt,
    jobs: [],
    supersededRuns: [],
    siblingRuns: [],
  });
  const registry = input.registry ?? 'absent';
  return {
    observedAt: input.observedAt,
    ci: phase(input.ci, 'ci'),
    publication: phase(input.publication, 'publish'),
    registry: {
      state: registry,
      releaseId: registry === 'published' ? 'release-1' : null,
      url: registry === 'published' ? 'https://example.invalid/release' : null,
      eventAt: registry === 'published' ? input.observedAt : null,
      digest: registry === 'published' ? 'b'.repeat(64) : null,
    },
  };
}

async function writeStaleHealth(
  target: string,
  checkpoint: NonNullable<Awaited<ReturnType<typeof readPublicationCandidateCheckpoint>>>,
): Promise<void> {
  const file = path.join(target, 'coordination', 'example-package.json');
  await writeFile(
    file,
    `${JSON.stringify(
      {
        ...checkpoint,
        coordination: {
          ...checkpoint.coordination,
          health: {
            ...checkpoint.coordination.health,
            status: 'stale',
            consecutiveFailures: 4,
            detail: 'GitHub observation failed: gh timed out after 3000ms',
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

async function runs(target: string) {
  const page = await readPublicationRuns({ root: target });
  if (page.status !== 'ok') throw new Error('Expected publication runs');
  return page.runs;
}

describe('a declared publication candidate is observed rather than inferred', () => {
  test('the provider observer retains source content and sealed composition through the native reader', async () => {
    const target = await root();
    const repositoryRoot = await root();
    const sha = await initializeReleaseContentFixture(repositoryRoot);
    const releaseContent = await readDeclaredReleaseContent({ repositoryRoot, sha });
    const releaseIntent = sealReleaseIntentDeclaration({
      schemaVersion: 2,
      purpose: { status: 'declared', text: 'Deliver the declared package changes.' },
      workItems: { status: 'none' },
      workItemTransitions: { status: 'unknown', reason: 'not-declared' },
      provenance: { kind: 'human-authored', declaredAt: '2026-08-28T09:00:00.000Z' },
    });
    const declared = { ...withoutRerunWindow(), sha, releaseContent, releaseIntent };
    await declarePublicationCandidate({ root: target, declaration: declared });
    const at = '2026-08-28T09:00:20.000Z';
    const outcome = await reconcilePublicationCandidate({
      root: target,
      observerId: declared.observerId,
      observer: {
        observe: async () =>
          authority({
            observedAt: at,
            ci: 'succeeded',
            publication: 'succeeded',
            registry: 'published',
          }),
      },
      now: new Date(at),
      ignoreSchedule: true,
    });
    expect(outcome.status).toBe('observed');
    let page: unknown;
    expect(
      await runPublicationRunsRead({
        root: target,
        args: ['--version', declared.version],
        write: (bytes) => {
          page = JSON.parse(bytes);
        },
      }),
    ).toBe(0);
    expect(page).toMatchObject({
      status: 'ok',
      complete: true,
      runs: [{ sha, state: 'verified', releaseContent, releaseIntent }],
    });
  });

  test('a scheduled reconcile is cleanly idle before a candidate exists', async () => {
    const target = await root();
    await expect(
      reconcilePublicationCandidate({
        root: target,
        observerId: definition().policy.id,
        observer: {
          observe: async () =>
            authority({
              observedAt: '2026-08-28T09:00:00.000Z',
              ci: 'queued',
              publication: 'queued',
            }),
        },
      }),
    ).resolves.toEqual({
      schema: 'publication-candidate-outcome/v1',
      status: 'idle',
      observerId: 'example-package',
    });
  });

  test('appears before CI exists and ordinary undeclared CI creates no run', async () => {
    const target = await root();
    expect(await runs(target)).toEqual([]);

    await declarePublicationCandidate({ root: target, declaration: declaration() });

    const observed = await runs(target);
    expect(observed).toHaveLength(1);
    expect(observed[0]?.stage).toBe('intent');
    expect(observed[0]?.state).toBe('running');
    expect(observed[0]?.evidence.coordination?.ci.state).toBe('unknown');
  });

  test('CI success alone remains running until exact registry evidence exists', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });

    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'succeeded',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });

    const current = (await runs(target))[0];
    expect(current?.stage).toBe('publish');
    expect(current?.state).toBe('running');
    expect(current?.evidence.coordination?.registry.state).toBe('absent');
  });

  test('the exact CI attempt and exact registry result produce one verified run', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    const snapshot = authority({
      observedAt: '2026-08-28T09:00:20.000Z',
      ci: 'succeeded',
      publication: 'succeeded',
      registry: 'published',
      attempt: 2,
    });
    const observer = {
      async observe() {
        return snapshot;
      },
    };

    const first = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const retry = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:40.000Z'),
    });

    expect(first.status === 'observed' && first.appended).toBe(true);
    expect(retry.status === 'observed' && retry.appended).toBe(false);
    const current = (await runs(target))[0];
    expect(current?.state).toBe('verified');
    expect(current?.evidence.coordination?.ci.attempt).toBe(2);
    expect(current?.evidence.release).toBe('https://example.invalid/release');
  });

  test('cancelled CI is explicit and never becomes a registry verdict', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'cancelled',
            publication: 'queued',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });

    const current = (await runs(target))[0];
    expect(current?.state).toBe('failed');
    expect(current?.evidence.coordination?.ci.state).toBe('cancelled');
    expect(current?.evidence.coordination?.registry.state).toBe('absent');
  });

  test('provider loss survives restart with bounded backoff and honest freshness', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:10.000Z',
            ci: 'running',
            publication: 'queued',
          });
        },
      },
      now: new Date('2026-08-28T09:00:10.000Z'),
    });

    const unavailable = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          throw new Error('provider unavailable');
        },
      },
      now: new Date('2026-08-28T09:01:20.000Z'),
    });
    expect(unavailable.status).toBe('observed');
    const recovered = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(recovered?.coordination.health.status).toBe('stale');
    expect(recovered?.coordination.health.consecutiveFailures).toBe(1);
    /*
     * Read without a clock, so the reading verdict is added to the stored reason
     * rather than replacing it: this fixture's observation is months old against
     * the real one, and both statements are true of it.
     */
    expect(recovered?.coordination.health.detail).toContain('provider unavailable');
    expect(recovered?.coordination.health.nextPollAt).toBe('2026-08-28T09:01:30.000Z');
  });

  test('a different candidate cannot replace a running declaration', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await expect(
      declarePublicationCandidate({
        root: target,
        declaration: { ...declaration(), sha: 'c'.repeat(40) },
      }),
    ).rejects.toThrow('already has a non-terminal candidate');
  });

  test('a second run of the same commit does not unsay a succeeded stage', async () => {
    /*
     * Reported by a consumer with the measurement on a real release: the package
     * was in the registry at 06:49:56Z and the ci stage read `running` until
     * 06:52:48Z, because a second run of the same commit started at 06:49:25Z —
     * the provider lists runs newest-first and the observer took the newest.
     *
     * The release flow that produces the second run gates a commit on a branch and
     * then fast-forwards a trunk onto it, but nothing about that shape is encoded
     * here: what is read is run identity, which every provider has.
     */
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'running',
            ciRunId: 'branch-run',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });

    /* The trunk's run of the same commit: a different id, and still in flight. */
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:40.000Z',
            ci: 'running',
            publication: 'running',
            ciRunId: 'trunk-run',
          });
        },
      },
      now: new Date('2026-08-28T09:00:40.000Z'),
      ignoreSchedule: true,
    });
    const held = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(held?.coordination.ci.state).toBe('succeeded');
    expect(held?.coordination.ci.runId).toBe('branch-run');
    /* And the other run is kept rather than dropped: a later failure is news. */
    expect(held?.coordination.ci.laterRuns).toEqual([
      {
        runId: 'trunk-run',
        attempt: 1,
        state: 'running',
        url: 'https://example.invalid/ci',
        eventAt: '2026-08-28T09:00:40.000Z',
      },
    ]);
    /*
     * And the ledger says the same: the run's own state is about the stage it is
     * on — publish, still running — while the ci evidence it carries stays
     * succeeded. Asserting the run state here would be asserting the wrong number.
     */
    expect((await runs(target)).at(-1)?.evidence.coordination?.ci.state).toBe(
      'succeeded',
    );
  });

  test('the same run seen again adds nothing, so the ledger stops growing', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    const see = async (at: string, ciRunId: string, ci: 'succeeded' | 'running') =>
      reconcilePublicationCandidate({
        root: target,
        observerId: 'example-package',
        observer: {
          async observe() {
            return authority({
              observedAt: at,
              ci,
              publication: 'running',
              ciRunId,
            });
          },
        },
        now: new Date(at),
        ignoreSchedule: true,
      });
    await see('2026-08-28T09:00:20.000Z', 'branch-run', 'succeeded');
    await see('2026-08-28T09:00:40.000Z', 'trunk-run', 'running');
    const before = (await runs(target)).length;
    await see('2026-08-28T09:00:50.000Z', 'trunk-run', 'running');
    await see('2026-08-28T09:01:00.000Z', 'trunk-run', 'running');
    const held = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(held?.coordination.ci.laterRuns).toHaveLength(1);
    expect((await runs(target)).length).toBe(before);
  });

  test('before anything succeeded, the newest run is still the best information', async () => {
    /*
     * The bound on the rule, and the case that tells the guard apart from holding
     * the first run forever. With no succeeded answer yet there is nothing to
     * protect: a branch run that was cancelled and superseded would otherwise pin
     * the stage on a run nobody is going to finish.
     */
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'running',
            publication: 'queued',
            ciRunId: 'branch-run',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:40.000Z',
            ci: 'succeeded',
            publication: 'queued',
            ciRunId: 'trunk-run',
          });
        },
      },
      now: new Date('2026-08-28T09:00:40.000Z'),
      ignoreSchedule: true,
    });
    const held = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(held?.coordination.ci.state).toBe('succeeded');
    expect(held?.coordination.ci.runId).toBe('trunk-run');
    expect(held?.coordination.ci.laterRuns).toEqual([]);
  });

  test('a re-run of the same run does unsay it, because that is what a re-run is for', async () => {
    /*
     * The counterexample checked before the rule was written. Re-running increments
     * the attempt of the same run id, and a re-run exists because somebody doubted
     * the green — so this regression is legitimate and must survive the fix.
     */
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'running',
            ciRunId: 'branch-run',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:40.000Z',
            ci: 'failed',
            publication: 'running',
            ciRunId: 'branch-run',
            attempt: 2,
          });
        },
      },
      now: new Date('2026-08-28T09:00:40.000Z'),
      ignoreSchedule: true,
    });
    const held = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(held?.coordination.ci.state).toBe('failed');
    expect(held?.coordination.ci.attempt).toBe(2);
    expect(held?.coordination.ci.laterRuns).toEqual([]);
  });

  test('a settled candidate is never asked again, and the provider is not reached', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return authority({
          observedAt: '2026-08-28T09:00:20.000Z',
          ci: 'succeeded',
          publication: 'succeeded',
          registry: 'published',
        });
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    expect(asked).toBe(1);

    /*
     * Long past the poll interval, and with the schedule explicitly ignored: this
     * is the shape the timer produces, and the shape that ran every ten seconds
     * for seventeen days on a published release.
     */
    const outcome = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-29T09:00:00.000Z'),
      ignoreSchedule: true,
    });
    expect(outcome.status).toBe('settled');
    expect(asked).toBe(1);
    /*
     * One write, to close the health, and no ledger transition: the answer did
     * not change, so `lastTransitionKey` still names the transition that was
     * appended.
     */
    const closed = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(closed?.coordination.health.status).toBe('settled');
    expect(closed?.coordination.health.nextPollAt).toBeNull();
    expect(closed?.updatedAt).toBe('2026-08-29T09:00:00.000Z');
    expect(closed?.lastTransitionKey).toBe(
      (
        await readPublicationCandidateCheckpoint({
          root: target,
          observerId: 'example-package',
        })
      )?.lastTransitionKey,
    );

    /* And the reconcile after that writes nothing at all. */
    const again = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-30T09:00:00.000Z'),
      ignoreSchedule: true,
    });
    expect(again.status).toBe('settled');
    expect(asked).toBe(1);
    const current = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(current?.updatedAt).toBe('2026-08-29T09:00:00.000Z');
    /* One run per version, carrying its latest state: the intent and the CI
     * transitions are its history, not separate runs. */
    expect((await runs(target)).map((run) => run.state)).toEqual(['verified']);
  });

  test('an explicit one-shot refresh records a successful rerun without reopening polling', async () => {
    const target = await root();
    await declarePublicationCandidate({
      root: target,
      declaration: withoutRerunWindow(),
    });
    let attempt = 1;
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return authority({
          observedAt:
            attempt === 1 ? '2026-08-28T09:00:20.000Z' : '2026-08-28T09:10:00.000Z',
          ci: attempt === 1 ? 'failed' : 'succeeded',
          publication: attempt === 1 ? 'queued' : 'succeeded',
          registry: attempt === 1 ? 'absent' : 'published',
          attempt,
          ciRunId: 'same-provider-run',
        });
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const closed = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:30.000Z'),
    });
    expect(closed.status).toBe('settled');
    expect(asked).toBe(1);

    attempt = 2;
    let output = '';
    expect(
      await runPublicationCandidate({
        args: ['reconcile', '--observer', 'example-package', '--refresh-settled'],
        root: target,
        observers: [definition()],
        observer,
        now: new Date('2026-08-28T09:10:00.000Z'),
        write: (value) => {
          output = value;
        },
      }),
    ).toBe(0);
    const refreshed = PublicationCandidateOutcomeSchema.parse(JSON.parse(output));
    expect(refreshed.status === 'observed' && refreshed.appended).toBe(true);
    if (refreshed.status !== 'observed') throw new Error('expected refreshed evidence');
    expect(refreshed.checkpoint.declaration.invocationId).toBe(RUN);
    expect(refreshed.checkpoint.coordination.health).toMatchObject({
      status: 'settled',
      nextPollAt: null,
    });
    expect(refreshed.checkpoint.coordination.ci).toMatchObject({
      state: 'succeeded',
      runId: 'same-provider-run',
      attempt: 2,
      priorAttempts: [
        {
          runId: 'same-provider-run',
          attempt: 1,
          state: 'failed',
        },
      ],
    });
    expect((await runs(target))[0]).toMatchObject({
      invocationId: RUN,
      state: 'verified',
      evidence: { coordination: { ci: { attempt: 2 } } },
    });

    const timer = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-29T09:00:00.000Z'),
      ignoreSchedule: true,
    });
    expect(timer.status).toBe('settled');
    expect(asked).toBe(2);
  });

  test('explicit refresh observes before the scheduled poll and timestamps the completed provider read', async () => {
    const target = await root();
    await declarePublicationCandidate({
      root: target,
      declaration: withoutRerunWindow(),
    });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        // sleeps: simulated provider latency distinguishes request start from its completed snapshot.
        await Bun.sleep(20);
        return authority({
          observedAt: new Date().toISOString(),
          ci: 'running',
          publication: 'queued',
        });
      },
    };
    const first = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
    });
    if (first.status !== 'observed') throw new Error('expected provider read');
    let output = '';
    expect(
      await runPublicationCandidate({
        args: ['reconcile', '--observer', 'example-package', '--refresh-settled'],
        root: target,
        observers: [definition()],
        observer,
        write: (value) => {
          output = value;
        },
      }),
    ).toBe(0);
    const again = PublicationCandidateOutcomeSchema.parse(JSON.parse(output));
    expect(again.status).toBe('observed');
    expect(asked).toBe(2);
    if (again.status !== 'observed') throw new Error('expected refreshed provider read');
    const health = again.checkpoint.coordination.health;
    expect(health.lastSuccessfulAt).not.toBeNull();
    expect(health.observedAt >= (health.lastSuccessfulAt ?? '')).toBe(true);
  });

  test('explicit refresh follows a later run through failure and rerun without replacing primary success', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let snapshot = authority({
      observedAt: '2026-08-28T09:00:20.000Z',
      ci: 'succeeded',
      ciRunId: 'primary',
      publication: 'succeeded',
      registry: 'published',
    });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return snapshot;
      },
    };
    const refresh = () =>
      reconcilePublicationCandidate({
        root: target,
        observerId: 'example-package',
        observer,
        now: new Date(snapshot.observedAt),
        refreshSettled: true,
      });
    await refresh();
    const steps: { state: 'running' | 'failed' | 'succeeded'; attempt: number }[] = [
      { state: 'running', attempt: 1 },
      { state: 'failed', attempt: 1 },
      { state: 'running', attempt: 2 },
      { state: 'succeeded', attempt: 2 },
    ];
    for (const [index, step] of steps.entries()) {
      snapshot = {
        ...snapshot,
        observedAt: `2026-08-28T09:0${index + 1}:00.000Z`,
        ci: {
          ...snapshot.ci,
          state: step.state,
          runId: 'secondary',
          attempt: step.attempt,
          eventAt: `2026-08-28T09:0${index + 1}:00.000Z`,
        },
      };
      const result = await refresh();
      expect(result.status).toBe('observed');
      if (result.status !== 'observed') throw new Error('Expected observation');
      expect(result.appended).toBe(true);
      expect(result.checkpoint.coordination.ci).toMatchObject({
        runId: 'primary',
        state: 'succeeded',
        attempt: 1,
        laterRuns: [{ runId: 'secondary', state: step.state, attempt: step.attempt }],
      });
      if (step.attempt === 2)
        expect(result.checkpoint.coordination.ci.priorAttempts).toMatchObject([
          { runId: 'secondary', attempt: 1, state: 'failed' },
        ]);
    }
    const repeated = await refresh();
    expect(repeated.status === 'observed' && repeated.appended).toBe(false);
    const calls = asked;
    const timer = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-29T09:00:00.000Z'),
      ignoreSchedule: true,
    });
    expect(timer.status).toBe('settled');
    expect(asked).toBe(calls);
    expect((await runs(target))[0]?.evidence.coordination?.ci).toMatchObject({
      runId: 'primary',
      state: 'succeeded',
      laterRuns: [{ runId: 'secondary', attempt: 2, state: 'succeeded' }],
      priorAttempts: [{ runId: 'secondary', attempt: 1, state: 'failed' }],
    });
  });

  test('an explicit refresh with no new evidence appends nothing and stays settled', async () => {
    const target = await root();
    await declarePublicationCandidate({
      root: target,
      declaration: withoutRerunWindow(),
    });
    let asked = 0;
    const snapshot = authority({
      observedAt: '2026-08-28T09:00:20.000Z',
      ci: 'failed',
      publication: 'queued',
      attempt: 1,
      ciRunId: 'same-provider-run',
    });
    const observer = {
      async observe() {
        asked += 1;
        return snapshot;
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:30.000Z'),
    });
    const refreshed = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:40.000Z'),
      refreshSettled: true,
    });
    expect(refreshed.status === 'observed' && refreshed.appended).toBe(false);
    if (refreshed.status !== 'observed') throw new Error('expected refreshed evidence');
    expect(refreshed.checkpoint.coordination.health).toMatchObject({
      status: 'settled',
      nextPollAt: null,
    });
    expect(asked).toBe(2);

    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-29T09:00:00.000Z'),
    });
    expect(asked).toBe(2);
  });

  test('a candidate that settled after a failed poll stops reading as broken', async () => {
    /*
     * The half that makes the other half honest. `stale` is the word that means
     * "this observer is not working", and a published release whose last poll
     * happened to time out kept saying it forever — which is how a ledger ends up
     * claiming a fault that belongs to nothing.
     */
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'succeeded',
            registry: 'published',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    /* A failing poll lands on the already-terminal checkpoint the old way. */
    const checkpoint = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    if (!checkpoint) throw new Error('expected a checkpoint');
    await writeStaleHealth(target, checkpoint);
    expect(
      (
        await readPublicationCandidateCheckpoint({
          root: target,
          observerId: 'example-package',
        })
      )?.coordination.health.status,
    ).toBe('stale');

    const outcome = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          throw new Error('a settled candidate must not reach the provider');
        },
      },
      now: new Date('2026-08-29T09:00:00.000Z'),
      ignoreSchedule: true,
    });
    expect(outcome.status).toBe('settled');
    const healed = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(healed?.coordination.health.status).toBe('settled');
    expect(healed?.coordination.health.detail).toContain('no longer observed');
    /* The failure count is history and is kept; the verdict about it is not. */
    expect(healed?.coordination.health.consecutiveFailures).toBe(4);
  });

  test('a failed candidate settles too, and does not keep asking', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return authority({
          observedAt: '2026-08-28T09:00:20.000Z',
          ci: 'failed',
          publication: 'queued',
        });
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const outcome = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      /* Past the rerun window, which is what makes the failure final. */
      now: new Date('2026-08-28T09:31:00.000Z'),
      ignoreSchedule: true,
    });
    expect(outcome.status).toBe('settled');
    expect(asked).toBe(1);
  });

  test.each([
    { ci: 'skipped', publication: 'queued', stage: 'ci' },
    { ci: 'succeeded', publication: 'skipped', stage: 'publish' },
  ] satisfies readonly {
    ci: 'skipped' | 'succeeded';
    publication: 'queued' | 'skipped';
    stage: 'ci' | 'publish';
  }[])('$stage workflow skipped is terminal and does not keep asking', async (phase) => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return authority({
          observedAt: '2026-08-28T09:00:20.000Z',
          ci: phase.ci,
          publication: phase.publication,
        });
      },
    };

    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    expect((await runs(target))[0]).toMatchObject({
      stage: phase.stage,
      state: 'failed',
    });

    const outcome = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:10:00.000Z'),
      ignoreSchedule: true,
    });
    expect(outcome.status).toBe('settled');
    expect(asked).toBe(1);
  });

  test('a newer declaration replaces a settled candidate and is observed again', async () => {
    /*
     * The guarantee the previous version of this test reached for by racing a
     * stale reconcile against a declaration. That race cannot start any more —
     * a reconcile that finds a terminal candidate returns before it reads the
     * provider or writes anything — so what is left to prove is the other half:
     * settling is not a dead end, and the next declaration is observed normally.
     */
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'succeeded',
            registry: 'published',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });

    const nextDeclaration = {
      ...declaration('2026-08-28T09:00:41.000Z'),
      invocationId: '60000000-0000-4000-8000-000000000006',
      sha: 'c'.repeat(40),
      version: '1.2.4',
      tag: 'v1.2.4',
    };
    await declarePublicationCandidate({ root: target, declaration: nextDeclaration });
    const outcome = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:01:00.000Z',
            ci: 'succeeded',
            publication: 'succeeded',
            registry: 'published',
          });
        },
      },
      now: new Date('2026-08-28T09:01:00.000Z'),
    });
    expect(outcome.status).toBe('observed');
    const current = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
    });
    expect(current?.declaration.invocationId).toBe(nextDeclaration.invocationId);
    expect((await runs(target)).map((run) => run.version)).toEqual(['1.2.3', '1.2.4']);
  });

  test('concurrent duplicate declarations remain one idempotent intent', async () => {
    const target = await root();
    const outcomes = await Promise.all([
      declarePublicationCandidate({ root: target, declaration: declaration() }),
      declarePublicationCandidate({ root: target, declaration: declaration() }),
    ]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['declared', 'declared']);
    expect(await runs(target)).toHaveLength(1);
  });
});

describe('what a candidate record says when nothing is polling it', () => {
  test('a record whose last poll is older than its budget reads stale, not fresh', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        observe: async () =>
          authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'running',
          }),
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });

    const atTheTime = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
      now: '2026-08-28T09:00:30.000Z',
    });
    expect(atTheTime?.coordination.health.status).toBe('fresh');

    const aDayLater = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
      now: '2026-08-29T09:00:20.000Z',
    });
    expect(aDayLater?.coordination.health.status).toBe('stale');
    expect(aDayLater?.coordination.health.detail).toContain('no observation for 86400s');
    /* The stored observation itself is history and is not rewritten. */
    expect(aDayLater?.coordination.health.observedAt).toBe('2026-08-28T09:00:20.000Z');
  });

  test('a settled candidate owes no poll and is left settled', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        observe: async () =>
          authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'succeeded',
            registry: 'published',
          }),
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          throw new Error('a settled candidate must not reach the provider');
        },
      },
      now: new Date('2026-08-28T09:00:30.000Z'),
      ignoreSchedule: true,
    });

    const aWeekLater = await readPublicationCandidateCheckpoint({
      root: target,
      observerId: 'example-package',
      now: '2026-09-04T09:00:00.000Z',
    });
    expect(aWeekLater?.coordination.health.status).toBe('settled');
  });
});

/*
 * The third face of the same incident. A failure that was already replaced by a
 * newer run froze the journal at the worst moment: the publication was `running`,
 * the registry `absent`, and observation stopped exactly before the real evidence
 * arrived. The run choice is fixed where runs are chosen; this is the other half —
 * a publication that has started can still say otherwise, so the candidate is not
 * finished while it runs.
 */
describe('a candidate whose publication is still running is not finished', () => {
  test('a failed ci does not settle a candidate whose publication is running', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return authority({
          observedAt: '2026-08-28T09:00:20.000Z',
          ci: 'failed',
          publication: 'running',
        });
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const again = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:10:00.000Z'),
      ignoreSchedule: true,
    });
    expect(again.status).not.toBe('settled');
    /* It asked a second time, which is the whole point: the answer can still change. */
    expect(asked).toBe(2);
  });

  test('and once the publication stops running, the failure is final again', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let publication: 'running' | 'failed' = 'running';
    const observer = {
      async observe() {
        return authority({
          observedAt: '2026-08-28T09:00:20.000Z',
          ci: 'failed',
          publication,
        });
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    publication = 'failed';
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:10:00.000Z'),
      ignoreSchedule: true,
    });
    const settled = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:31:00.000Z'),
      ignoreSchedule: true,
    });
    expect(settled.status).toBe('settled');
  });
});

/*
 * A consumer asked a node on the new version to recompute a settled record, read
 * `siblingRuns: []` and nearly reported a lost run. The record had not been
 * rewritten at all — a settled candidate is not observed again — and the field had
 * been supplied by the schema at read time. They told a default from a measurement
 * by digging into `updatedAt`, which is exactly the class of confusion this whole
 * series of fixes has been about: an empty value that looks like a measurement.
 */
describe('a record that names the engine that wrote it', () => {
  test('a freshly written checkpoint names its writer', async () => {
    const target = await root();
    const declared = await declarePublicationCandidate({
      root: target,
      declaration: declaration(),
    });
    if (declared.status !== 'declared') throw new Error('expected a declaration');
    expect(declared.checkpoint.writtenByVersion).toMatch(/^\d+\.\d+\.\d+$/);
    /* Whatever this engine is, the record says so rather than implying currency. */
    expect(declared.checkpoint.writtenByVersion).toBe(packageMetadata.version);
  });

  test('a record written before the field reads as unnamed, not as current', async () => {
    const target = await root();
    const declared = await declarePublicationCandidate({
      root: target,
      declaration: declaration(),
    });
    if (declared.status !== 'declared') throw new Error('expected a declaration');
    /* The same record as an older engine would have left it: no writer named. */
    const { writtenByVersion: _, ...historical } = declared.checkpoint;
    const parsed = PublicationCandidateCheckpointSchema.parse(historical);
    /*
     * The distinction the consumer had to dig for: an empty list on this record
     * means "the writer had never heard of the field", and that is now readable
     * without comparing timestamps.
     */
    expect(parsed.writtenByVersion).toBeNull();
    expect(parsed.coordination.ci.siblingRuns).toEqual([]);
    /* While a record this engine wrote names itself, so the two are never confused. */
    expect(declared.checkpoint.writtenByVersion).toBe(packageMetadata.version);
  });

  /*
   * A stamp on the container answers for the container. The same evidence is read
   * through two surfaces — this checkpoint and the journal, which projects a run
   * from the events the evidence travelled inside — and the consumer who asked for
   * the stamp found within the hour that only the first had it: through the journal,
   * which is the surface people use to ask "what happened to version X", the answer
   * was an empty `siblingRuns` with nothing to date it by.
   */
  test('the evidence carries the stamp too, so both reading surfaces answer', async () => {
    const target = await root();
    const declared = await declarePublicationCandidate({
      root: target,
      declaration: declaration(),
    });
    if (declared.status !== 'declared') throw new Error('expected a declaration');
    expect(declared.checkpoint.coordination.writtenByVersion).toBe(
      packageMetadata.version,
    );

    /* And after an observation, which is where evidence is actually measured. */
    const observed = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'succeeded',
            publication: 'running',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    if (observed.status !== 'observed') throw new Error('expected an observation');
    expect(observed.checkpoint.coordination.writtenByVersion).toBe(
      packageMetadata.version,
    );
  });
});

/*
 * stitchkit 0.100.1: publish attempt 1 failed at 12:28:05, the observer settled at
 * 12:28:20, and attempt 2 of the same run succeeded at 12:33:21 without reaching
 * the journal — which kept `failed` about a package that was published.
 */
describe('a failed run is final only once it can no longer be rerun', () => {
  function publishAttempt(input: {
    observedAt: string;
    attempt: number;
    state: 'failed' | 'succeeded';
  }): PublicationAuthoritySnapshot {
    const snapshot = authority({
      observedAt: input.observedAt,
      ci: 'succeeded',
      publication: input.state,
      registry: input.state === 'succeeded' ? 'published' : 'absent',
    });
    return {
      ...snapshot,
      ci: { ...snapshot.ci, eventAt: '2026-08-28T09:00:10.000Z' },
      publication: { ...snapshot.publication, attempt: input.attempt },
    };
  }

  test('a publish rerun five minutes after the failure is the answer, and the failure is kept', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let snapshot = publishAttempt({
      observedAt: '2026-08-28T09:00:20.000Z',
      attempt: 1,
      state: 'failed',
    });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return snapshot;
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    expect((await runs(target))[0]).toMatchObject({ stage: 'publish', state: 'failed' });

    /* The tick that used to settle it: the failure is still open to its rerun. */
    const waiting = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:35.000Z'),
      ignoreSchedule: true,
    });
    expect(waiting.status).toBe('observed');
    expect(asked).toBe(2);
    if (waiting.status !== 'observed') throw new Error('expected an observation');
    expect(waiting.checkpoint.coordination.health).toMatchObject({
      status: 'fresh',
      nextPollAt: '2026-08-28T09:01:05.000Z',
      detail:
        'the failed run can still be rerun; the failure is final at 2026-08-28T09:30:20.000Z',
    });
    /* Waiting is paced at half the freshness budget, not every poll interval. */
    const early = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:50.000Z'),
    });
    expect(early.status).toBe('deferred');

    snapshot = publishAttempt({
      observedAt: '2026-08-28T09:05:20.000Z',
      attempt: 2,
      state: 'succeeded',
    });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:05:20.000Z'),
      ignoreSchedule: true,
    });
    const [run] = await runs(target);
    expect(run).toMatchObject({
      invocationId: RUN,
      stage: 'publish',
      state: 'verified',
      evidence: {
        coordination: {
          publication: {
            state: 'succeeded',
            runId: 'publish-run',
            attempt: 2,
            priorAttempts: [{ runId: 'publish-run', attempt: 1, state: 'failed' }],
          },
          registry: { state: 'published' },
        },
      },
    });

    /* A verified answer is final at once; the window only ever holds a failure open. */
    const settled = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:05:40.000Z'),
      ignoreSchedule: true,
    });
    expect(settled.status).toBe('settled');
  });

  test('a failure nobody reruns settles when its window has passed', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    let asked = 0;
    const observer = {
      async observe() {
        asked += 1;
        return publishAttempt({
          observedAt: '2026-08-28T09:00:20.000Z',
          attempt: 1,
          state: 'failed',
        });
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const last = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:30:10.000Z'),
      ignoreSchedule: true,
    });
    expect(last.status).toBe('observed');
    const settled = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:30:21.000Z'),
      ignoreSchedule: true,
    });
    expect(settled.status).toBe('settled');
    expect(asked).toBe(2);
    expect((await runs(target))[0]).toMatchObject({ stage: 'publish', state: 'failed' });
  });

  test('a skipped publication has nothing to rerun and settles at once', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    const observer = {
      async observe() {
        return authority({
          observedAt: '2026-08-28T09:00:20.000Z',
          ci: 'succeeded',
          publication: 'skipped',
        });
      },
    };
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const settled = await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer,
      now: new Date('2026-08-28T09:00:30.000Z'),
      ignoreSchedule: true,
    });
    expect(settled.status).toBe('settled');
  });

  test('waiting for a rerun does not stop the owner declaring the next candidate', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return publishAttempt({
            observedAt: '2026-08-28T09:00:20.000Z',
            attempt: 1,
            state: 'failed',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const next = await declarePublicationCandidate({
      root: target,
      declaration: {
        ...declaration('2026-08-28T09:01:00.000Z'),
        invocationId: '60000000-0000-4000-8000-000000000006',
        sha: 'c'.repeat(40),
        version: '1.2.4',
        tag: 'v1.2.4',
      },
    });
    expect(next.status).toBe('declared');
    expect((await runs(target)).map((run) => run.version)).toEqual(['1.2.3', '1.2.4']);
  });
});

describe('a settled candidate costs a timer tick nothing', () => {
  const SETTLED_AT = new Date('2026-08-28T09:00:20.000Z');

  /** A candidate that published, closed by the first tick that found it final. */
  async function settledRoot(): Promise<string> {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: SETTLED_AT.toISOString(),
            ci: 'succeeded',
            publication: 'succeeded',
            registry: 'published',
          });
        },
      },
      now: SETTLED_AT,
    });
    return target;
  }

  /** One tick of the unit: `reconcile` as the timer runs it, every ten seconds. */
  async function tick(
    target: string,
    registry: PublicationRegistryReader,
    now: Date,
  ): Promise<string> {
    let output = '';
    expect(
      await runPublicationCandidate({
        args: ['reconcile', '--observer', 'example-package'],
        root: target,
        observers: [definition()],
        observer: {
          async observe() {
            throw new Error('a settled candidate must not reach the provider');
          },
        },
        registry,
        now,
        write: (value) => {
          output = value;
        },
      }),
    ).toBe(0);
    return output;
  }

  function countingRegistry(releases: { tag: string; version: string }[]) {
    const reads = { listed: 0, tags: 0 };
    const registry: PublicationRegistryReader = {
      async publishedReleases() {
        reads.listed += 1;
        return releases;
      },
      async tagCommit() {
        reads.tags += 1;
        return 'd'.repeat(40);
      },
    };
    return { reads, registry };
  }

  test('the registry is read once per discovery interval, not on every tick', async () => {
    const target = await settledRoot();
    const { reads, registry } = countingRegistry([{ tag: 'v1.2.3', version: '1.2.3' }]);
    /*
     * Thirty ticks ten seconds apart, the cadence of the unit's timer: five
     * minutes, which is the policy's `maxBackoffMs`. Before the interval existed
     * every one of them listed the repository's releases through the provider.
     */
    for (let index = 0; index < 30; index += 1)
      await tick(target, registry, new Date(SETTLED_AT.getTime() + 10_000 * (index + 1)));
    expect(reads.listed).toBe(1);

    await tick(target, registry, new Date(SETTLED_AT.getTime() + 310_000));
    expect(reads.listed).toBe(2);
  });

  test('a release published meanwhile is still found, at the next interval', async () => {
    const target = await settledRoot();
    const releases = [{ tag: 'v1.2.3', version: '1.2.3' }];
    const { registry } = countingRegistry(releases);
    await tick(target, registry, new Date(SETTLED_AT.getTime() + 10_000));
    releases.push({ tag: 'v1.2.4', version: '1.2.4' });

    const early = JSON.parse(
      await tick(target, registry, new Date(SETTLED_AT.getTime() + 20_000)),
    );
    expect(early.status).toBe('settled');

    const later = JSON.parse(
      await tick(target, registry, new Date(SETTLED_AT.getTime() + 311_000)),
    );
    expect(later.status).toBe('declared');
    expect(later.checkpoint.declaration.version).toBe('1.2.4');
  });

  test('a registry that fails is not retried every tick either', async () => {
    const target = await settledRoot();
    let listed = 0;
    const registry: PublicationRegistryReader = {
      async publishedReleases() {
        listed += 1;
        throw new Error('gh timed out');
      },
      async tagCommit() {
        return null;
      },
    };
    await expect(
      tick(target, registry, new Date(SETTLED_AT.getTime() + 10_000)),
    ).rejects.toThrow('gh timed out');
    for (let index = 1; index < 10; index += 1)
      await tick(target, registry, new Date(SETTLED_AT.getTime() + 10_000 * (index + 1)));
    expect(listed).toBe(1);
  });

  test('a damaged attempt record costs one early read and is rewritten', async () => {
    const target = await settledRoot();
    const { reads, registry } = countingRegistry([{ tag: 'v1.2.3', version: '1.2.3' }]);
    await tick(target, registry, new Date(SETTLED_AT.getTime() + 10_000));
    await writeFile(
      path.join(target, 'coordination', 'example-package.discovery.json'),
      '{',
    );
    await tick(target, registry, new Date(SETTLED_AT.getTime() + 20_000));
    expect(reads.listed).toBe(2);
    await tick(target, registry, new Date(SETTLED_AT.getTime() + 30_000));
    expect(reads.listed).toBe(2);
  });

  test('the line a settled tick writes is one short state, not the checkpoint', async () => {
    const target = await settledRoot();
    const { registry } = countingRegistry([{ tag: 'v1.2.3', version: '1.2.3' }]);
    const line = await tick(target, registry, new Date(SETTLED_AT.getTime() + 10_000));
    expect(line).not.toContain('\n');
    expect(line.length).toBeLessThan(400);
    expect(JSON.parse(line)).toEqual({
      schema: 'publication-candidate-state/v1',
      status: 'settled',
      observerId: 'example-package',
      version: '1.2.3',
      tag: 'v1.2.3',
      observedAt: '2026-08-28T09:00:30.000Z',
    });
  });

  test('a tick that is not due yet writes the same kind of line', async () => {
    const target = await root();
    await declarePublicationCandidate({ root: target, declaration: declaration() });
    await reconcilePublicationCandidate({
      root: target,
      observerId: 'example-package',
      observer: {
        async observe() {
          return authority({
            observedAt: '2026-08-28T09:00:20.000Z',
            ci: 'running',
            publication: 'queued',
          });
        },
      },
      now: new Date('2026-08-28T09:00:20.000Z'),
    });
    const { registry } = countingRegistry([]);
    const line = JSON.parse(
      await tick(target, registry, new Date('2026-08-28T09:00:25.000Z')),
    );
    expect(line).toEqual({
      schema: 'publication-candidate-state/v1',
      status: 'deferred',
      observerId: 'example-package',
      version: '1.2.3',
      tag: 'v1.2.3',
      observedAt: '2026-08-28T09:00:20.000Z',
      nextPollAt: '2026-08-28T09:00:30.000Z',
    });
  });
});

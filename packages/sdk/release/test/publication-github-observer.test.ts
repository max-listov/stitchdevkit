import { describe, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { PublicationCandidateDeclaration } from '../src/publication/candidate-contract.ts';
import { createGithubReleaseObserver } from '../src/publication/github-observer.ts';

const tempRoot = temporaryRoots();
const SHA = 'a'.repeat(40);

function declaration(): PublicationCandidateDeclaration {
  return {
    schema: 'publication-candidate/v1',
    observerId: 'example-package',
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-package',
      registry: 'github-release',
      packageName: 'example-package',
    },
    invocationId: '50000000-0000-4000-8000-000000000005',
    sha: SHA,
    version: '1.2.3',
    tag: 'v1.2.3',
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
    declaredAt: '2026-08-28T09:00:00.000Z',
  };
}

async function fakeGithub(
  tagSha: string,
  jobs?: readonly Record<string, unknown>[],
  releaseRuns?: readonly {
    id: number;
    status?: string;
    conclusion: string | null;
    /** The ref this run belongs to; absent means the provider did not say. */
    branch?: string;
  }[],
): Promise<{ command: string; cwd: string }> {
  const cwd = await tempRoot('devkit-fake-github-');
  const command = path.join(cwd, 'gh');
  const run = (id: number, workflow: string) => ({
    id,
    run_attempt: 2,
    status: 'completed',
    conclusion: 'success',
    html_url: `https://example.invalid/${workflow}/${id}`,
    head_sha: SHA,
    created_at: '2026-08-28T09:00:00.000Z',
    updated_at: '2026-08-28T09:01:00.000Z',
  });
  const script = `#!/bin/sh
case "$4" in
  *"/jobs"*) printf '%s\\n' '${JSON.stringify({ jobs: jobs ?? [{ id: 31, name: 'gate', status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/job/31', started_at: '2026-08-28T09:00:00.000Z', completed_at: '2026-08-28T09:00:30.000Z' }] })}' ;;
  *"ci.yml"*) printf '%s\\n' '${JSON.stringify({ workflow_runs: [run(10, 'ci'), run(11, 'ci')] })}' ;;
  *"release.yml"*) printf '%s\\n' '${JSON.stringify({
    workflow_runs:
      releaseRuns === undefined
        ? [run(20, 'release')]
        : releaseRuns.map((entry) => ({
            ...run(entry.id, 'release'),
            ...(entry.status === undefined ? {} : { status: entry.status }),
            ...(entry.branch === undefined ? {} : { head_branch: entry.branch }),
            conclusion: entry.conclusion,
          })),
  })}' ;;
  *"/releases/tags/"*) printf '%s\\n' '${JSON.stringify({ id: 41, tag_name: 'v1.2.3', html_url: 'https://example.invalid/release/41', draft: false, prerelease: false, published_at: '2026-08-28T09:01:30.000Z', assets: [{ id: 51, name: 'suite.json', size: 512, digest: `sha256:${'b'.repeat(64)}` }] })}' ;;
  *"/git/ref/tags/"*) printf '%s\\n' '${JSON.stringify({ object: { type: 'commit', sha: tagSha } })}' ;;
  *) printf '%s\\n' '{"message":"not found"}' >&2; exit 1 ;;
esac
`;
  await writeFile(command, script);
  await chmod(command, 0o755);
  return { command, cwd };
}

describe('GitHub release observation binds workflow attempts to exact registry bytes', () => {
  test('accepts only the newest exact-SHA attempts and an exact tag target', async () => {
    const fake = await fakeGithub(SHA);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.ci.runId).toBe('11');
    expect(snapshot.ci.attempt).toBe(2);
    expect(snapshot.ci.jobs[0]?.name).toBe('gate');
    expect(snapshot.publication.state).toBe('succeeded');
    expect(snapshot.registry.state).toBe('published');
    expect(snapshot.registry.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a release page whose tag resolves to foreign source is not publication proof', async () => {
    const fake = await fakeGithub('c'.repeat(40));
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.ci.state).toBe('succeeded');
    expect(snapshot.publication.state).toBe('succeeded');
    expect(snapshot.registry.state).toBe('unknown');
  });

  test('an optional GitHub mirror cannot certify an internal-origin publication', async () => {
    const fake = await fakeGithub(SHA);
    const input = declaration();
    await expect(
      createGithubReleaseObserver({ gh: fake.command, cwd: fake.cwd }).observe({
        ...input,
        policy: { ...input.policy, publicationAuthority: 'internal-origin' },
      }),
    ).rejects.toThrow('not internal-origin publication authority');
  });
});

/**
 * A skipped job is a measured answer, and it used to be filed as "we don't know".
 *
 * Observed by a consumer reading its own publication journal: a packaging job with
 * `completedAt` one second before `startedAt` — the shape a skipped job has — sat in
 * a succeeded run as `state: unknown`. The provider knows precisely why it did not
 * run, so the journal of every green run carried one permanent unknown, which is how
 * a reader learns to stop reading the field.
 */
describe('what the observer says about a job that did not run', () => {
  const job = (name: string, conclusion: string | null) => ({
    id: 31,
    name,
    status: 'completed',
    conclusion,
    html_url: 'https://example.invalid/job/31',
    /* The shape a skipped job arrives in: it finished before it started. */
    started_at: '2026-08-28T09:00:31.000Z',
    completed_at: '2026-08-28T09:00:30.000Z',
  });

  async function states(
    jobs: readonly Record<string, unknown>[],
  ): Promise<(string | undefined)[]> {
    const fake = await fakeGithub(SHA, jobs);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());
    return snapshot.ci.jobs.map((entry) => entry.state);
  }

  test('a skipped job is skipped, not unknown', async () => {
    expect(await states([job('Terminal package', 'skipped')])).toEqual(['skipped']);
  });

  test('and the answers that really are unknown still are', async () => {
    /* The control: `neutral` and a missing conclusion are what nothing here can judge. */
    expect(await states([job('neutral gate', 'neutral')])).toEqual(['unknown']);
    expect(await states([job('verdictless gate', null)])).toEqual(['unknown']);
  });

  test('a skipped job does not change what the run says about itself', async () => {
    const fake = await fakeGithub(SHA, [job('Terminal package', 'skipped')]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    /* The stage keys on the run, and the run succeeded: evidence changed, verdict did not. */
    expect(snapshot.ci.state).toBe('succeeded');
    expect(snapshot.registry.state).toBe('published');
  });
});

describe('what the observer says about a commit with several publication runs', () => {
  const trainRun = (id: number, conclusion: string | null, status?: string) =>
    status === undefined ? { id, conclusion } : { id, conclusion, status };

  /*
   * The failed run carries the LOWEST id on purpose. Sorting puts the newest
   * attempt and id first, so a failure that happens to sort first is reported
   * correctly even by the rule this replaces: the case that distinguishes them
   * is the one where the failure is not the run that sorting would have chosen.
   */
  test('one failed sibling is not outvoted by the successful ones', async () => {
    const fake = await fakeGithub(SHA, undefined, [
      trainRun(20, 'failure'),
      trainRun(21, 'success'),
      trainRun(22, 'success'),
    ]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.publication.state).toBe('failed');
    expect(snapshot.publication.runId).toBe('20');
    expect(snapshot.publication.url).toBe('https://example.invalid/release/20');
  });

  test('a train whose every run succeeded is still succeeded', async () => {
    const fake = await fakeGithub(SHA, undefined, [
      trainRun(20, 'success'),
      trainRun(21, 'success'),
      trainRun(22, 'success'),
    ]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.publication.state).toBe('succeeded');
    expect(snapshot.publication.runId).toBe('22');
  });

  test('a train still in flight is not called succeeded by its finished half', async () => {
    const fake = await fakeGithub(SHA, undefined, [
      trainRun(20, null, 'in_progress'),
      trainRun(21, 'success'),
    ]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.publication.state).toBe('running');
    expect(snapshot.publication.runId).toBe('20');
  });
});

/*
 * Reported by a consumer, and the second question hidden inside "several runs of one
 * workflow for one commit". A release branch was repaired — force push broke the
 * planner, so the branch was deleted and pushed again — and that gave the SAME ref
 * two runs for one commit: 35630295506 failed at 17:11:06Z, 35630446898 succeeded
 * around 17:16Z. The candidate was declared at 17:17:13Z, after both, and the stage
 * recorded the older failure, called it final, and stopped observing while the
 * publication was still running. The publication succeeded; the journal then claimed
 * a CI failure this tree never had and knew nothing of a release that existed.
 */
describe('what the observer says when one ref ran twice for the same commit', () => {
  const REF = 'release/example-package';

  test('the newer run of a ref replaces the older, and the older is kept as evidence', async () => {
    const fake = await fakeGithub(SHA, undefined, [
      { id: 35630446898, conclusion: 'success', branch: REF },
      { id: 35630295506, conclusion: 'failure', branch: REF },
    ]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.publication.state).toBe('succeeded');
    expect(snapshot.publication.runId).toBe('35630446898');
    /* Not lost: the run that was replaced is set aside, with its own state. */
    expect(snapshot.publication.supersededRuns).toEqual([
      {
        runId: '35630295506',
        attempt: 2,
        state: 'failed',
        url: 'https://example.invalid/release/35630295506',
        eventAt: '2026-08-28T09:01:00.000Z',
      },
    ]);
  });

  /*
   * The control that keeps the fix from swallowing the case it must not: two refs
   * are two siblings of one train, and a failure in one is still the answer.
   */
  /*
   * The shape the reporting consumer actually had, with its own numbers: a branch
   * that failed and then succeeded, and a trunk that succeeded — three runs on two
   * refs. Before this the record named two of the three: the superseded FAILURE was
   * kept and the unchosen SUCCESS was lost, which is the original defect seen from
   * the other side.
   */
  test('three runs on two refs are all accounted for, each in its own place', async () => {
    const fake = await fakeGithub(SHA, undefined, [
      { id: 35631023337, conclusion: 'success', branch: 'master' },
      { id: 35630446898, conclusion: 'success', branch: REF },
      { id: 35630295506, conclusion: 'failure', branch: REF },
    ]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    /* Both leaders succeeded, so the newest of the equally-stated ones is named. */
    expect(snapshot.publication.state).toBe('succeeded');
    expect(snapshot.publication.runId).toBe('35631023337');
    /* Replaced within its own ref. */
    expect(snapshot.publication.supersededRuns.map((entry) => entry.runId)).toEqual([
      '35630295506',
    ]);
    /* The newest of its ref, but not the answer: a sibling, not a superseded run. */
    expect(snapshot.publication.siblingRuns.map((entry) => entry.runId)).toEqual([
      '35630446898',
    ]);
  });

  test('two different refs are siblings, so the failure still wins', async () => {
    const fake = await fakeGithub(SHA, undefined, [
      { id: 31, conclusion: 'success', branch: 'refs/tags/a-1.0.0' },
      { id: 30, conclusion: 'failure', branch: 'refs/tags/b-1.0.0' },
    ]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.publication.state).toBe('failed');
    expect(snapshot.publication.runId).toBe('30');
    expect(snapshot.publication.supersededRuns).toEqual([]);
    /* The successful sibling is named as one, so the record holds both runs. */
    expect(snapshot.publication.siblingRuns.map((entry) => entry.runId)).toEqual(['31']);
  });

  /* And a provider that names no ref keeps the behaviour it had: every run counts. */
  test('runs without a ref are each their own history', async () => {
    const fake = await fakeGithub(SHA, undefined, [
      { id: 41, conclusion: 'success' },
      { id: 40, conclusion: 'failure' },
    ]);
    const snapshot = await createGithubReleaseObserver({
      gh: fake.command,
      cwd: fake.cwd,
      now: () => new Date('2026-08-28T09:01:40.000Z'),
    }).observe(declaration());

    expect(snapshot.publication.state).toBe('failed');
    expect(snapshot.publication.supersededRuns).toEqual([]);
  });
});

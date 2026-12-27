import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { parseGhHttpStatus } from '../foreign-text/gh.ts';
import { boundedGh } from '../transports/github-client.ts';
import {
  type PublicationAuthoritySnapshot,
  PublicationAuthoritySnapshotSchema,
  type PublicationAuthorityState,
} from './candidate-contract.ts';
import type { PublicationRegistryReader } from './candidate-discovery.ts';
import type { PublicationAuthorityObserver } from './candidate-observer.ts';

const WorkflowRunSchema = z.looseObject({
  id: z.number().int().positive(),
  run_attempt: z.number().int().positive().default(1),
  status: z.string(),
  conclusion: z.string().nullable(),
  html_url: z.url(),
  head_sha: GitShaSchema,
  /*
   * Which ref this run belongs to, because that is what tells a superseded run
   * from a sibling: a release train fires one run per package tag, so its runs
   * carry DIFFERENT refs for one commit, while a ref pushed twice carries the same
   * one twice. Nullable, because a provider may not say; an unnamed ref is its own
   * group and therefore behaves as it did before.
   */
  head_branch: z.string().max(256).nullable().default(null),
  created_at: UtcInstantSchema,
  updated_at: UtcInstantSchema,
});

const WorkflowRunsSchema = z.looseObject({
  workflow_runs: z.array(WorkflowRunSchema).max(100),
});

const WorkflowJobSchema = z.looseObject({
  id: z.number().int().positive(),
  name: z.string().min(1).max(256),
  status: z.string(),
  conclusion: z.string().nullable(),
  html_url: z.url().nullable(),
  started_at: UtcInstantSchema.nullable(),
  completed_at: UtcInstantSchema.nullable(),
});

const WorkflowJobsSchema = z.looseObject({
  jobs: z.array(WorkflowJobSchema).max(100),
});

const GithubReleaseSchema = z.looseObject({
  id: z.number().int().positive(),
  tag_name: z.string(),
  html_url: z.url(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: UtcInstantSchema.nullable(),
  assets: z
    .array(
      z.looseObject({
        id: z.number().int().positive(),
        name: z.string(),
        size: z.number().int().nonnegative(),
        digest: z.string().nullable().optional(),
      }),
    )
    .max(100),
});

const GitObjectSchema = z.looseObject({
  object: z.looseObject({
    type: z.enum(['commit', 'tag']),
    sha: GitShaSchema,
  }),
});

const AnnotatedTagSchema = z.looseObject({
  object: z.looseObject({
    type: z.enum(['commit', 'tag']),
    sha: GitShaSchema,
  }),
});

interface GithubObserverOptions {
  gh?: string;
  cwd?: string;
  now?: () => Date;
}

async function ghJson(input: {
  gh: string;
  cwd: string;
  endpoint: string;
  allowNotFound?: boolean;
}): Promise<unknown | null> {
  const outcome = await boundedGh({
    gh: input.gh,
    cwd: input.cwd,
    args: ['api', '--method', 'GET', input.endpoint],
  });
  if (outcome.exitCode !== 0) {
    if (input.allowNotFound && parseGhHttpStatus(outcome.stderr) === 404) return null;
    throw new Error(
      `GitHub observation failed (${input.endpoint}): ${outcome.stderr || 'unknown error'}`,
    );
  }
  if (Buffer.byteLength(outcome.stdout) > 2_097_152) {
    throw new Error('GitHub observation response exceeded 2 MiB');
  }
  return JSON.parse(outcome.stdout);
}

/**
 * Which state decides for a commit that has several runs of one workflow.
 *
 * Worst first, so one failed sibling cannot be outvoted by its successful ones.
 * `skipped` sits below `unknown` and above `succeeded`: a run the provider
 * deliberately did not start says less than one it could not judge, and it must
 * still not be reported as a success the train never had.
 */
const RUN_STATE_PRECEDENCE: readonly PublicationAuthorityState[] = [
  'failed',
  'cancelled',
  'running',
  'queued',
  'unknown',
  'skipped',
  'succeeded',
];

function authorityState(
  status: string,
  conclusion: string | null,
): PublicationAuthorityState {
  if (status !== 'completed') {
    if (
      status === 'queued' ||
      status === 'requested' ||
      status === 'waiting' ||
      status === 'pending'
    )
      return 'queued';
    if (status === 'in_progress') return 'running';
    return 'unknown';
  }
  if (conclusion === 'success') return 'succeeded';
  if (conclusion === 'cancelled') return 'cancelled';
  /*
   * Skipped is measured, not unmeasured: a condition said not to run this, and the
   * provider says so precisely. Reported as `unknown` it produced one permanent
   * "we don't know" inside every green run — observed by a consumer whose journal
   * carried a skipped packaging job with `completedAt` a second before `startedAt`.
   *
   * `neutral` and a missing conclusion stay unknown, because they are: a run that
   * completed and reported no verdict is exactly the state nothing here can judge.
   * The verdict a stage reads is unchanged — it keys on the run, and neither state
   * is `succeeded`.
   */
  if (conclusion === 'skipped') return 'skipped';
  if (conclusion === null || conclusion === 'neutral') return 'unknown';
  return 'failed';
}

async function workflowEvidence(input: {
  gh: string;
  cwd: string;
  repository: string;
  workflow: string;
  sha: string;
}) {
  const endpoint = `repos/${input.repository}/actions/workflows/${encodeURIComponent(input.workflow)}/runs?head_sha=${input.sha}&per_page=20`;
  const page = WorkflowRunsSchema.parse(
    await ghJson({ gh: input.gh, cwd: input.cwd, endpoint }),
  );
  const runs = page.workflow_runs
    .filter((entry) => entry.head_sha === input.sha)
    .sort((left, right) => right.run_attempt - left.run_attempt || right.id - left.id);
  /*
   * One commit can carry several runs of the same workflow — a release train
   * fires one per package tag — and the question this evidence answers is
   * whether they all succeeded, not whether any of them did. It used to take
   * the first after sorting, so a SHA with two successes and one failure was
   * recorded as `succeeded` naming a run that had nothing to do with the
   * failure, the candidate went `verified`, and the package that failed to
   * publish had to be repaired by a later release. The worst state wins and the
   * evidence names the run that holds it; ordering among equal states stays the
   * newest attempt, which is what a single-run workflow had before.
   */
  /*
   * Two different questions hide in "several runs of one workflow for one commit",
   * and answering only the first cost a consumer a frozen journal.
   *
   * A release train fires one run per package tag: those are siblings, they are all
   * true at once, and one failure among them must not be outvoted by its successful
   * neighbours — the worst state wins, which is what this already did.
   *
   * A ref pushed twice for the same commit is the other case: a release branch
   * repaired with a force push and then re-pushed produces a failing run and then a
   * succeeding one, and the second is a NEWER HISTORY of the same thing rather than
   * a second opinion. Measured by the consumer who reported it: run 35630295506
   * failed at 17:11:06Z, run 35630446898 succeeded around 17:16Z, the candidate was
   * declared at 17:17:13Z — after both — and the stage recorded the failure, called
   * it final and stopped observing while the publication was still running. The
   * publication then succeeded and the journal disagreed with reality in both
   * directions at once.
   *
   * The two are told apart by the ref, which is a fact the provider reports rather
   * than a convention about anybody's release flow: newest run wins WITHIN a ref,
   * and the worst state wins ACROSS refs. Runs a newer one replaced are carried as
   * `supersededRuns`, because a run that is not the answer is still evidence.
   */
  const byRef = new Map<string, typeof runs>();
  for (const entry of runs) {
    const ref = entry.head_branch ?? `run:${entry.id}`;
    byRef.set(ref, [...(byRef.get(ref) ?? []), entry]);
  }
  const leaders: typeof runs = [];
  const superseded: typeof runs = [];
  for (const group of byRef.values()) {
    /* `runs` is already newest-first, so the head of each group is the newest. */
    const [newest, ...older] = group;
    if (newest) leaders.push(newest);
    superseded.push(...older);
  }
  const supersededRuns = superseded.slice(0, 8).map((entry) => ({
    runId: String(entry.id),
    attempt: entry.run_attempt,
    state: authorityState(entry.status, entry.conclusion),
    url: entry.html_url,
    eventAt: entry.updated_at,
  }));
  /*
   * Across refs the worst state wins; among leaders that share a state, the newest
   * run is named, because `runs` arrives newest-first and this sort is stable. That
   * second half is worth stating: with three runs on two refs the answer is the
   * newest of the equally-stated leaders, which is not the same sentence as "the
   * newest run of this commit" — a consumer read the shorter phrasing and wrote the
   * opposite expectation into its own checks.
   */
  const ranked = leaders
    .map((entry) => ({ entry, state: authorityState(entry.status, entry.conclusion) }))
    .sort(
      (left, right) =>
        RUN_STATE_PRECEDENCE.indexOf(left.state) -
        RUN_STATE_PRECEDENCE.indexOf(right.state),
    );
  const decided = ranked[0];
  /*
   * The leaders that were not chosen. Filing them as superseded would say a newer
   * run of their own ref replaced them, which is false: they are the newest of their
   * ref and simply lost to another ref's state. Without this the record named two
   * runs out of three and lost a success.
   */
  const siblingRuns = ranked.slice(1, 9).map((other) => ({
    runId: String(other.entry.id),
    attempt: other.entry.run_attempt,
    state: other.state,
    url: other.entry.html_url,
    eventAt: other.entry.updated_at,
  }));
  const run = decided?.entry;
  if (!run || !decided) {
    return {
      state: 'queued',
      runId: null,
      attempt: null,
      url: null,
      eventAt: null,
      jobs: [],
      supersededRuns,
      siblingRuns: [],
    } satisfies PublicationAuthoritySnapshot['ci'];
  }
  const jobsPage = WorkflowJobsSchema.parse(
    await ghJson({
      gh: input.gh,
      cwd: input.cwd,
      endpoint: `repos/${input.repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
    }),
  );
  return {
    state: decided.state,
    runId: String(run.id),
    attempt: run.run_attempt,
    url: run.html_url,
    eventAt: run.updated_at,
    jobs: jobsPage.jobs.map((job) => ({
      id: String(job.id),
      name: job.name,
      state: authorityState(job.status, job.conclusion),
      url: job.html_url,
      startedAt: job.started_at,
      completedAt: job.completed_at,
    })),
    supersededRuns,
    siblingRuns,
  } satisfies PublicationAuthoritySnapshot['ci'];
}

async function tagCommit(input: {
  gh: string;
  cwd: string;
  repository: string;
  tag: string;
}): Promise<string | null> {
  const reference = await ghJson({
    gh: input.gh,
    cwd: input.cwd,
    endpoint: `repos/${input.repository}/git/ref/tags/${encodeURIComponent(input.tag)}`,
    allowNotFound: true,
  });
  if (reference === null) return null;
  let object = GitObjectSchema.parse(reference).object;
  for (let depth = 0; object.type === 'tag' && depth < 4; depth += 1) {
    object = AnnotatedTagSchema.parse(
      await ghJson({
        gh: input.gh,
        cwd: input.cwd,
        endpoint: `repos/${input.repository}/git/tags/${object.sha}`,
      }),
    ).object;
  }
  if (object.type !== 'commit')
    throw new Error('GitHub tag could not be peeled to a commit');
  return object.sha;
}

const GithubReleaseListSchema = z.array(GithubReleaseSchema).max(100);

/**
 * The stable releases a GitHub repository published, newest page only: a release older than the
 * last hundred is history an observer that follows in order has already passed.
 */
export function createGithubRegistryReader(
  options: GithubObserverOptions = {},
): PublicationRegistryReader {
  const gh = options.gh ?? 'gh';
  const cwd = options.cwd ?? process.cwd();
  return {
    async publishedReleases({ policy }) {
      const releases = GithubReleaseListSchema.parse(
        await ghJson({
          gh,
          cwd,
          endpoint: `repos/${policy.repository}/releases?per_page=100`,
        }),
      );
      return releases.flatMap((release) =>
        release.draft || release.prerelease || release.published_at === null
          ? []
          : [{ tag: release.tag_name, version: release.tag_name.replace(/^v/, '') }],
      );
    },
    tagCommit: ({ policy }, tag) =>
      tagCommit({ gh, cwd, repository: policy.repository, tag }),
  };
}

export function createGithubReleaseObserver(
  options: GithubObserverOptions = {},
): PublicationAuthorityObserver {
  const gh = options.gh ?? 'gh';
  const cwd = options.cwd ?? process.cwd();
  return {
    async observe(declaration) {
      const policy = declaration.policy;
      if (policy.provider !== 'github-release') {
        throw new Error(`GitHub observer cannot execute provider ${policy.provider}`);
      }
      if (policy.publicationAuthority !== 'provider-registry') {
        throw new Error(
          'GitHub mirror evidence is not internal-origin publication authority',
        );
      }
      const [ci, publication, release, commit] = await Promise.all([
        workflowEvidence({
          gh,
          cwd,
          repository: policy.repository,
          workflow: policy.ciWorkflow,
          sha: declaration.sha,
        }),
        workflowEvidence({
          gh,
          cwd,
          repository: policy.repository,
          workflow: policy.publicationWorkflow,
          sha: declaration.sha,
        }),
        ghJson({
          gh,
          cwd,
          endpoint: `repos/${policy.repository}/releases/tags/${encodeURIComponent(declaration.tag)}`,
          allowNotFound: true,
        }),
        tagCommit({
          gh,
          cwd,
          repository: policy.repository,
          tag: declaration.tag,
        }),
      ]);
      const parsedRelease = release === null ? null : GithubReleaseSchema.parse(release);
      const exactPublished =
        parsedRelease !== null &&
        !parsedRelease.draft &&
        parsedRelease.published_at !== null &&
        commit === declaration.sha;
      return PublicationAuthoritySnapshotSchema.parse({
        observedAt: (options.now?.() ?? new Date()).toISOString(),
        tag: { state: commit === null ? 'absent' : 'present', sha: commit },
        ci,
        publication,
        registry:
          parsedRelease === null
            ? {
                state: 'absent',
                releaseId: null,
                url: null,
                eventAt: null,
                digest: null,
              }
            : {
                state: exactPublished ? 'published' : 'unknown',
                releaseId: String(parsedRelease.id),
                url: parsedRelease.html_url,
                eventAt: parsedRelease.published_at,
                digest: canonicalDigest({
                  id: parsedRelease.id,
                  tag: parsedRelease.tag_name,
                  publishedAt: parsedRelease.published_at,
                  prerelease: parsedRelease.prerelease,
                  assets: parsedRelease.assets.map((asset) => ({
                    id: asset.id,
                    name: asset.name,
                    size: asset.size,
                    digest: asset.digest ?? null,
                  })),
                  commit,
                }),
              },
      });
    },
  };
}

import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import type { ReleaseRunIdentity } from '../contract/observation.ts';
import { DEPLOYMENT_REPOSITORY_DIRECTORY } from '../deployment/roots.ts';
import { readRunningDeploymentLayout } from '../deployment/running-layout.ts';
import type { NodeRelease } from './contract.ts';
import { isEndedRelease } from './fold.ts';
import { countCommits, listCommits } from './repository-objects.ts';
import {
  changeReleaseHistory,
  readPreviousPublication,
  readReleasesWithoutCommits,
  releaseTarget,
} from './store.ts';

/** The commits a record keeps; a release with more says how many there are. */
const COMMITS_KEPT = 200;
const REPOSITORIES_READ_AT_ONCE = 4;

type ReleaseCommits = Pick<NodeRelease, 'commitSubject' | 'commitCount' | 'commits'>;

/**
 * What a release brought: the first line of its commit and the commits since the one before it, the newest first.
 * `null` when the repository or the commit is not here. A release that goes back, or whose predecessor is not
 * among its ancestors, brought nothing that can be listed, and its count is `null`.
 */
export async function readReleaseCommits(
  repository: string,
  sha: string,
  previousSha: string | null,
): Promise<ReleaseCommits | null> {
  const read = Promise.all([
    listCommits(repository, sha, 1),
    previousSha === null ? null : countCommits(repository, previousSha, sha),
    previousSha === null
      ? null
      : listCommits(repository, `${previousSha}..${sha}`, COMMITS_KEPT),
  ]);
  // tolerates: a repository that is gone or does not answer; the release is remembered without its commits.
  const [own, commitCount, since] = await read.catch(() => [null, null, null] as const);
  const [commit] = own ?? [];
  return commit === undefined
    ? null
    : {
        commitSubject: commit.subject,
        commitCount,
        commits: commitCount === null ? [] : (since ?? []),
      };
}

/** Where the commits of a release lie on this machine; `null` when it does not say. */
async function repositoryOf(
  { cwd, identity }: NodeRelease,
  deployments: ReadonlyMap<string, string>,
): Promise<string | null> {
  if ('registry' in identity) return cwd ?? null;
  const root = deployments.get(releaseTarget(identity));
  if (root === undefined) return null;
  // tolerates: a layout that cannot be read; the repository is then looked for where the engine puts it.
  const layout = await readRunningDeploymentLayout(root, '.env').catch(() => null);
  return (
    (layout?.status === 'running' ? layout.repositoryRoot : null) ??
    path.join(root, DEPLOYMENT_REPOSITORY_DIRECTORY)
  );
}

/** A release by what makes it one. */
export interface ReleaseKey {
  readonly id: string;
  readonly identity: ReleaseRunIdentity;
}

/**
 * Writes the commits of releases into their records: of those just taken in, and at the first call of every one
 * kept before without. A deployment names its commit before its repository has it, so a running release is asked
 * for again at its next word.
 */
export function createCommitWriter(root: string) {
  let isFirst = true;
  return async (
    taken: readonly ReleaseKey[],
    deployments: readonly { identity: ReleaseRunIdentity; runtimeRoot: string }[],
  ): Promise<void> => {
    if (!isFirst && taken.length === 0) return;
    const releases = await readReleasesWithoutCommits(root, isFirst ? null : taken);
    isFirst = false;
    const roots = new Map(
      deployments.map(({ identity, runtimeRoot }) => [
        releaseTarget(identity),
        runtimeRoot,
      ]),
    );
    const read = await mapConcurrently(releases, {
      limit: REPOSITORIES_READ_AT_ONCE,
      run: async (release) => {
        const repository = await repositoryOf(release, roots);
        if (repository === null) return null;
        const previousSha =
          release.previousSha ??
          (release.kind === 'publication'
            ? await readPreviousPublication(root, release)
            : null);
        const commits = await readReleaseCommits(repository, release.sha, previousSha);
        if (commits !== null) return { release, previousSha, commits };
        return isEndedRelease(release.outcome)
          ? { release, previousSha, commits: { commitCount: null } }
          : null;
      },
    });
    const found = read.filter((one) => one !== null);
    if (found.length === 0) return;
    await changeReleaseHistory(root, (history) => {
      for (const { release, previousSha, commits } of found) {
        const now = history.find(release.id, release.identity);
        if (now !== null && now.node === null && now.sha === release.sha)
          history.keep({
            ...now,
            previousSha: now.previousSha ?? previousSha,
            ...commits,
          });
      }
    });
  };
}

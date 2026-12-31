import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import type { NodeReleaseCommit } from './commit-contract.ts';

const SUBJECT_LIMIT = 512;
const GIT_TIMEOUT_MS = 10_000;

/**
 * Asks a repository that belongs to somebody else, often as root: nothing of its configuration is run, nothing is
 * fetched, and only its objects are read.
 */
export async function readGit(
  repository: string,
  args: readonly string[],
  maxBytes = 1024 * 1024,
) {
  const result = await runFiniteCommand({
    argv: ['git', '--no-pager', '-c', 'safe.directory=*', '-C', repository, ...args],
    cwd: '/',
    environment: ambientEnvironmentWithoutInspector({
      GIT_NO_LAZY_FETCH: '1',
      GIT_TERMINAL_PROMPT: '0',
    }),
    descendants: 'terminate-after-leader',
    timeoutMs: GIT_TIMEOUT_MS,
    output: { capture: { maxBytes } },
  });
  return {
    code: result.exitCode,
    text: commandText(result, 'stdout', { trim: true, invalid: 'replace' }),
  };
}

const commitsIn = (text: string): NodeReleaseCommit[] =>
  text.split('\n').flatMap((line) => {
    const [sha, subject] = line.split('\0');
    return sha && subject ? [{ sha, subject: subject.slice(0, SUBJECT_LIMIT) }] : [];
  });

/** The newest commits of `what`, a commit or a range; `null` when the repository or the commit is not here. */
export async function listCommits(
  repository: string,
  what: string,
  limit: number,
  paths: readonly string[] = [],
): Promise<NodeReleaseCommit[] | null> {
  const { code, text } = await readGit(repository, [
    ...['rev-list', '--no-commit-header', '--format=%H%x00%s', `--max-count=${limit}`],
    ...[what, '--', ...paths],
  ]);
  return code === 0 ? commitsIn(text) : null;
}

/** How many commits of `sha` `since` does not have; `null` when one is not here or they went separate ways. */
export async function countCommits(
  repository: string,
  since: string,
  sha: string,
  /** Only the commits that touch these. */
  paths: readonly string[] = [],
): Promise<number | null> {
  const [ancestor, count] = await Promise.all([
    readGit(repository, ['merge-base', '--is-ancestor', since, sha]),
    readGit(repository, ['rev-list', '--count', `${since}..${sha}`, '--', ...paths]),
  ]);
  return ancestor.code === 0 && count.code === 0 ? Number(count.text) : null;
}

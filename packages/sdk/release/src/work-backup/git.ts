import path from 'node:path';
import type { CommandOutcome } from '../../../src/command.ts';
import { answerOf, lastWords } from './commands.ts';

const GIT_TIMEOUT_MS = 120_000;

/** Git asked so that it writes nothing: not the index it would refresh, and no lock. */
async function git(directory: string, args: readonly string[]): Promise<CommandOutcome> {
  return await answerOf(
    /* A file monitor would be started by the question, and keeps its state in the repository. */
    [
      'git',
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      '-C',
      directory,
      ...args,
    ],
    {
      timeoutMs: GIT_TIMEOUT_MS,
      environment: {
        GIT_OPTIONAL_LOCKS: '0',
        /* A repository Git cannot read is an error, and not the answer of the one around it. */
        GIT_CEILING_DIRECTORIES: path.dirname(directory),
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
      },
    },
  );
}

async function required(directory: string, args: readonly string[]): Promise<string> {
  const outcome = await git(directory, args);
  if (outcome.exitCode !== 0) throw new Error(`git ${args[0]}: ${lastWords(outcome)}`);
  return Buffer.from(outcome.stdout).toString('utf8');
}

/** A line of an answer, or `null` when Git has none to give: no branch, no commit, no remote. */
async function lineOrNull(
  directory: string,
  args: readonly string[],
): Promise<string | null> {
  const outcome = await git(directory, args);
  const line = Buffer.from(outcome.stdout).toString('utf8').trim();
  return outcome.exitCode === 0 && line !== '' ? line : null;
}

/** An address without the name and password a clone may keep in it. */
function withoutCredentials(remote: string): string {
  return remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
}

export interface RepositoryFacts {
  readonly remote: string | null;
  readonly branch: string | null;
  readonly head: string | null;
  readonly stashes: readonly string[];
  /** A second worktree: the branches and stashes are those of the repository it belongs to. */
  readonly linked: boolean;
}

export async function repositoryFacts(directory: string): Promise<RepositoryFacts> {
  const [remotes, branch, head, stashes, folders] = await Promise.all([
    required(directory, ['remote']),
    lineOrNull(directory, ['symbolic-ref', '--short', '--quiet', 'HEAD']),
    lineOrNull(directory, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    required(directory, ['stash', 'list', '--format=%H']),
    required(directory, [
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
      '--git-common-dir',
    ]),
  ]);
  const [own, common] = folders.trim().split('\n');
  const linked = own !== common;
  const names = remotes.split('\n').filter(Boolean);
  const name = names.includes('origin') ? 'origin' : names[0];
  const address =
    name === undefined ? null : await lineOrNull(directory, ['remote', 'get-url', name]);
  return {
    /* A remote that is a folder is lost with the machine, so it keeps nothing. */
    remote:
      address === null || /^(?:\/|\.|~|file:)/.test(address)
        ? null
        : withoutCredentials(address),
    branch,
    head,
    stashes: linked ? [] : stashes.split('\n').filter(Boolean),
    linked,
  };
}

export interface WorkingChanges {
  /** Changed and new files, as paths in the repository. */
  readonly present: readonly string[];
  readonly deleted: readonly string[];
  /** Folders Git does not look into: a repository of their own. */
  readonly repositories: readonly string[];
}

export async function workingChanges(directory: string): Promise<WorkingChanges> {
  const text = await required(directory, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--no-renames',
    '--ignore-submodules=none',
  ]);
  const present: string[] = [];
  const deleted: string[] = [];
  const repositories: string[] = [];
  for (const entry of text.split('\0').filter(Boolean)) {
    const state = entry.slice(0, 2);
    const file = entry.slice(3);
    if (file.endsWith('/')) repositories.push(file.slice(0, -1));
    else if (state[1] === 'D' || (state[0] === 'D' && state[1] === ' '))
      deleted.push(file);
    else present.push(file);
  }
  return { present, deleted, repositories };
}

/**
 * Write the commits and stashes no remote has into a Git bundle at `file`; `false` when a remote has them all.
 * One thread, so that the same commits are the same bytes and an unchanged hour adds nothing to the store.
 */
export async function bundleOwnCommits(
  directory: string,
  facts: RepositoryFacts,
  file: string,
): Promise<boolean> {
  const own = [
    ...(facts.linked ? [] : ['--branches']),
    ...(facts.head === null ? [] : ['HEAD']),
    ...(facts.stashes.length === 0 ? [] : ['refs/stash', ...facts.stashes]),
    /* Without a remote that will be there, what it once gave is as good as unpublished. */
    ...(facts.remote === null ? [] : ['--not', '--remotes']),
  ];
  if (own.length === 0 || own[0] === '--not') return false;
  const any = await required(directory, ['rev-list', '--max-count=1', ...own]);
  if (any.trim() === '') return false;
  const made = await git(directory, [
    '-c',
    'pack.threads=1',
    'bundle',
    'create',
    '--quiet',
    file,
    ...own,
  ]);
  if (made.exitCode !== 0) throw new Error(`git bundle: ${lastWords(made)}`);
  return true;
}

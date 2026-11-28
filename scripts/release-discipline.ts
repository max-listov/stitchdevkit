#!/usr/bin/env bun
import path from 'node:path';
import { git } from './release-readiness.ts';

/**
 * What the commits of a prepared release must look like.
 *
 * Asked at release time, of the commits between the previous release tag and
 * HEAD, never of history before it and never from `bun run gates`: gates run
 * on a tree whose commits do not exist yet. Nothing here rewrites a commit; a
 * refusal names the rule and what to change before the release is run again.
 */
export const COMMIT_TYPES: readonly string[] = [
  'feat',
  'fix',
  'test',
  'docs',
  'chore',
  'refactor',
  'perf',
  'build',
  'ci',
];
const SCOPE_REQUIRED = new Set(['feat', 'fix']);
/* A verb that names no behaviour on its own; it needs an object of at least two words. */
const VAGUE_VERB =
  /^(improve|improves|update|updates|cleanup|clean up|harden|refine|tweak|polish|enhance|adjust)\b\s*(.*)$/i;
const SUBJECT = new RegExp(
  `^(${COMMIT_TYPES.join('|')})(?:\\(([^()\\s]+)\\))?(!)?: (\\S.*)$`,
);
/* Attribution a harness appends; the repository owner is the only author on record. */
const ATTRIBUTION = [
  /^(co-authored-by|assisted-by|generated-by|[a-z]+-session)\s*:/im,
  /generated with/i,
];

export type DisciplineRule =
  | 'commit-subject-format'
  | 'commit-scope-required'
  | 'commit-subject-vague'
  | 'commit-body-required'
  | 'commit-no-attribution'
  | 'release-commit-is-the-bump';

export interface DisciplineViolation {
  rule: DisciplineRule;
  /** Short commit id, or the commit the rule is about. */
  commit: string;
  message: string;
}

export interface ReleaseCommit {
  sha: string;
  message: string;
  files: string[];
}

function packagesTouched(files: string[]): string[] {
  const names = new Set<string>();
  for (const file of files) {
    const match = file.match(/^packages\/([^/]+)\//);
    if (match?.[1]) names.add(match[1]);
  }
  return [...names].sort();
}

export function commitViolations(commit: ReleaseCommit): DisciplineViolation[] {
  const [subject = '', ...rest] = commit.message.split('\n');
  const body = rest.join('\n').trim();
  const id = commit.sha.slice(0, 8);
  const found: DisciplineViolation[] = [];
  const add = (rule: DisciplineRule, message: string) =>
    found.push({ rule, commit: id, message });

  const parsed = subject.match(SUBJECT);
  if (!parsed) {
    add(
      'commit-subject-format',
      `subject "${subject}" is not \`<type>(<scope>): <result>\` with type one of ${COMMIT_TYPES.join('/')}. Reword the commit (git commit --amend or an interactive rebase before the release), naming the concrete result.`,
    );
  } else {
    const [, type = '', scope, , result = ''] = parsed;
    if (SCOPE_REQUIRED.has(type) && !scope) {
      add(
        'commit-scope-required',
        `"${subject}" has no scope; ${type} commits name the area they change, for example \`${type}(release): ${result}\`.`,
      );
    }
    const vague = result.match(VAGUE_VERB);
    if (vague && (vague[2] ?? '').split(/\s+/).filter(Boolean).length < 2) {
      add(
        'commit-subject-vague',
        `"${subject}" names an action but not what changed. Say what behaviour or object changed instead of "${vague[1]}" alone.`,
      );
    }
  }
  const packages = packagesTouched(commit.files);
  if (packages.length > 1 && body === '') {
    add(
      'commit-body-required',
      `the commit touches ${packages.length} packages (${packages.join(', ')}) and has no body. Add two to five lines on the behaviour and why it spans packages.`,
    );
  }
  if (ATTRIBUTION.some((pattern) => pattern.test(commit.message))) {
    add(
      'commit-no-attribution',
      'the message carries an agent attribution trailer or "generated with" line. Remove it; the repository owner is the only author on record.',
    );
  }
  return found;
}

/** `git log` output as `parseReleaseCommits` reads it: record, sha, message, files. */
export const RELEASE_LOG_FORMAT = '%x1e%H%x1f%B%x1f';

export function parseReleaseCommits(log: string): ReleaseCommit[] {
  return log
    .split('\x1e')
    .filter((record) => record.trim() !== '')
    .map((record) => {
      const [sha = '', message = '', files = ''] = record.split('\x1f');
      return {
        sha: sha.trim(),
        message: message.replace(/\s+$/, ''),
        files: files.split('\n').filter((line) => line.trim() !== ''),
      };
    });
}

async function versionAt(root: string, revision: string): Promise<string | null> {
  const shown = await git(root, ['show', `${revision}:package.json`]);
  if (!shown.ok) return null;
  try {
    const version = JSON.parse(shown.out).version;
    return typeof version === 'string' ? version : null;
  } catch {
    // tolerates: a package.json that is not JSON has no readable version; the caller reports it as "unreadable" and refuses the release.
    return null;
  }
}

/**
 * The transaction tags the commit it publishes, the candidate: HEAD, or the
 * candidate gated on top of HEAD before it is committed. The tag then names the
 * commit that moved the version only when the candidate is that commit; a release
 * cut from a later fix would carry a tag that points at the fix.
 */
export async function releaseCommitViolation(
  root: string,
  revision = 'HEAD',
): Promise<DisciplineViolation | null> {
  const head = (await git(root, ['rev-parse', revision])).out;
  const now = await versionAt(root, revision);
  const before = await versionAt(root, `${revision}^`);
  if (now !== null && now !== before) return null;
  return {
    rule: 'release-commit-is-the-bump',
    commit: head.slice(0, 8),
    message: `HEAD does not change the version in package.json (${before ?? 'none'} → ${now ?? 'unreadable'}), but the release tag is created on HEAD. Release from the commit that bumps the version: fold the bump into the release's last commit or move the bump to HEAD.`,
  };
}

export async function inspectReleaseDiscipline(
  root: string,
  version: string,
  revision = 'HEAD',
): Promise<{ range: string; commits: number; violations: DisciplineViolation[] }> {
  const tags = await git(root, [
    'tag',
    '--merged',
    revision,
    '--list',
    'v*',
    '--sort=-v:refname',
  ]);
  const previous = tags.out
    .split('\n')
    .find((tag) => tag !== '' && tag !== `v${version}`);
  const range = previous ? `${previous}..${revision}` : revision;
  const log = await git(root, [
    'log',
    '--no-merges',
    '--name-only',
    `--format=${RELEASE_LOG_FORMAT}`,
    range,
  ]);
  if (!log.ok) throw new Error(`Cannot read the commits of ${range}`);
  const commits = parseReleaseCommits(log.out);
  const violations = commits.flatMap(commitViolations);
  const bump = await releaseCommitViolation(root, revision);
  if (bump) violations.push(bump);
  return { range, commits: commits.length, violations };
}

/** The refusal text for `bun run release`, or null when the commits are fit to release. */
export async function releaseDisciplineRefusal(
  root: string,
  version: string,
  revision = 'HEAD',
): Promise<string | null> {
  const { range, commits, violations } = await inspectReleaseDiscipline(
    root,
    version,
    revision,
  );
  if (violations.length === 0) return null;
  return [
    `release-commit-discipline: ${violations.length} problem(s) in ${commits} commit(s) of ${range}`,
    ...violations.map((item) => `  [${item.rule}] ${item.commit}: ${item.message}`),
  ].join('\n');
}

if (import.meta.main) {
  const root = process.cwd();
  const version = (await Bun.file(path.join(root, 'package.json')).json()).version;
  const refusal = await releaseDisciplineRefusal(root, version);
  console.log(refusal ?? `✓ release commits: ${version} is fit to release`);
  process.exit(refusal ? 1 : 0);
}

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import {
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../../src/command.ts';
import {
  orNullWhenAbsent,
  orNullWhenAbsentSync,
  readDirentsOrEmpty,
  readTextOrNullSync,
} from '../../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../../src/wire-primitives.ts';
import { boundedEngineCommandPath } from '../../engine/command.ts';

/**
 * How many entries one declared witness may walk before it stops counting.
 *
 * A witness exists to say "something under here moved", and a directory with a
 * hundred thousand files answers that as well from its first thousand as from
 * all of them — but it answers it a hundred times slower, on every frame. The
 * bound is reported rather than hidden: a truncated witness is still a usable
 * change signal, and a consumer that is told it is truncated can decide whether
 * it wants to look itself.
 */
export const MAX_WORKTREE_WITNESS_ENTRIES = 4_096;

const WorktreeWitnessSchema = z.strictObject({
  /** The declared relative path, exactly as the subscriber named it. */
  at: z.string().min(1).max(512),
  /** Absent from the tree is a state, not an error: the path may appear later. */
  present: z.boolean(),
  digest: z.string().length(64).nullable(),
  entries: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
type WorktreeWitness = z.infer<typeof WorktreeWitnessSchema>;

const WorktreeChangeCountsSchema = z.strictObject({
  staged: z.number().int().nonnegative(),
  unstaged: z.number().int().nonnegative(),
  untracked: z.number().int().nonnegative(),
  conflicted: z.number().int().nonnegative(),
  renamed: z.number().int().nonnegative(),
});
type WorktreeChangeCounts = z.infer<typeof WorktreeChangeCountsSchema>;

export const WorktreeSummarySchema = z.strictObject({
  schema: z.literal('node-worktree-summary/v1'),
  /** `null` on a repository whose first commit does not exist yet. */
  head: GitShaSchema.nullable(),
  /** `null` on a detached HEAD, which is a normal state for a checked-out release. */
  branch: z.string().min(1).max(256).nullable(),
  changes: WorktreeChangeCountsSchema,
  witnesses: z.array(WorktreeWitnessSchema),
  /**
   * One digest over everything above.
   *
   * The consumer used to build a fingerprint by walking the whole tree and
   * stat-ing every file, because polling was the only thing it had: with no
   * observer on the node, the fingerprint had to carry the change detection.
   * It does not any more — the observer notices, and this only has to *differ*
   * when the state does. So it is a digest of what git already knows plus the
   * declared witnesses, which costs one `git status` instead of a walk of the
   * whole tree.
   */
  revision: z.string().length(64),
});
type WorktreeSummary = z.infer<typeof WorktreeSummarySchema>;

export type WorktreeCommand = (
  args: readonly string[],
  stdin?: string,
) => Promise<{ code: number; stdout: string }>;

const WORKTREE_GIT_TIMEOUT_MS = 10_000;
const WORKTREE_GIT_MAX_OUTPUT_BYTES = 4 * 1_048_576;

/**
 * Run git inside one worktree, on a fixed executable path.
 *
 * The node resolves `git` the way every other host command in this package is
 * resolved — from a bounded list of system directories rather than from whatever
 * `PATH` the calling process happened to carry. Output is capped by the read
 * itself: a status of a tree with a million changes is not a frame anybody can
 * use, and the cap is the one on the frame rather than a second number here.
 *
 * `GIT_OPTIONAL_LOCKS=0` is one of two independent covers over the same hole, and
 * the measurement says exactly that. This runs inside a tree a filesystem observer
 * is watching, and answering a frame for a tree whose index is stale makes git
 * refresh it — a write, inside the watched tree, caused by the reading of it. The
 * observer would then read its own reading as a change and never stop.
 *
 * Proved by mutation, in three runs: removing this flag alone changes nothing,
 * because the observer ignores git's internals; removing the ignore list alone
 * changes nothing, because with optional locks off git does not write; removing
 * both makes a still tree report change in 54 ms. Two cheap covers over a loop are
 * worth keeping, as long as neither is mistaken for the only one.
 */
export function createWorktreeGit(root: string, signal?: AbortSignal): WorktreeCommand {
  return async (args, stdin) => {
    const result = await runFiniteCommand({
      argv: ['git', ...args],
      cwd: root,
      environment: declaredEnvironment({
        ...Bun.env,
        GIT_OPTIONAL_LOCKS: '0',
        PATH: boundedEngineCommandPath(),
      }),
      descendants: 'terminate-after-leader',
      stop: { target: 'group', graceMs: 1_000 },
      ...(stdin === undefined ? {} : { stdin: new TextEncoder().encode(stdin) }),
      // Bound discovery/status reads inside the 25s subscription lifetime.
      timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
      output: { capture: { maxBytes: WORKTREE_GIT_MAX_OUTPUT_BYTES } },
      ...(signal ? { signal } : {}),
    });
    if (result.exitCode === null)
      throw new Error(`worktree-git-terminated: ${args[0]}: ${result.signal}`);
    return {
      code: result.exitCode,
      stdout: commandText(result, 'stdout', { trim: false, invalid: 'replace' }),
    };
  };
}

const NUL = String.fromCharCode(0);

/**
 * Count the changes git reports, by the kind a reader can act on.
 *
 * Porcelain v1 with `-z`, because the field separator has to survive a path with
 * a newline in it — and a rename record carries two paths in one record, which
 * is the one place a naive split on the separator loses the alignment of
 * everything after it.
 */
export function countWorktreeChanges(porcelain: string): WorktreeChangeCounts {
  const counts: WorktreeChangeCounts = {
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    renamed: 0,
  };
  const records = porcelain.split(NUL);
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined || record.length < 3) continue;
    const staged = record[0] ?? ' ';
    const unstaged = record[1] ?? ' ';
    if (staged === '?' && unstaged === '?') {
      counts.untracked += 1;
      continue;
    }
    if (
      staged === 'U' ||
      unstaged === 'U' ||
      (staged === 'A' && unstaged === 'A') ||
      (staged === 'D' && unstaged === 'D')
    ) {
      counts.conflicted += 1;
      continue;
    }
    if (staged === 'R' || staged === 'C') {
      counts.renamed += 1;
      /* The record that follows a rename is its origin path, not a change. */
      index += 1;
    }
    if (staged !== ' ' && staged !== '?') counts.staged += 1;
    if (unstaged !== ' ' && unstaged !== '?') counts.unstaged += 1;
  }
  return counts;
}

async function witnessOne(
  root: string,
  at: string,
  maxEntries: number,
): Promise<WorktreeWitness> {
  const target = path.join(root, at);
  const rooted = path.relative(root, target);
  if (rooted.startsWith('..') || path.isAbsolute(rooted))
    throw new Error(`worktree-witness-outside-root: ${at}`);
  /*
   * Only a path that is not there is "not present"; a name that vanishes between the listing and
   * its `stat` is churn and is skipped. A tree that cannot be read raises: a digest of the part
   * that could be read would be witnessed as the whole.
   */
  const attributes = await orNullWhenAbsent(() => stat(target));
  if (!attributes)
    return { at, present: false, digest: null, entries: 0, truncated: false };
  const hash = createHash('sha256');
  let entries = 0;
  let truncated = false;
  const walk = async (directory: string): Promise<void> => {
    if (truncated) return;
    const listing = await readDirentsOrEmpty(directory);
    for (const entry of [...listing].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )) {
      if (truncated) return;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entries >= maxEntries) {
        truncated = true;
        return;
      }
      const file = await orNullWhenAbsent(() => stat(child));
      if (!file) continue;
      entries += 1;
      hash.update(`${path.relative(root, child)} ${file.size} ${file.mtimeMs}\n`);
    }
  };
  if (attributes.isDirectory()) await walk(target);
  else {
    entries = 1;
    hash.update(`${rooted} ${attributes.size} ${attributes.mtimeMs}\n`);
  }
  return { at, present: true, digest: hash.digest('hex'), entries, truncated };
}

/** The part of a read that walks the tree: `git status` and the witnesses. */
async function walkWorktree(input: {
  root: string;
  witnesses?: readonly string[];
  git: WorktreeCommand;
  maxWitnessEntries?: number;
}): Promise<{ status: string; witnesses: WorktreeWitness[] }> {
  const status = await input.git([
    'status',
    '--porcelain',
    '--untracked-files=all',
    '-z',
  ]);
  if (status.code !== 0)
    throw new Error(
      `worktree-status-unreadable: ${input.root} (git exit ${status.code})`,
    );
  const witnesses = await Promise.all(
    (input.witnesses ?? []).map((at) =>
      witnessOne(input.root, at, input.maxWitnessEntries ?? MAX_WORKTREE_WITNESS_ENTRIES),
    ),
  );
  return { status: status.stdout, witnesses };
}

/**
 * What a watched tree remembers of its last read: the walk that `git status` and the witnesses
 * make, kept while the watch has seen no event since it began and HEAD names the same commit on
 * the same branch.
 *
 * A subscription lives 25 s and its reader renews it, and every renewal opens with a read: a
 * panel holding eight trees open asked `git status --untracked-files=all` sixteen to twenty-four
 * times a minute of trees where nothing had moved, and that was most of the resident read
 * service's core. The watch hears every write to the tree, its `.gitignore` files, the index and
 * HEAD; HEAD and the branch are asked again on every read, so a ref that moves without touching
 * the index (`reset --soft`, `update-ref`) still walks the tree again.
 */
/**
 * Resolves `HEAD` and the current branch directly from loose git files when the checkout uses a
 * standard `.git/HEAD` + loose `refs/heads/<branch>` layout. Any packed ref, unborn branch, linked
 * worktree `commondir`, reftable store or unreadable path returns `null` so the caller falls back
 * to `git rev-parse` / `git symbolic-ref`.
 */
function readLooseGitHead(
  root: string,
): { head: string | null; branch: string | null } | null {
  try {
    const dotGit = path.join(root, '.git');
    const dotGitStats = lstatSync(dotGit);
    let gitDir: string;
    if (dotGitStats.isDirectory()) {
      gitDir = dotGit;
    } else if (dotGitStats.isFile()) {
      const pointer = readFileSync(dotGit, 'utf8').trim();
      if (!pointer.startsWith('gitdir:')) return null;
      gitDir = path.resolve(root, pointer.slice('gitdir:'.length).trim());
      if (
        orNullWhenAbsentSync(() => lstatSync(path.join(gitDir, 'commondir'))) !== null
      ) {
        return null;
      }
    } else {
      return null;
    }
    if (orNullWhenAbsentSync(() => lstatSync(path.join(gitDir, 'reftable'))) !== null) {
      return null;
    }
    const rawHead = readTextOrNullSync(path.join(gitDir, 'HEAD'))?.trim();
    if (!rawHead) return null;
    if (GitShaSchema.safeParse(rawHead).success) {
      return { head: rawHead, branch: null };
    }
    if (!rawHead.startsWith('ref: refs/heads/')) return null;
    const branch = rawHead.slice('ref: refs/heads/'.length).trim();
    if (!branch || /[\0\r\n]/.test(branch)) return null;
    const headsDir = path.join(gitDir, 'refs', 'heads');
    const refFile = path.resolve(headsDir, branch);
    const relativeRef = path.relative(headsDir, refFile);
    if (!relativeRef || relativeRef.startsWith('..') || path.isAbsolute(relativeRef)) {
      return null;
    }
    const rawSha = readTextOrNullSync(refFile)?.trim();
    if (!rawSha || !GitShaSchema.safeParse(rawSha).success) return null;
    return { head: rawSha, branch };
  } catch {
    // tolerates: non-standard, packed or unreadable git ref layouts fall back to spawning git.
    return null;
  }
}

export type WorktreeReadMemo = {
  /** Moves on every event the watch of this tree delivers. */
  generation: () => number;
  last: {
    generation: number;
    head: string | null;
    branch: string | null;
    witnessKey: string;
    status: string;
    witnesses: WorktreeWitness[];
    summary: WorktreeSummary;
  } | null;
};

/**
 * Read one worktree the way the node can: ask git, and witness what was asked
 * for.
 *
 * The witnesses are size and modification time rather than content. That is a
 * change *witness* and is named one: a checkout that writes old bytes with a new
 * timestamp moves it without the content moving, which costs a consumer one
 * redundant read. The failure that would matter is the other direction, and it
 * needs a file to change content while keeping its size and its nanosecond
 * timestamp.
 */
export async function readWorktreeSummary(input: {
  root: string;
  witnesses?: readonly string[];
  git: WorktreeCommand;
  /** Injected so the bound is provable without building a tree the size of it. */
  maxWitnessEntries?: number;
  /** The watch's memory of this tree: an unchanged tree is not walked again. */
  memo?: WorktreeReadMemo;
}): Promise<WorktreeSummary> {
  const generation = input.memo?.generation();
  const looseHead = readLooseGitHead(input.root);
  let head: string | null;
  let branch: string | null;
  if (looseHead !== null) {
    head = looseHead.head;
    branch = looseHead.branch;
  } else {
    const [headAnswer, branchAnswer] = await Promise.all([
      input.git(['rev-parse', 'HEAD']),
      input.git(['symbolic-ref', '--short', 'HEAD']),
    ]);
    head = headAnswer.code === 0 ? headAnswer.stdout.trim() : null;
    branch = branchAnswer.code === 0 ? branchAnswer.stdout.trim() : null;
  }
  const witnessKey = JSON.stringify(input.witnesses ?? []);
  const kept = input.memo?.last;
  if (
    kept &&
    kept.generation === generation &&
    kept.head === head &&
    kept.branch === branch &&
    kept.witnessKey === witnessKey
  ) {
    return kept.summary;
  }
  const walked = await walkWorktree(input);
  const summary = {
    schema: 'node-worktree-summary/v1',
    head,
    branch,
    changes: countWorktreeChanges(walked.status),
    witnesses: walked.witnesses,
  };
  const revision = sha256Hex(
    JSON.stringify([summary.head, summary.branch, summary.changes, summary.witnesses]),
  );
  const validated = WorktreeSummarySchema.parse({ ...summary, revision });
  if (input.memo && generation !== undefined) {
    input.memo.last = {
      ...walked,
      generation,
      head,
      branch,
      witnessKey,
      summary: validated,
    };
  }
  return validated;
}

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertReleaseMovesForward } from '../../product/production-forwardness.ts';
import { readTrustedLineageAnchor } from '../../product/production-lineage.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../command.ts';
import { operatorLine } from '../command-output.ts';
import {
  assertDirectReleasePath,
  createReleaseLayout,
  getActiveReleaseSha,
  PREWARM_MARKER_NAME,
  pathExists,
} from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import {
  type GitWorktreeEntry,
  readGitWorktreeInventory,
} from '../worktree-inventory.ts';
import { fetchReleaseSource } from './fetch-source.ts';

/**
 * The lines of `git status --porcelain` that are somebody else's doing.
 *
 * The interrupted-candidate refusal exists to catch a human edit in a release
 * root, and it refused anything at all — including the prewarm marker the
 * engine writes there itself. A consumer's releases stopped on one line of
 * output naming a file nobody but the engine had touched, and the way out was
 * removing the directory by hand.
 *
 * Only the engine's own artifacts are excused, by name. Everything else still
 * refuses: the point is to tell an intruder from ourselves, not to stop
 * looking.
 */
export function foreignStatusLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .filter((line) => !line.endsWith(PREWARM_MARKER_NAME));
}

/** Whether the candidate's prewarm marker says the prewarm also built it. */
async function prewarmBuiltCandidate(releaseRoot: string): Promise<boolean> {
  const marker = Bun.file(path.join(releaseRoot, PREWARM_MARKER_NAME));
  if (!(await marker.exists())) return false;
  // tolerates: a marker that cannot be read says nothing was built, which keeps the refusal.
  const parsed = z
    .object({ prebuilt: z.object({}).optional() })
    .safeParse(await marker.json().catch(() => null));
  return parsed.success && parsed.data.prebuilt !== undefined;
}

/**
 * A sparse release tree registered and never filled, or filled in part — its process died between
 * `worktree add` and the end of the `read-tree` that fills it, which writes the commit's files
 * before the index — holds its `.git` file, at most files of the commit, and an empty index, so
 * every file of the commit reads as deleted. It is the engine's own, and is removed as one; a tree
 * holding anything the commit does not name is a changed candidate, and refused as one.
 */
async function unfilledReleaseTree(releaseRoot: string): Promise<boolean> {
  const entries = (await readdir(releaseRoot)).filter((entry) => entry !== '.git');
  const git = (args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: releaseRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
  const indexed = await git(['ls-files']);
  if (indexed.exitCode !== 0 || indexed.stdout.trim() !== '') return false;
  if (entries.length === 0) return true;
  const committed = await git(['ls-tree', '-z', '--name-only', 'HEAD']);
  if (committed.exitCode !== 0) return false;
  const names = new Set(committed.stdout.split('\0').filter(Boolean));
  return entries.every((entry) => names.has(entry));
}

async function removeInterruptedCandidate(
  options: ReleaseOptions,
  layout: ReturnType<typeof createReleaseLayout>,
): Promise<void> {
  const releaseRoot = layout.releaseRoot;
  if (!(await pathExists(releaseRoot))) return;
  await assertInterruptedCandidateClean(releaseRoot);
  /*
   * Forced, because the status is the check: the only untracked file left
   * is our own prewarm marker, and Git refuses a plain remove for exactly that.
   */
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'remove', '--force', releaseRoot],
    cwd: options.project.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await rm(layout.runtimeStateRoot, { recursive: true, force: true });
  operatorLine(`✓ removed clean interrupted candidate: ${releaseRoot}`);
}

/** The reader may only accept a nonempty interrupted tree that Git can clean up. */
export async function assertInterruptedCandidateCanBeReplaced(
  layout: ReturnType<typeof createReleaseLayout>,
): Promise<void> {
  if ((await readdir(layout.releaseRoot)).length === 0) return;
  const worktrees = await readGitWorktreeInventory(layout.repositoryRoot);
  if (!worktrees.has(layout.releaseRoot))
    throw new Error('deployment-install-unowned-candidate');
  await assertInterruptedCandidateClean(layout.releaseRoot);
}

async function assertInterruptedCandidateClean(releaseRoot: string): Promise<void> {
  if (!(await unfilledReleaseTree(releaseRoot))) await assertCandidateClean(releaseRoot);
}

/** A candidate left behind holds nothing anybody but the engine changed, or it is refused. */
async function assertCandidateClean(releaseRoot: string): Promise<void> {
  const status = await runStageCommand({
    command: 'git',
    args: ['--no-optional-locks', 'status', '--porcelain'],
    cwd: releaseRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  /*
   * A prewarm that built the candidate leaves the build's untracked files beside its marker, and
   * a red source gate leaves that candidate behind on purpose. They are the engine's own doing:
   * refusing them would stop every later release of any commit on a directory nobody but the
   * engine wrote. A changed tracked file is still somebody else's and still refuses.
   */
  const prebuilt = await prewarmBuiltCandidate(releaseRoot);
  const foreign = foreignStatusLines(status.stdout).filter(
    (line) => !(prebuilt && line.startsWith('??')),
  );
  if (status.exitCode !== 0 || foreign.length > 0) {
    throw new Error(
      `Interrupted candidate is not clean: ${releaseRoot}${
        foreign.length > 0 ? `\n${foreign.join('\n')}` : ''
      }`,
    );
  }
}

export async function removeInterruptedCandidates(
  options: ReleaseOptions,
  layout: ReturnType<typeof createReleaseLayout>,
  inventory?: Map<string, GitWorktreeEntry>,
): Promise<number> {
  const entries = await readdir(layout.releasesRoot, { withFileTypes: true });
  const activeSha = await getActiveReleaseSha(layout);
  const worktrees = inventory ?? (await readGitWorktreeInventory(layout.repositoryRoot));
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidateLayout = createReleaseLayout({ ...options, sha: entry.name });
    const releaseRoot = candidateLayout.releaseRoot;
    assertDirectReleasePath(layout, releaseRoot);
    const metadataPath = candidateLayout.metadataPath;
    if (await pathExists(metadataPath)) continue;
    if (entry.name === activeSha) continue;
    if (!worktrees.has(path.resolve(releaseRoot))) continue;
    await removeInterruptedCandidate(options, candidateLayout);
    removed += 1;
  }
  return removed;
}

/** Check lineage only after the node has resolved the runtime root. */
export async function assertReleaseSourceForwardness(
  options: ReleaseOptions,
): Promise<void> {
  const layout = createReleaseLayout(options);
  const activeSha = await getActiveReleaseSha(layout);
  if (activeSha) {
    const trustedAnchor = await readTrustedLineageAnchor(layout.runtimeRoot, activeSha);
    if (options.lineageAnchor && options.lineageAnchor !== trustedAnchor) {
      throw new Error(
        `Production lineage changed before sync: expected ${options.lineageAnchor}, received ${trustedAnchor}`,
      );
    }
    await assertReleaseMovesForward({
      repositoryRoot: layout.repositoryRoot,
      branch: options.project.branch,
      activeSha: trustedAnchor,
      targetSha: options.sha,
    });
  }
}

/** Standalone synchronization composes import and runtime lineage verification. */
export async function syncSource(options: ReleaseOptions): Promise<void> {
  await fetchReleaseSource(options);
  await assertReleaseSourceForwardness(options);
}

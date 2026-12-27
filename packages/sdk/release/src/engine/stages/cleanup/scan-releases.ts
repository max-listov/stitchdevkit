import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../../src/exact-mode-directory.ts';
import { parseJsonOrNull } from '../../../../../src/json-text.ts';
import { GitShaSchema, isGitSha } from '../../../../../src/wire-primitives.ts';
import { createReleaseLayout, getActiveReleaseSha, pathExists } from '../../layout.ts';
import { readReleaseIdentity } from '../../metadata.ts';
import { readGitWorktreeInventory } from '../../worktree-inventory.ts';
import type { CleanupRun, ReleaseRoot } from './run.ts';

/**
 * What this pass asks of a lifecycle receipt: whose it is. The rest of the document is of the engine that
 * wrote it, and an engine that has since renamed a field would read its own old release as corrupt
 * and never remove it.
 */
const ReceiptIdentitySchema = z.looseObject({ sha: GitShaSchema });

/** A serving release whose metadata is gone cannot be judged, so every release is kept (see `retainMinimumGenerations`). */
async function noteMissingActiveEvidence(run: CleanupRun): Promise<void> {
  const { activeSha } = run;
  if (!activeSha) return;
  const activeLayout = createReleaseLayout({ ...run.options, sha: activeSha });
  if (await pathExists(activeLayout.metadataPath)) return;
  run.activeEvidenceMissing = true;
  run.candidates.push({
    sha: activeSha,
    classification: 'ambiguous',
    strategy: 'none',
    outcome: 'refused',
    reason: 'active release evidence is missing',
  });
}

/**
 * One directory of the releases root as a release, or `null` when it is refused or not a
 * release at all. A refusal is recorded as a candidate: it stays on disk and is reported.
 */
async function readReleaseRoot(
  run: CleanupRun,
  name: string,
): Promise<ReleaseRoot | null> {
  const refuse = (
    classification: 'unknown' | 'ambiguous' | 'corrupt',
    reason: string,
  ): null => {
    /* The window and the pins are counted from the serving release; without it nothing else is judged. */
    if (name === run.activeSha) run.activeEvidenceMissing = true;
    run.candidates.push({
      sha: name,
      classification,
      strategy: 'none',
      outcome: 'refused',
      reason,
    });
    return null;
  };
  if (!isGitSha(name))
    return refuse('unknown', 'directory name is not an exact release SHA');
  const candidateLayout = createReleaseLayout({ ...run.options, sha: name });
  if (!(await pathExists(candidateLayout.metadataPath))) {
    const releaseRoot = path.resolve(candidateLayout.releaseRoot);
    if (name === run.activeSha || !run.worktrees.get(releaseRoot)) return null;
    const metadata = await lstat(releaseRoot);
    return { sha: name, preparedAt: metadata.mtime.toISOString(), interrupted: true };
  }
  try {
    const metadata = await readReleaseIdentity(candidateLayout);
    if (metadata.sha !== name)
      return refuse('ambiguous', 'release metadata identity differs from directory name');
    if (await pathExists(candidateLayout.lifecycleReceiptPath)) {
      const receipt = ReceiptIdentitySchema.safeParse(
        parseJsonOrNull(await readFile(candidateLayout.lifecycleReceiptPath, 'utf8')),
      );
      if (!receipt.success || receipt.data.sha !== metadata.sha)
        return refuse(
          'corrupt',
          'release lifecycle receipt is not JSON or names another release',
        );
    }
    return { sha: metadata.sha, preparedAt: metadata.preparedAt, interrupted: false };
  } catch {
    return refuse('corrupt', 'release metadata is unreadable or invalid');
  }
}

/**
 * Finds the serving release and every release root, newest first.
 *
 * Each directory is either a release, an interrupted candidate (a registered worktree that
 * never wrote its identity) or a refusal that stays on disk and is reported with its reason.
 */
export async function scanReleaseRoots(run: CleanupRun): Promise<void> {
  const { layout } = run;
  await mkdirExactMode(layout.releasesRoot, { mode: 0o755, recursive: true });
  run.activeSha = await getActiveReleaseSha(layout);
  await noteMissingActiveEvidence(run);
  run.worktrees = await readGitWorktreeInventory(layout.repositoryRoot);
  const entries = await readdir(layout.releasesRoot, { withFileTypes: true });
  const releases: ReleaseRoot[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const release = await readReleaseRoot(run, entry.name);
    if (release) releases.push(release);
  }
  releases.sort((left, right) => right.preparedAt.localeCompare(left.preparedAt));
  run.releases = releases;
}

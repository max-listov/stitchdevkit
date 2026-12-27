import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { normalizePosixPath } from '../../../src/posix-path.ts';
import { resolveReleaseBuildBatches } from '../contract/commands.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { findOverlappingReusedOutput } from './build-cache.ts';
import { operatorLine } from './command-output.ts';
import {
  buildWorkspaceLockFile,
  buildWorkspaceRoot,
  ensureRuntimeRoot,
  type ReleaseLayout,
} from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { measureStageOperation } from './stage-operations.ts';
import { builtOutputsOf } from './stages/prepare-candidate.ts';

const PRESERVED_CACHE_DIR_NAME = '.build-workspace-preserved';
const FILES_PLACED_AT_ONCE = 64;
const DIRECTORIES_WALKED_AT_ONCE = 8;

interface StableBuildPlan {
  workspaceRoot: string;
  lockFile: string;
  /** Built outputs declared for this candidate (excluding reused outputs and caches). */
  builtOutputs: readonly string[];
  /** Next `.next/cache` directories kept directly in the workspace (not owned by `buildCaches`). */
  unmanagedNextCaches: readonly string[];
  /** Relative paths copied/linked back from the workspace into `layout.releaseRoot`. */
  transferPaths: readonly string[];
  /** Relative paths omitted during transfer so unmanaged build caches stay workspace-owned. */
  excludedTransferPaths: readonly string[];
}

function normalizeRelative(value: string): string {
  return normalizePosixPath(value).replace(/\/+$/, '');
}

function containsRelative(parent: string, child: string): boolean {
  const a = normalizeRelative(parent);
  const b = normalizeRelative(child);
  return a === b || b.startsWith(`${a}/`);
}

function isNextOutputPath(relativePath: string): boolean {
  const normalized = normalizeRelative(relativePath);
  return normalized === '.next' || normalized.endsWith('/.next');
}

function isNextStandaloneOutputPath(relativePath: string): boolean {
  const normalized = normalizeRelative(relativePath);
  return normalized === '.next/standalone' || normalized.endsWith('/.next/standalone');
}

function isNextBuildCachePath(relativePath: string): boolean {
  const normalized = normalizeRelative(relativePath);
  return normalized === '.next/cache' || normalized.endsWith('/.next/cache');
}

/** Whether any path segment lies at or inside a Next.js `.next` output tree. */
export function isInsideNextOutputPath(relativePath: string): boolean {
  return normalizeRelative(relativePath).split('/').includes('.next');
}

/** Drop redundant descendants when an ancestor is already in the transfer list. */
function pruneNestedPaths(paths: readonly string[]): string[] {
  const sorted = [...new Set(paths.map(normalizeRelative).filter(Boolean))].sort();
  const kept: string[] = [];
  for (const entry of sorted) {
    if (kept.some((ancestor) => containsRelative(ancestor, entry))) continue;
    kept.push(entry);
  }
  return kept;
}

/**
 * Decide whether this candidate builds a Next.js output and therefore runs at the project's
 * stable build path (`<runtimeRoot>/build-workspace`).
 *
 * Next.js keys both webpack and Turbopack persistent caches by absolute project and `node_modules`
 * paths, so building directly in `releases/<sha>` invalidates every cached module on every new
 * commit. Selective releases that reuse the Next output skip the workspace completely. Whether
 * they may reuse it is the plan's to say: an output built with another environment file than the
 * node holds is not in `reusedOutputs`, because `next build` wrote the file's values into it, so it
 * is built here like any other (`plan/environment-file-rebuild.ts`).
 */
export function resolveStableBuildPlan(
  options: ReleaseOptions,
  layout: Pick<ReleaseLayout, 'runtimeRoot'>,
): StableBuildPlan | null {
  if (options.releaseArtifact) return null;
  if (resolveReleaseBuildBatches(options.project, options.plan).length === 0) return null;

  const reusedOutputs = options.plan?.reusedOutputs ?? [];
  const builtOutputs = (
    options.plan
      ? builtOutputsOf(options.plan)
      : [...new Set(options.project.processes.flatMap((process) => process.outputs))]
  )
    .map(normalizeRelative)
    .filter(Boolean);

  const eligibleCaches = options.project.buildCaches.filter(
    (cache) => !findOverlappingReusedOutput(cache, reusedOutputs),
  );
  const managedNextCaches = eligibleCaches
    .map((cache) => normalizeRelative(cache.candidatePath))
    .filter(isNextBuildCachePath);

  const unmanagedNextCaches: string[] = [];
  for (const output of builtOutputs) {
    let cacheDir: string | null = null;
    if (isNextOutputPath(output)) cacheDir = `${output}/cache`;
    else if (isNextStandaloneOutputPath(output))
      cacheDir = `${path.posix.dirname(output)}/cache`;
    if (cacheDir === null) continue;
    const managed = eligibleCaches.some((cache) => {
      const candidate = normalizeRelative(cache.candidatePath);
      return (
        containsRelative(candidate, cacheDir) || containsRelative(cacheDir, candidate)
      );
    });
    if (!managed && !unmanagedNextCaches.includes(cacheDir)) {
      unmanagedNextCaches.push(cacheDir);
    }
  }

  if (managedNextCaches.length === 0 && unmanagedNextCaches.length === 0) return null;

  const transferCandidates: string[] = [
    ...builtOutputs,
    ...eligibleCaches.map((cache) => normalizeRelative(cache.candidatePath)),
    ...managedNextCaches.map((cacheDir) => path.posix.dirname(cacheDir)),
  ];

  return {
    workspaceRoot: buildWorkspaceRoot(layout.runtimeRoot),
    lockFile: buildWorkspaceLockFile(layout.runtimeRoot),
    builtOutputs: [...new Set(builtOutputs)].sort(),
    unmanagedNextCaches: unmanagedNextCaches.sort(),
    transferPaths: pruneNestedPaths(transferCandidates),
    excludedTransferPaths: unmanagedNextCaches.sort(),
  };
}

function cannotLink(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return code === 'EXDEV' || code === 'EMLINK' || code === 'EPERM' || code === 'ENOTSUP';
}

/**
 * Replicate a file or directory tree using hard links where possible, falling back to copies on
 * cross-device errors and preserving symlink targets verbatim. Regular files copied with `copyOnly`
 * get their own inode (used for worktree `.git` pointers). With `move` each file is renamed into the
 * target instead, so the target owns its inode alone (falling back to a copy across devices).
 */
async function linkOrCopyTree(input: {
  source: string;
  target: string;
  excludeRelative?: ReadonlySet<string>;
  copyNamesAtRoot?: ReadonlySet<string>;
  move?: boolean;
}): Promise<void> {
  const excluded = input.excludeRelative ?? new Set<string>();
  const copyAtRoot = input.copyNamesAtRoot ?? new Set<string>();
  let forceCopy = false;

  const placeFile = async (
    from: string,
    to: string,
    mustCopy: boolean,
  ): Promise<void> => {
    if (!mustCopy && !forceCopy) {
      try {
        await (input.move ? rename(from, to) : link(from, to));
        return;
      } catch (error) {
        if (!cannotLink(error)) throw error;
        forceCopy = true;
      }
    }
    await copyFile(from, to);
  };

  const walk = async (
    fromDir: string,
    toDir: string,
    relativePrefix: string,
  ): Promise<void> => {
    await mkdir(toDir, { recursive: true });
    const entries = await readdir(fromDir, { withFileTypes: true });
    const subdirs: Array<{ from: string; to: string; rel: string }> = [];
    const files: Array<() => Promise<void>> = [];

    for (const entry of entries) {
      const rel = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (excluded.has(rel)) continue;
      const from = path.join(fromDir, entry.name);
      const to = path.join(toDir, entry.name);
      const isRoot = relativePrefix === '';

      let kind: 'dir' | 'symlink' | 'file' | 'other' = 'other';
      if (entry.isDirectory()) kind = 'dir';
      else if (entry.isSymbolicLink()) kind = 'symlink';
      else if (entry.isFile()) kind = 'file';
      else {
        const info = await lstat(from);
        if (info.isDirectory()) kind = 'dir';
        else if (info.isSymbolicLink()) kind = 'symlink';
        else if (info.isFile()) kind = 'file';
      }

      if (kind === 'dir') {
        if (isRoot && entry.name === '.git') continue;
        subdirs.push({ from, to, rel });
      } else if (kind === 'symlink') {
        files.push(async () => {
          await symlink(await readlink(from), to);
        });
      } else if (kind === 'file') {
        const mustCopy = isRoot && copyAtRoot.has(entry.name);
        files.push(() => placeFile(from, to, mustCopy));
      }
    }

    await mapConcurrently(files, {
      limit: FILES_PLACED_AT_ONCE,
      run: (place) => place(),
    });
    await mapConcurrently(subdirs, {
      limit: DIRECTORIES_WALKED_AT_ONCE,
      run: (sub) => walk(sub.from, sub.to, sub.rel),
    });
  };

  const rootStat = await lstat(input.source);
  if (rootStat.isSymbolicLink()) {
    await mkdir(path.dirname(input.target), { recursive: true });
    await symlink(await readlink(input.source), input.target);
    return;
  }
  if (rootStat.isFile()) {
    await mkdir(path.dirname(input.target), { recursive: true });
    await placeFile(input.source, input.target, false);
    return;
  }
  if (rootStat.isDirectory()) {
    await walk(input.source, input.target, '');
  }
}

function preservedSlot(preservedRoot: string, index: number): string {
  return path.join(preservedRoot, `cache-${index}`);
}

/**
 * Replace `plan.workspaceRoot` while keeping any unmanaged `.next/cache` directories across the
 * reset via atomic `rename`. Without `populate` (the post-build cleanup), every hard-linked
 * candidate file is released so `releases/<sha>` owns its inodes alone (`nlink === 1`), and an
 * empty workspace without unmanaged caches is removed completely.
 */
async function replaceWorkspacePreservingUnmanagedCaches(
  runtimeRoot: string,
  plan: StableBuildPlan,
  populate?: () => Promise<void>,
): Promise<void> {
  const preservedRoot = path.join(runtimeRoot, PRESERVED_CACHE_DIR_NAME);
  const moved: Array<{ cacheDir: string; slot: string }> = [];

  for (const [index, cacheDir] of plan.unmanagedNextCaches.entries()) {
    const existing = path.join(plan.workspaceRoot, cacheDir);
    const slot = preservedSlot(preservedRoot, index);
    if ((await lstatOrNull(existing))?.isDirectory()) {
      await rm(slot, { recursive: true, force: true });
      await mkdirExactMode(preservedRoot, { mode: 0o750, recursive: true });
      await rename(existing, slot);
      moved.push({ cacheDir, slot });
    } else if ((await lstatOrNull(slot))?.isDirectory()) {
      /* A prior run died between preserving its cache and moving it back; recover it. */
      moved.push({ cacheDir, slot });
    }
  }

  await rm(plan.workspaceRoot, { recursive: true, force: true });
  if (populate || moved.length > 0) {
    await mkdirExactMode(plan.workspaceRoot, { mode: 0o750, recursive: true });
  }
  if (populate) {
    await populate();
  }

  for (const { cacheDir, slot } of moved) {
    const destination = path.join(plan.workspaceRoot, cacheDir);
    await rm(destination, { recursive: true, force: true });
    await mkdir(path.dirname(destination), { recursive: true });
    await rename(slot, destination);
  }
  await rm(preservedRoot, { recursive: true, force: true });
}

/**
 * Replace the workspace contents with the exact candidate tree (`layout.releaseRoot`) while
 * keeping any unmanaged `.next/cache` directories across releases via atomic `rename`.
 */
async function syncCandidateIntoWorkspace(
  releaseRoot: string,
  runtimeRoot: string,
  plan: StableBuildPlan,
): Promise<void> {
  await replaceWorkspacePreservingUnmanagedCaches(runtimeRoot, plan, () =>
    linkOrCopyTree({
      source: releaseRoot,
      target: plan.workspaceRoot,
      copyNamesAtRoot: new Set(['.git']),
    }),
  );
}

/**
 * Materialize built outputs (and managed build caches) from the stable workspace back into the
 * candidate's `releases/<sha>` directory, omitting unmanaged `.next/cache` directories so they stay
 * owned by the stable workspace.
 *
 * The outputs are moved, not linked: the next release rebuilds the workspace from its own candidate,
 * so nothing reads them there again, and a file the node reads as a managed file (a Wire service
 * descriptor, read through a reader that refuses a file with more than one link) must be the release's
 * alone. Linked, every build-workspace release of a project with a Wire service stopped at its build
 * with `wire-service-descriptor-refused: … managed file has multiple links`.
 */
export async function transferWorkspaceOutputs(input: {
  workspaceRoot: string;
  releaseRoot: string;
  plan: StableBuildPlan;
}): Promise<void> {
  for (const relativePath of input.plan.transferPaths) {
    const source = path.join(input.workspaceRoot, relativePath);
    if ((await lstatOrNull(source)) === null) continue;
    const target = path.join(input.releaseRoot, relativePath);
    const excludeRelative = new Set<string>();
    for (const excluded of input.plan.excludedTransferPaths) {
      if (excluded === relativePath) continue;
      if (excluded.startsWith(`${relativePath}/`)) {
        excludeRelative.add(excluded.slice(relativePath.length + 1));
      }
    }
    await rm(target, { recursive: true, force: true });
    await linkOrCopyTree({ source, target, excludeRelative, move: true });
  }
}

/**
 * Hold the project's workspace lock, sync the exact candidate into `<runtimeRoot>/build-workspace`,
 * execute the build phase there, and release every hard-linked candidate file (including the
 * temporary `.git` pointer) on exit while keeping unmanaged `.next/cache` directories intact.
 */
export async function withStableBuildWorkspace<T>(
  input: {
    options: { project: Pick<ReleaseOptions['project'], 'lockWaitSeconds'> };
    layout: Pick<ReleaseLayout, 'runtimeRoot' | 'releaseRoot'>;
    plan: StableBuildPlan;
  },
  action: (workspaceRoot: string) => Promise<T>,
): Promise<T> {
  await ensureRuntimeRoot(input.layout.runtimeRoot);
  return await withKernelFileLock(
    input.plan.lockFile,
    async () => {
      operatorLine(`→ stable build workspace: ${input.plan.workspaceRoot}`);
      await measureStageOperation('build-workspace-sync', () =>
        syncCandidateIntoWorkspace(
          input.layout.releaseRoot,
          input.layout.runtimeRoot,
          input.plan,
        ),
      );
      try {
        return await action(input.plan.workspaceRoot);
      } finally {
        await measureStageOperation('build-workspace-cleanup', () =>
          replaceWorkspacePreservingUnmanagedCaches(input.layout.runtimeRoot, input.plan),
        );
      }
    },
    undefined,
    input.options.project.lockWaitSeconds * 1000,
  );
}

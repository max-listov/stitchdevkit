import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { rename, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { anchoredChild, heldDirectoryIs } from '../../../../src/anchored-path.ts';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import {
  isMissing,
  lstatOrNullSync,
  readTextOrNullSync,
} from '../../../../src/fs-presence.ts';
import { writeProjectFile } from '../../../../src/project-file.ts';
import { directoryOpenFlags } from './anchored-walk.ts';
import { DevStandError } from './errors.ts';
import { DEV_STAND_PARKING_PREFIX } from './recoverable-path-validation.ts';

const PARENT_STAGE_PREFIX = '.devkit-parking-stage-';
const GIT_DIR_STAGE_FOLDER = 'devkit-parking';
const GIT_EXCLUDE_PATTERN = `${DEV_STAND_PARKING_PREFIX}*`;

interface GitTopology {
  /** Outermost enclosing Git worktree root (or `canonicalRoot` when not in Git). */
  treeBoundary: string;
  /** Nearest enclosing Git worktree root containing `canonicalRoot`, if any. */
  nearestGitRoot: string | null;
  /** Resolved canonical `.git` directory for `nearestGitRoot`, if readable. */
  gitDir: string | null;
}

interface StagingCandidate {
  readonly baseDir: string;
  readonly segments: readonly string[];
  readonly pruneCount: number;
  readonly requireOutsideBoundary: boolean;
  readonly requireOwnedSegmentFromIndex: number;
}

interface HeldSegment {
  readonly location: string;
  readonly fd: number;
  readonly name: string | null;
}

/** An open, descriptor-pinned directory where a parked tree can be staged before removal. */
export interface HeldStagingDirectory {
  readonly location: string;
  readonly fd: number;
  readonly verifyChain: () => Promise<void>;
  readonly close: (options?: { pruneIfEmpty?: boolean }) => Promise<void>;
}

/** Result of atomically moving one recoverable target into its staging slot. */
export interface StagedRecoverableTarget {
  readonly stagedPath: string;
  readonly verifyStaging: () => Promise<void>;
  readonly release: (pruneIfEmpty: boolean) => Promise<void>;
}

function errorCode(error: unknown): string | null {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;
}

function isFallthroughFsError(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === 'EXDEV' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EROFS' ||
    code === 'ENOTDIR' ||
    isMissing(error)
  );
}

function isInsideDirectory(candidate: string, boundary: string): boolean {
  return candidate === boundary || candidate.startsWith(`${boundary}${path.sep}`);
}

function rootScopeKey(canonicalRoot: string): string {
  return sha256Hex(canonicalRoot).slice(0, 16);
}

function resolveGitDirFromDotGit(gitRoot: string): string | null {
  const dotGitPath = path.join(gitRoot, '.git');
  const stat = lstatOrNullSync(dotGitPath);
  if (!stat || stat.isSymbolicLink()) return null;
  if (stat.isDirectory()) return dotGitPath;
  if (!stat.isFile()) return null;
  let content: string | null;
  try {
    content = readTextOrNullSync(dotGitPath);
  } catch {
    // tolerates: unreadable `.git` pointer file cannot serve as a staging destination.
    return null;
  }
  if (content === null) return null;
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!match?.[1]) return null;
  const resolved = path.resolve(gitRoot, match[1]);
  const targetStat = lstatOrNullSync(resolved);
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return null;
  }
  try {
    return realpathSync(resolved);
  } catch {
    // tolerates: unresolvable gitdir cannot serve as an anchored staging directory.
    return null;
  }
}

function discoverGitTopology(canonicalRoot: string, rootDev: number): GitTopology {
  let nearestGitRoot: string | null = null;
  let outermostGitRoot: string | null = null;
  let current = canonicalRoot;
  while (true) {
    const dotGitStat = lstatOrNullSync(path.join(current, '.git'));
    if (dotGitStat && !dotGitStat.isSymbolicLink()) {
      if (nearestGitRoot === null) nearestGitRoot = current;
      outermostGitRoot = current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    let parentStat = null;
    try {
      parentStat = lstatOrNullSync(parent);
    } catch {
      // tolerates: untraversable ancestor stops the enclosing Git root scan safely.
      break;
    }
    if (
      !parentStat ||
      parentStat.isSymbolicLink() ||
      !parentStat.isDirectory() ||
      parentStat.dev !== rootDev
    ) {
      break;
    }
    current = parent;
  }
  return {
    treeBoundary: outermostGitRoot ?? canonicalRoot,
    nearestGitRoot,
    gitDir: nearestGitRoot ? resolveGitDirFromDotGit(nearestGitRoot) : null,
  };
}

function buildStagingCandidates(
  canonicalRoot: string,
  topology: GitTopology,
  stateRoot?: string,
): StagingCandidate[] {
  const scopeKey = rootScopeKey(canonicalRoot);
  const candidates: StagingCandidate[] = [];
  if (stateRoot) {
    candidates.push({
      baseDir: stateRoot,
      segments: ['dev-stands', 'parking', scopeKey],
      pruneCount: 1,
      requireOutsideBoundary: true,
      requireOwnedSegmentFromIndex: 1,
    });
  }
  const parentOfBoundary = path.dirname(topology.treeBoundary);
  if (parentOfBoundary !== topology.treeBoundary) {
    candidates.push({
      baseDir: parentOfBoundary,
      segments: [`${PARENT_STAGE_PREFIX}${scopeKey}`],
      pruneCount: 1,
      requireOutsideBoundary: true,
      requireOwnedSegmentFromIndex: 0,
    });
  }
  if (topology.gitDir) {
    candidates.push({
      baseDir: topology.gitDir,
      segments: [GIT_DIR_STAGE_FOLDER, scopeKey],
      pruneCount: 2,
      requireOutsideBoundary: false,
      requireOwnedSegmentFromIndex: 0,
    });
  }
  return candidates;
}

function closeHandles(handles: readonly HeldSegment[]): void {
  for (let index = handles.length - 1; index >= 0; index -= 1) {
    const entry = handles[index];
    if (entry) closeSync(entry.fd);
  }
}

async function openStagingCandidate(
  candidate: StagingCandidate,
  rootDev: number,
  treeBoundary: string,
  mode: 'create' | 'existing-only',
): Promise<HeldStagingDirectory | null> {
  const resolvedBase = path.resolve(candidate.baseDir);
  let rawBaseStat = null;
  try {
    rawBaseStat = lstatOrNullSync(resolvedBase);
  } catch {
    // tolerates: unreadable candidate base directory is skipped for the next tier.
    return null;
  }
  if (!rawBaseStat || rawBaseStat.isSymbolicLink() || !rawBaseStat.isDirectory()) {
    return null;
  }
  let canonicalBase: string;
  try {
    canonicalBase = realpathSync(resolvedBase);
  } catch {
    // tolerates: unresolvable candidate base directory is skipped for the next tier.
    return null;
  }
  const baseStat = lstatOrNullSync(canonicalBase);
  if (
    !baseStat ||
    baseStat.isSymbolicLink() ||
    !baseStat.isDirectory() ||
    baseStat.dev !== rootDev
  ) {
    return null;
  }
  if (
    candidate.requireOutsideBoundary &&
    isInsideDirectory(canonicalBase, treeBoundary)
  ) {
    return null;
  }
  const flags = directoryOpenFlags();
  let baseFd: number;
  try {
    baseFd = openSync(canonicalBase, flags);
  } catch {
    // tolerates: unopenable candidate base directory is skipped for the next tier.
    return null;
  }
  if (!(await heldDirectoryIs({ fd: baseFd }, canonicalBase))) {
    closeSync(baseFd);
    return null;
  }
  const handles: HeldSegment[] = [{ location: canonicalBase, fd: baseFd, name: null }];
  const euid = typeof process.geteuid === 'function' ? process.geteuid() : null;
  try {
    for (let index = 0; index < candidate.segments.length; index += 1) {
      const segment = candidate.segments[index];
      const parent = handles.at(-1);
      if (!segment || !parent) break;
      const nextLocation = path.join(parent.location, segment);
      const anchoredSegment = anchoredChild(parent.location, parent.fd, segment);
      let segStat = lstatOrNullSync(anchoredSegment);
      if (!segStat) {
        if (mode === 'existing-only') {
          closeHandles(handles);
          return null;
        }
        const dirMode = index >= candidate.requireOwnedSegmentFromIndex ? 0o700 : 0o750;
        try {
          mkdirSync(anchoredSegment, { mode: dirMode });
        } catch (error) {
          if (errorCode(error) !== 'EEXIST') {
            if (isFallthroughFsError(error)) {
              closeHandles(handles);
              return null;
            }
            throw error;
          }
        }
        segStat = lstatOrNullSync(anchoredSegment);
      }
      if (
        !segStat ||
        segStat.isSymbolicLink() ||
        !segStat.isDirectory() ||
        segStat.dev !== rootDev ||
        (segStat.mode & 0o002) !== 0
      ) {
        closeHandles(handles);
        return null;
      }
      if (index >= candidate.requireOwnedSegmentFromIndex) {
        if ((segStat.mode & 0o022) !== 0) {
          closeHandles(handles);
          return null;
        }
        if (euid !== null && segStat.uid !== euid) {
          closeHandles(handles);
          return null;
        }
      }
      let segFd: number;
      try {
        segFd = openSync(anchoredSegment, flags);
      } catch {
        // tolerates: unopenable staging segment is skipped for the next tier.
        closeHandles(handles);
        return null;
      }
      if (!(await heldDirectoryIs({ fd: segFd }, nextLocation))) {
        closeSync(segFd);
        closeHandles(handles);
        return null;
      }
      handles.push({ location: nextLocation, fd: segFd, name: segment });
    }
  } catch (error) {
    closeHandles(handles);
    if (isFallthroughFsError(error)) return null;
    throw error;
  }

  const leaf = handles.at(-1);
  if (!leaf) {
    closeHandles(handles);
    return null;
  }
  let closed = false;
  const verifyChain = async () => {
    for (const entry of handles) {
      if (!(await heldDirectoryIs({ fd: entry.fd }, entry.location))) {
        throw new DevStandError(
          'recoverable-path-symlink',
          `parking staging directory changed during operation: ${entry.location}`,
        );
      }
    }
  };
  const close = async (options?: { pruneIfEmpty?: boolean }) => {
    if (closed) return;
    closed = true;
    try {
      if (options?.pruneIfEmpty) {
        const pruneStart = Math.max(1, handles.length - candidate.pruneCount);
        for (let index = handles.length - 1; index >= pruneStart; index -= 1) {
          const entry = handles[index];
          const parent = handles[index - 1];
          if (!entry?.name || !parent) break;
          const anchoredEntry = anchoredChild(parent.location, parent.fd, entry.name);
          try {
            await rmdir(anchoredEntry);
          } catch (error) {
            const code = errorCode(error);
            if (
              isMissing(error) ||
              code === 'ENOTEMPTY' ||
              code === 'EEXIST' ||
              code === 'EBUSY' ||
              code === 'EACCES' ||
              code === 'EPERM' ||
              code === 'EROFS'
            ) {
              break;
            }
            throw error;
          }
        }
      }
    } finally {
      closeHandles(handles);
    }
  };
  return { location: leaf.location, fd: leaf.fd, verifyChain, close };
}

function resolveGitCommonDir(gitDir: string): string {
  const commonFile = path.join(gitDir, 'commondir');
  let raw: string | null;
  try {
    raw = readTextOrNullSync(commonFile);
  } catch {
    // tolerates: unreadable commondir falls back to gitDir itself.
    return gitDir;
  }
  const trimmed = raw?.trim();
  if (!trimmed) return gitDir;
  return path.resolve(gitDir, trimmed);
}

async function ensureGitLocalExclude(gitDir: string): Promise<boolean> {
  const commonDir = resolveGitCommonDir(gitDir);
  const infoDir = path.join(commonDir, 'info');
  const excludeFile = path.join(infoDir, 'exclude');
  try {
    const existing = readTextOrNullSync(excludeFile) ?? '';
    const hasRule = existing
      .split(/\r?\n/u)
      .some((line) => line.trim() === GIT_EXCLUDE_PATTERN);
    if (hasRule) return true;
    mkdirSync(infoDir, { recursive: true });
    const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    const nextContent = `${existing}${prefix}${GIT_EXCLUDE_PATTERN}\n`;
    await writeProjectFile(excludeFile, nextContent, { durability: 'file' });
    return true;
  } catch {
    // tolerates: read-only git metadata cannot record local exclude; caller fails closed.
    return false;
  }
}

/**
 * Atomically moves `anchoredLeaf` into a staging directory outside the Git working tree
 * (state root -> parent outside the Git boundary -> `.git/devkit-parking`) so `git status`
 * stays clean throughout removal and across crashes.
 */
export async function stageRecoverableTarget(input: {
  canonicalRoot: string;
  rootDev: number;
  parentLocation: string;
  parentFd: number;
  anchoredLeaf: string;
  verifyTargetChain: () => Promise<void>;
  stateRoot?: string;
}): Promise<StagedRecoverableTarget> {
  const topology = discoverGitTopology(input.canonicalRoot, input.rootDev);
  const candidates = buildStagingCandidates(
    input.canonicalRoot,
    topology,
    input.stateRoot,
  );

  for (const candidate of candidates) {
    const staging = await openStagingCandidate(
      candidate,
      input.rootDev,
      topology.treeBoundary,
      'create',
    );
    if (!staging) continue;
    const stagedName = `${DEV_STAND_PARKING_PREFIX}${randomUUID()}`;
    const anchoredStaged = anchoredChild(staging.location, staging.fd, stagedName);
    try {
      await input.verifyTargetChain();
      await staging.verifyChain();
      await rename(input.anchoredLeaf, anchoredStaged);
      return {
        stagedPath: anchoredStaged,
        verifyStaging: staging.verifyChain,
        release: (pruneIfEmpty) => staging.close({ pruneIfEmpty }),
      };
    } catch (error) {
      await staging.close({ pruneIfEmpty: true });
      if (isFallthroughFsError(error)) continue;
      throw error;
    }
  }

  if (topology.nearestGitRoot !== null) {
    const excluded = topology.gitDir
      ? await ensureGitLocalExclude(topology.gitDir)
      : false;
    if (!excluded) {
      throw new DevStandError(
        'recoverable-path-cross-filesystem',
        `unable to stage recoverable path outside Git working tree without untracked entries: ${input.canonicalRoot}`,
      );
    }
  }

  const stagedName = `${DEV_STAND_PARKING_PREFIX}${randomUUID()}`;
  const anchoredStaged = anchoredChild(input.parentLocation, input.parentFd, stagedName);
  await input.verifyTargetChain();
  await rename(input.anchoredLeaf, anchoredStaged);
  return {
    stagedPath: anchoredStaged,
    verifyStaging: input.verifyTargetChain,
    release: async () => undefined,
  };
}

/**
 * Opens every existing external or `.git`-scoped staging directory belonging to `canonicalRoot`
 * so `removeParkingLeftovers` can reclaim trees left behind by an interrupted park.
 */
export async function withExistingExternalStagingDirs(
  input: { canonicalRoot: string; rootDev: number; stateRoot?: string },
  visit: (staging: HeldStagingDirectory) => Promise<void>,
): Promise<void> {
  const topology = discoverGitTopology(input.canonicalRoot, input.rootDev);
  const candidates = buildStagingCandidates(
    input.canonicalRoot,
    topology,
    input.stateRoot,
  );
  for (const candidate of candidates) {
    const staging = await openStagingCandidate(
      candidate,
      input.rootDev,
      topology.treeBoundary,
      'existing-only',
    );
    if (!staging) continue;
    try {
      await visit(staging);
    } finally {
      await staging.close({ pruneIfEmpty: true });
    }
  }
}

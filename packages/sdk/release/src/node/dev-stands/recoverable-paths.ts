import type { Stats } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { anchoredChild } from '../../../../src/anchored-path.ts';
import { measureDirectoryBytes } from '../../../../src/directory-bytes.ts';
import { lstatOrNull, lstatOrNullSync } from '../../../../src/fs-presence.ts';
import {
  assertTreeWithinOneMount,
  type TreeProbes,
  walkAnchoredParent,
} from './anchored-walk.ts';
import { DevStandError } from './errors.ts';
import {
  stageRecoverableTarget,
  withExistingExternalStagingDirs,
} from './parking-staging.ts';
import {
  DEV_STAND_PARKING_PREFIX,
  validateRecoverablePath,
} from './recoverable-path-validation.ts';

/** Options for safely staging and deleting recoverable stand paths. */
export interface ParkingRemovalOptions extends TreeProbes {
  /**
   * Optional node state root (`<stateRoot>/dev-stands/parking/<scope>`). When on the same
   * filesystem as `projectRoot` and outside any enclosing Git working tree, targets are
   * renamed here before recursive deletion.
   */
  stateRoot?: string;
}

interface AnchoredTarget {
  canonicalRoot: string;
  relativePath: string;
  parentLocation: string;
  parentFd: number;
  leaf: string;
  rootStat: Stats;
  targetStat: Stats | null;
  verifyChain: () => Promise<void>;
}

/** A recoverable target is never a symbolic link and never on another filesystem than its root. */
function assertRecoverableTargetStat(
  targetStat: Stats,
  rootStat: Stats,
  label: string,
): void {
  if (targetStat.isSymbolicLink()) {
    throw new DevStandError(
      'recoverable-path-symlink',
      `recoverable target is a symlink: ${label}`,
    );
  }
  if (targetStat.dev !== rootStat.dev) {
    throw new DevStandError(
      'recoverable-path-cross-filesystem',
      `recoverable target crosses filesystem boundary: ${label}`,
    );
  }
}

async function withAnchoredRecoverableTarget<T>(
  projectRoot: string,
  relativePath: string,
  action: (target: AnchoredTarget) => Promise<T>,
): Promise<T> {
  const validated = validateRecoverablePath(relativePath);
  const parts = validated.split('/');
  const leaf = parts.pop() ?? '';
  return walkAnchoredParent({
    projectRoot,
    parentSegments: parts,
    label: validated,
    onMissingParent: 'pass-missing',
    action: async (parent) => {
      if (parent.missingParent) {
        return await action({
          canonicalRoot: parent.canonicalRoot,
          relativePath: validated,
          parentLocation: parent.parentLocation,
          parentFd: parent.parentFd,
          leaf,
          rootStat: parent.rootStat,
          targetStat: null,
          verifyChain: parent.verifyChain,
        });
      }
      const targetLinkPath = anchoredChild(parent.parentLocation, parent.parentFd, leaf);
      const targetStat = lstatOrNullSync(targetLinkPath);
      if (targetStat) assertRecoverableTargetStat(targetStat, parent.rootStat, validated);
      await parent.verifyChain();
      return await action({
        canonicalRoot: parent.canonicalRoot,
        relativePath: validated,
        parentLocation: parent.parentLocation,
        parentFd: parent.parentFd,
        leaf,
        rootStat: parent.rootStat,
        targetStat,
        verifyChain: parent.verifyChain,
      });
    },
  });
}

/** Pre-validates all declared recoverable paths on disk (denylist, allowlist, symlinks, same-dev, nested mounts). */
export async function assertRecoverablePathsSafeOnDisk(
  projectRoot: string,
  recoverablePaths: readonly string[],
  options: TreeProbes = {},
): Promise<string[]> {
  const unique = [...new Set(recoverablePaths.map(validateRecoverablePath))];
  for (const relativePath of unique) {
    await withAnchoredRecoverableTarget(projectRoot, relativePath, async (target) => {
      if (!target.targetStat?.isDirectory()) return;
      const anchoredLeaf = anchoredChild(
        target.parentLocation,
        target.parentFd,
        target.leaf,
      );
      await assertTreeWithinOneMount(
        anchoredLeaf,
        target.rootStat.dev,
        relativePath,
        options,
      );
    });
  }
  return unique;
}

/**
 * Fast non-recursive anchored presence check for declared recoverable paths (validates denylist,
 * allowlist, symlinks and mount boundary). `identity` names each present path by inode and
 * modification time: an install that adds or removes entries, or a tree replaced whole, changes it.
 */
export async function inspectStandRecoverablePresence(
  projectRoot: string,
  recoverablePaths: readonly string[],
): Promise<{ existingCount: number; paths: string[]; identity: string }> {
  const unique = [...new Set(recoverablePaths.map(validateRecoverablePath))].sort();
  const byParent = new Map<string, string[]>();
  for (const relativePath of unique) {
    const parent = path.posix.dirname(relativePath);
    byParent.set(parent, [...(byParent.get(parent) ?? []), relativePath]);
  }
  const present = new Map<string, Stats>();
  // One held walk per parent directory: a stand's paths mostly share its root, and opening and
  // resolving the root again for each of them was most of what a snapshot's stands section cost.
  for (const [parent, relativePaths] of byParent) {
    await walkAnchoredParent({
      projectRoot,
      parentSegments: parent === '.' ? [] : parent.split('/'),
      label: relativePaths.join(', '),
      onMissingParent: 'pass-missing',
      action: async (held) => {
        if (held.missingParent) return;
        for (const relativePath of relativePaths) {
          const targetStat = lstatOrNullSync(
            anchoredChild(
              held.parentLocation,
              held.parentFd,
              path.posix.basename(relativePath),
            ),
          );
          if (!targetStat) continue;
          assertRecoverableTargetStat(targetStat, held.rootStat, relativePath);
          present.set(relativePath, targetStat);
        }
        await held.verifyChain();
      },
    });
  }
  const identity: string[] = [];
  for (const relativePath of unique) {
    const targetStat = present.get(relativePath);
    if (targetStat)
      identity.push(`${relativePath}:${targetStat.ino}:${targetStat.mtimeMs}`);
  }
  return { existingCount: present.size, paths: unique, identity: identity.join('\0') };
}

/** Measures total reclaimable bytes across a stand's declared recoverable paths. */
export async function measureStandReclaimableBytes(
  projectRoot: string,
  recoverablePaths: readonly string[],
  options: {
    mode?: 'stable' | 'live';
    yieldDelayMs?: number;
    entriesPerTurn?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ existingCount: number; reclaimableBytes: number }> {
  const unique = [...new Set(recoverablePaths.map(validateRecoverablePath))];
  const mode = options.mode ?? 'stable';
  let existingCount = 0;
  let reclaimableBytes = 0;
  for (const relativePath of unique) {
    await withAnchoredRecoverableTarget(projectRoot, relativePath, async (target) => {
      if (!target.targetStat) return;
      existingCount += 1;
      const anchoredLeaf = anchoredChild(
        target.parentLocation,
        target.parentFd,
        target.leaf,
      );
      if (target.targetStat.isDirectory()) {
        reclaimableBytes += await measureDirectoryBytes(anchoredLeaf, {
          mode,
          ...(options.yieldDelayMs === undefined
            ? {}
            : { yieldDelayMs: options.yieldDelayMs }),
          ...(options.entriesPerTurn === undefined
            ? {}
            : { entriesPerTurn: options.entriesPerTurn }),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } else if (target.targetStat.isFile()) {
        reclaimableBytes += target.targetStat.size;
      }
    });
  }
  return { existingCount, reclaimableBytes };
}

async function removeLeftoversInHeldDirectory(input: {
  location: string;
  fd: number;
  rootDev: number;
  verifyChain: () => Promise<void>;
  probes: TreeProbes;
}): Promise<number> {
  let cleanedBytes = 0;
  const names = await readdir(input.location);
  for (const name of names) {
    if (!name.startsWith(DEV_STAND_PARKING_PREFIX)) continue;
    const anchoredEntry = anchoredChild(input.location, input.fd, name);
    const entryStat = await lstatOrNull(anchoredEntry);
    if (!entryStat) continue;
    if (entryStat.isSymbolicLink()) {
      throw new DevStandError(
        'recoverable-path-symlink',
        `leftover parking entry is a symlink: ${name}`,
      );
    }
    if (entryStat.dev !== input.rootDev) {
      throw new DevStandError(
        'recoverable-path-cross-filesystem',
        `leftover parking entry crosses filesystem boundary: ${name}`,
      );
    }
    if (entryStat.isDirectory()) {
      await assertTreeWithinOneMount(anchoredEntry, input.rootDev, name, input.probes);
      cleanedBytes += await measureDirectoryBytes(anchoredEntry, {
        mode: 'stable',
      });
    } else if (entryStat.isFile()) {
      cleanedBytes += entryStat.size;
    }
    await input.verifyChain();
    await rm(anchoredEntry, { recursive: true, force: true });
  }
  return cleanedBytes;
}

/**
 * Removes what an interrupted park left behind: the trees it had renamed for removal and was
 * killed before removing, both in external staging directories and in legacy in-tree locations.
 * Returns the bytes they held.
 *
 * A park removes them on its way. A stand that is already cold is never parked again, so its sweep
 * removes them here.
 */
export async function removeParkingLeftovers(
  projectRoot: string,
  recoverablePaths: readonly string[],
  options: ParkingRemovalOptions = {},
): Promise<number> {
  const validatedPaths = [...new Set(recoverablePaths.map(validateRecoverablePath))];
  const parentDirs = new Set<string>(['']);
  for (const rel of validatedPaths) {
    const dir = path.posix.dirname(rel);
    if (dir !== '.' && dir !== '') parentDirs.add(dir);
  }
  let cleanedBytes = 0;
  let rootIdentity: { canonicalRoot: string; rootDev: number } | null = null;
  for (const parentRel of parentDirs) {
    const parentSegments = parentRel ? parentRel.split('/') : [];
    await walkAnchoredParent({
      projectRoot,
      parentSegments,
      label: parentRel || '.',
      onMissingParent: 'pass-missing',
      action: async (parent) => {
        if (rootIdentity === null) {
          rootIdentity = {
            canonicalRoot: parent.canonicalRoot,
            rootDev: parent.rootStat.dev,
          };
        }
        if (parent.missingParent) return;
        cleanedBytes += await removeLeftoversInHeldDirectory({
          location: parent.parentLocation,
          fd: parent.parentFd,
          rootDev: parent.rootStat.dev,
          verifyChain: parent.verifyChain,
          probes: options,
        });
      },
    });
  }
  if (rootIdentity !== null) {
    const { canonicalRoot, rootDev } = rootIdentity;
    await withExistingExternalStagingDirs(
      {
        canonicalRoot,
        rootDev,
        ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
      },
      async (staging) => {
        cleanedBytes += await removeLeftoversInHeldDirectory({
          location: staging.location,
          fd: staging.fd,
          rootDev,
          verifyChain: staging.verifyChain,
          probes: options,
        });
      },
    );
  }
  return cleanedBytes;
}

/**
 * Safely validates all declared recoverable paths (including nested mount check), removes each
 * existing one by atomic rename into a staging directory outside the Git working tree followed
 * by mount-verified recursive removal, and cleans up any leftover `.devkit-parking-*` entries.
 */
export async function removeRecoverablePaths(
  projectRoot: string,
  recoverablePaths: readonly string[],
  options: ParkingRemovalOptions = {},
): Promise<{ removedPaths: string[]; removedDirectoryBytes: number }> {
  const unique = await assertRecoverablePathsSafeOnDisk(
    projectRoot,
    recoverablePaths,
    options,
  );
  const removedPaths: string[] = [];
  let removedDirectoryBytes = 0;
  for (const relativePath of unique) {
    await withAnchoredRecoverableTarget(projectRoot, relativePath, async (target) => {
      if (!target.targetStat) return;
      const anchoredLeaf = anchoredChild(
        target.parentLocation,
        target.parentFd,
        target.leaf,
      );
      if (target.targetStat.isDirectory()) {
        removedDirectoryBytes += await measureDirectoryBytes(anchoredLeaf, {
          mode: 'stable',
        });
      } else if (target.targetStat.isFile()) {
        removedDirectoryBytes += target.targetStat.size;
      }
      await target.verifyChain();
      const beforeRename = await lstat(anchoredLeaf);
      if (
        beforeRename.isSymbolicLink() ||
        beforeRename.dev !== target.rootStat.dev ||
        beforeRename.ino !== target.targetStat.ino
      ) {
        throw new DevStandError(
          'recoverable-path-symlink',
          `target identity changed before rename: ${relativePath}`,
        );
      }
      const staged = await stageRecoverableTarget({
        canonicalRoot: target.canonicalRoot,
        rootDev: target.rootStat.dev,
        parentLocation: target.parentLocation,
        parentFd: target.parentFd,
        anchoredLeaf,
        verifyTargetChain: target.verifyChain,
        ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
      });
      let removed = false;
      try {
        if (beforeRename.isDirectory()) {
          await assertTreeWithinOneMount(
            staged.stagedPath,
            target.rootStat.dev,
            relativePath,
            options,
          );
        }
        await staged.verifyStaging();
        await rm(staged.stagedPath, { recursive: true, force: true });
        removed = true;
      } finally {
        await staged.release(removed);
      }
      removedPaths.push(relativePath);
    });
  }
  removedDirectoryBytes += await removeParkingLeftovers(projectRoot, unique, options);
  return { removedPaths, removedDirectoryBytes };
}

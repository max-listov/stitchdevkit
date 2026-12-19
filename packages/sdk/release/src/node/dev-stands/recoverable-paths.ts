import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readdir, rename, rm } from 'node:fs/promises';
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
  DEV_STAND_PARKING_PREFIX,
  validateRecoverablePath,
} from './recoverable-path-validation.ts';

interface AnchoredTarget {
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

/**
 * Removes what an interrupted park left behind: the trees it had renamed for removal and was
 * killed before removing. Returns the bytes they held.
 *
 * A park removes them on its way. A stand that is already cold is never parked again, so its sweep
 * removes them here.
 */
export async function removeParkingLeftovers(
  projectRoot: string,
  recoverablePaths: readonly string[],
  probes: TreeProbes = {},
): Promise<number> {
  const validatedPaths = [...new Set(recoverablePaths.map(validateRecoverablePath))];
  const parentDirs = new Set<string>(['']);
  for (const rel of validatedPaths) {
    const dir = path.posix.dirname(rel);
    if (dir !== '.' && dir !== '') parentDirs.add(dir);
  }
  let cleanedBytes = 0;
  for (const parentRel of parentDirs) {
    const parentSegments = parentRel ? parentRel.split('/') : [];
    await walkAnchoredParent({
      projectRoot,
      parentSegments,
      label: parentRel || '.',
      onMissingParent: 'pass-missing',
      action: async (parent) => {
        if (parent.missingParent) return;
        const names = await readdir(parent.parentLocation);
        for (const name of names) {
          if (!name.startsWith(DEV_STAND_PARKING_PREFIX)) continue;
          const anchoredEntry = anchoredChild(
            parent.parentLocation,
            parent.parentFd,
            name,
          );
          const entryStat = await lstatOrNull(anchoredEntry);
          if (!entryStat) continue;
          if (entryStat.isSymbolicLink()) {
            throw new DevStandError(
              'recoverable-path-symlink',
              `leftover parking entry is a symlink: ${name}`,
            );
          }
          if (entryStat.dev !== parent.rootStat.dev) {
            throw new DevStandError(
              'recoverable-path-cross-filesystem',
              `leftover parking entry crosses filesystem boundary: ${name}`,
            );
          }
          if (entryStat.isDirectory()) {
            await assertTreeWithinOneMount(
              anchoredEntry,
              parent.rootStat.dev,
              name,
              probes,
            );
            cleanedBytes += await measureDirectoryBytes(anchoredEntry, {
              mode: 'stable',
            });
          } else if (entryStat.isFile()) {
            cleanedBytes += entryStat.size;
          }
          await parent.verifyChain();
          await rm(anchoredEntry, { recursive: true, force: true });
        }
      },
    });
  }
  return cleanedBytes;
}

/**
 * Safely validates all declared recoverable paths (including nested mount check), removes each
 * existing one by atomic rename into `.devkit-parking-<uuid>` followed by mount-verified recursive
 * removal, and cleans up any leftover `.devkit-parking-*` directories inside `projectRoot`.
 */
export async function removeRecoverablePaths(
  projectRoot: string,
  recoverablePaths: readonly string[],
  options: TreeProbes = {},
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
      const stagedName = `${DEV_STAND_PARKING_PREFIX}${randomUUID()}`;
      const anchoredStaged = anchoredChild(
        target.parentLocation,
        target.parentFd,
        stagedName,
      );
      await rename(anchoredLeaf, anchoredStaged);
      if (beforeRename.isDirectory()) {
        await assertTreeWithinOneMount(
          anchoredStaged,
          target.rootStat.dev,
          relativePath,
          options,
        );
      }
      await rm(anchoredStaged, { recursive: true, force: true });
      removedPaths.push(relativePath);
    });
  }
  removedDirectoryBytes += await removeParkingLeftovers(projectRoot, unique, options);
  return { removedPaths, removedDirectoryBytes };
}

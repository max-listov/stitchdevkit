import { closeSync, constants, openSync, realpathSync, type Stats } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { anchoredChild, heldDirectoryIs } from '../../../../src/anchored-path.ts';
import { lstatOrNull, lstatOrNullSync } from '../../../../src/fs-presence.ts';
import { canonicalRepositoryPath } from '../../system/canonical-repository-path.ts';
import { DevStandError, type DevStandErrorCode } from './errors.ts';
import { type MountPointReader, readMountPoints } from './mount-points.ts';

const LINUX_O_PATH = 0o10000000;

/**
 * A directory descriptor held open by the walk, opened and closed on the calling thread: a
 * snapshot walks every stand's root on every read, and each asynchronous open and close was a
 * round trip through Bun's worker pool (`lstatOrNullSync`).
 */
type HeldDirectory = { readonly fd: number };

type EntryStatReader = (targetPath: string) => Promise<Stats | null>;

/** How a tree is read before anything in it is removed; the defaults are the filesystem and the kernel. */
export interface TreeProbes {
  readEntryStat?: EntryStatReader;
  readMountPoints?: MountPointReader;
}

/** Open flags holding a real directory descriptor without following symbolic links. */
export function directoryOpenFlags(): number {
  return (
    constants.O_DIRECTORY |
    constants.O_NOFOLLOW |
    (process.platform === 'linux' ? LINUX_O_PATH : constants.O_RDONLY)
  );
}

async function openAnchoredRoot(projectRoot: string): Promise<{
  canonicalRoot: string;
  rootStat: Stats;
  rootHandle: HeldDirectory;
}> {
  const resolved = path.resolve(projectRoot);
  // Metadata on the calling thread: a snapshot walks every stand's root on every read (`lstatOrNullSync`).
  const rootStat = lstatOrNullSync(resolved);
  if (!rootStat) {
    throw new DevStandError(
      'recoverable-path-forbidden',
      `project root does not exist: ${resolved}`,
    );
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new DevStandError(
      'recoverable-path-symlink',
      `project root must be a real directory, not a symlink: ${resolved}`,
    );
  }
  const canonicalRoot = realpathSync(resolved);
  let rootHandle: HeldDirectory;
  try {
    rootHandle = { fd: openSync(resolved, directoryOpenFlags()) };
  } catch (cause) {
    throw new DevStandError(
      'recoverable-path-symlink',
      `unable to open project root safely: ${resolved}`,
      { cause },
    );
  }
  if (!(await heldDirectoryIs(rootHandle, canonicalRoot))) {
    closeSync(rootHandle.fd);
    throw new DevStandError(
      'recoverable-path-symlink',
      `project root changed or is reached via symlink: ${resolved}`,
    );
  }
  return { canonicalRoot, rootStat, rootHandle };
}

interface AnchoredParent {
  canonicalRoot: string;
  parentLocation: string;
  parentFd: number;
  rootStat: Stats;
  missingParent: boolean;
  verifyChain: () => Promise<void>;
}

/**
 * Walks every directory segment from `projectRoot` holding open directory descriptors
 * with `O_DIRECTORY | O_NOFOLLOW` and enforcing non-symlink, same-device identity.
 */
export async function walkAnchoredParent<T>(input: {
  projectRoot: string;
  parentSegments: readonly string[];
  label: string;
  onMissingParent: 'pass-missing' | DevStandErrorCode;
  invalidSegmentError?: DevStandErrorCode;
  action: (parent: AnchoredParent) => Promise<T>;
}): Promise<T> {
  const { canonicalRoot, rootStat, rootHandle } = await openAnchoredRoot(
    input.projectRoot,
  );
  const handles: Array<{ location: string; handle: HeldDirectory }> = [
    { location: canonicalRoot, handle: rootHandle },
  ];
  const invalidCode = input.invalidSegmentError ?? 'recoverable-path-symlink';
  const verifyChain = async () => {
    for (const entry of handles) {
      if (!(await heldDirectoryIs(entry.handle, entry.location))) {
        throw new DevStandError(
          invalidCode,
          `held directory changed during operation: ${input.label}`,
        );
      }
    }
  };
  try {
    let parent = handles[0];
    if (!parent) throw new DevStandError('recoverable-path-forbidden', input.label);
    for (const segment of input.parentSegments) {
      const nextLocation = path.join(parent.location, segment);
      const segmentStat = lstatOrNullSync(
        anchoredChild(parent.location, parent.handle.fd, segment),
      );
      if (!segmentStat) {
        if (input.onMissingParent === 'pass-missing') {
          return await input.action({
            canonicalRoot,
            parentLocation: parent.location,
            parentFd: parent.handle.fd,
            rootStat,
            missingParent: true,
            verifyChain,
          });
        }
        throw new DevStandError(
          input.onMissingParent,
          `parent directory is missing: ${segment} in ${input.label}`,
        );
      }
      if (segmentStat.isSymbolicLink() || !segmentStat.isDirectory()) {
        throw new DevStandError(
          invalidCode,
          `intermediate segment is a symlink or non-directory: ${segment} in ${input.label}`,
        );
      }
      if (segmentStat.dev !== rootStat.dev) {
        throw new DevStandError(
          input.invalidSegmentError ?? 'recoverable-path-cross-filesystem',
          `intermediate segment crosses filesystem boundary: ${segment} in ${input.label}`,
        );
      }
      let nextHandle: HeldDirectory;
      try {
        nextHandle = {
          fd: openSync(
            anchoredChild(parent.location, parent.handle.fd, segment),
            directoryOpenFlags(),
          ),
        };
      } catch (cause) {
        throw new DevStandError(
          invalidCode,
          `intermediate segment cannot be opened without following symlinks: ${input.label}`,
          { cause },
        );
      }
      if (!(await heldDirectoryIs(nextHandle, nextLocation))) {
        closeSync(nextHandle.fd);
        throw new DevStandError(
          invalidCode,
          `intermediate directory changed during walk: ${input.label}`,
        );
      }
      parent = { location: nextLocation, handle: nextHandle };
      handles.push(parent);
    }
    await verifyChain();
    return await input.action({
      canonicalRoot,
      parentLocation: parent.location,
      parentFd: parent.handle.fd,
      rootStat,
      missingParent: false,
      verifyChain,
    });
  } finally {
    for (const { handle } of handles) closeSync(handle.fd);
  }
}

/**
 * Refuses a recoverable tree that holds something mounted: nothing below a mount point is the
 * stand's to remove.
 *
 * Two readings, because each sees what the other cannot. The mount table names a mount point
 * inside the tree whatever it is a mount of, a bind mount of the same filesystem included. The
 * walk, which follows no symlink, refuses an entry on another device where the platform keeps no
 * mount table to read.
 */
export async function assertTreeWithinOneMount(
  rootTarget: string,
  expectedDev: number,
  label: string,
  probes: TreeProbes = {},
): Promise<void> {
  const readStat = probes.readEntryStat ?? lstatOrNull;
  const top = await readStat(rootTarget);
  if (!top) return;
  const mountPoints = await (probes.readMountPoints ?? readMountPoints)();
  if (mountPoints !== null) {
    const realTarget = await realpath(rootTarget);
    const mounted = mountPoints.find(
      (point) => point === realTarget || point.startsWith(`${realTarget}${path.sep}`),
    );
    if (mounted !== undefined) {
      throw new DevStandError(
        'recoverable-path-cross-filesystem',
        `a filesystem is mounted inside ${label}: ${path.relative(realTarget, mounted) || '.'}`,
      );
    }
  }
  if (top.isSymbolicLink()) {
    throw new DevStandError(
      'recoverable-path-symlink',
      `recoverable tree root is a symlink: ${label}`,
    );
  }
  if (top.dev !== expectedDev) {
    throw new DevStandError(
      'recoverable-path-cross-filesystem',
      `recoverable tree crosses filesystem boundary: ${label}`,
    );
  }
  if (!top.isDirectory()) return;

  const stack: string[] = [rootTarget];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    let names: string[];
    try {
      names = await readdir(current);
    } catch (cause) {
      throw new DevStandError(
        'recoverable-path-cross-filesystem',
        `unable to inspect recoverable subdirectory for mount points: ${label}`,
        { cause },
      );
    }
    for (const name of names) {
      const childPath = path.join(current, name);
      const childStat = await readStat(childPath);
      if (!childStat) continue;
      if (childStat.dev !== expectedDev) {
        throw new DevStandError(
          'recoverable-path-cross-filesystem',
          `nested mount point crosses filesystem boundary inside ${label}: ${name}`,
        );
      }
      if (!childStat.isSymbolicLink() && childStat.isDirectory()) {
        stack.push(childPath);
      }
    }
  }
}

/** Verifies a regular, non-symlink file inside `projectRoot` (used for lockfile verification on wake). */
export async function verifyRegularFileInsideRoot(
  projectRoot: string,
  relativeFile: string,
): Promise<string> {
  let normalized: string;
  try {
    normalized = canonicalRepositoryPath(relativeFile);
  } catch (cause) {
    throw new DevStandError(
      'lockfile-missing',
      `lockfile path escapes project root: ${relativeFile}`,
      { cause },
    );
  }
  const parts = normalized.split('/');
  const leaf = parts.pop() ?? '';
  return walkAnchoredParent({
    projectRoot,
    parentSegments: parts,
    label: normalized,
    onMissingParent: 'lockfile-missing',
    invalidSegmentError: 'lockfile-missing',
    action: async (parent) => {
      const fileStat = await lstatOrNull(
        anchoredChild(parent.parentLocation, parent.parentFd, leaf),
      );
      if (
        !fileStat ||
        fileStat.isSymbolicLink() ||
        !fileStat.isFile() ||
        fileStat.dev !== parent.rootStat.dev
      ) {
        throw new DevStandError(
          'lockfile-missing',
          `required lockfile is missing or not a regular file inside project root: ${normalized}`,
        );
      }
      return path.join(parent.parentLocation, leaf);
    },
  });
}

import { chmod, chown, mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../src/index.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { resolvePosixOwner } from '../system/os-identity.ts';

export function getRuntimeStatePaths(project: ReleaseProject): string[] {
  return [
    ...new Set(project.processes.flatMap((entry) => entry.runtimeStatePaths)),
  ].sort();
}

/**
 * Which entries inside one output tree are the release's rather than the build's.
 *
 * A declared runtime-state path is replaced by a link whose text contains the
 * release SHA, so its bytes differ between two releases by construction. That
 * makes it not part of the output's identity — and the engine already knew it
 * in one place and not in another: `prepare` cut these paths out of a reused
 * tree and out of its own comparison, while the output hash read the link text
 * and compared it anyway. The two representations could not agree, so a
 * selective release that skipped such a process failed at `activate` every
 * time, on an empty diff, with `Skipped process output differs from its runtime
 * binding`. Measured at a consumer: the only way to release at all was
 * `--force-full`, 391 seconds against about fifteen of actual work.
 *
 * One expression of the rule, taken by everything that hashes an output tree.
 * Strictly inside the output: a declaration naming the whole output as runtime
 * state would hash to an empty tree and have its staged copy removed, which is
 * a silent answer to a declaration that deserves a loud one.
 */
export function omittedRuntimeStatePaths(
  output: string,
  runtimeStatePaths: readonly string[],
): Set<string> {
  return new Set(
    runtimeStatePaths
      .filter((entry) => entry.startsWith(`${output}/`))
      .map((entry) => path.relative(output, entry)),
  );
}

interface RuntimeStateOwnership {
  uid: number;
  gid: number;
  traverseParents: boolean;
}

function runtimeStateTraverseRoot(runtimeStateRoot: string): string {
  const resolved = path.resolve(runtimeStateRoot);
  const releasesDir = path.dirname(resolved);
  const runtimeDir = path.dirname(releasesDir);
  if (
    path.basename(releasesDir) === 'releases' &&
    path.basename(runtimeDir) === 'runtime'
  ) {
    return runtimeDir;
  }
  return resolved;
}

function intermediateDirectories(rootDir: string, leafParent: string): string[] {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedLeaf = path.resolve(leafParent);
  const relative = path.relative(resolvedRoot, resolvedLeaf);
  if (relative === '' || relative === '.') return [resolvedRoot];
  if (relative.startsWith('..') || path.isAbsolute(relative)) return [resolvedLeaf];
  const directories = [resolvedRoot];
  let current = resolvedRoot;
  for (const segment of relative.split(path.sep)) {
    if (!segment || segment === '.') continue;
    current = path.join(current, segment);
    directories.push(current);
  }
  return directories;
}

async function ensureTraverseParents(
  traverseRoot: string,
  leafParent: string,
): Promise<void> {
  const parentOfRoot = path.dirname(path.resolve(traverseRoot));
  await mkdirExactMode(parentOfRoot, { mode: 0o750, recursive: true });
  for (const directory of intermediateDirectories(traverseRoot, leafParent)) {
    await mkdirExactMode(directory, { mode: 0o751, recursive: true });
    await chmod(directory, 0o751);
  }
}

async function resolveRuntimeStateOwnership(input: {
  project: ReleaseProject;
  runtimeStatePaths: readonly string[];
  platform: NodeJS.Platform;
  geteuid: () => number | undefined;
  resolveOwner: (user: string, group: string) => Promise<{ uid: number; gid: number }>;
}): Promise<Map<string, RuntimeStateOwnership>> {
  const ownership = new Map<string, RuntimeStateOwnership>();
  const ownerCache = new Map<string, { uid: number; gid: number }>();
  const runtimeBindings = input.project.processSupervisor.runtimeBindings;
  const isRootOnLinux = input.platform === 'linux' && input.geteuid() === 0;
  for (const runtimeStatePath of input.runtimeStatePaths) {
    const ownerProcess = input.project.processes.find((entry) =>
      entry.runtimeStatePaths.includes(runtimeStatePath),
    );
    if (!ownerProcess) continue;
    if (ownerProcess.osIdentity) {
      ownership.set(runtimeStatePath, {
        uid: ownerProcess.osIdentity.uid,
        gid: ownerProcess.osIdentity.gid,
        traverseParents: false,
      });
      continue;
    }
    if (!isRootOnLinux || runtimeBindings?.kind !== 'systemd') continue;
    const boot = runtimeBindings.processes[ownerProcess.name]?.boot;
    if (!boot || boot.user === 'root') continue;
    const cacheKey = `${boot.user}:${boot.group}`;
    let resolved = ownerCache.get(cacheKey);
    if (!resolved) {
      resolved = await input.resolveOwner(boot.user, boot.group);
      ownerCache.set(cacheKey, resolved);
    }
    ownership.set(runtimeStatePath, {
      uid: resolved.uid,
      gid: resolved.gid,
      traverseParents: true,
    });
  }
  return ownership;
}

/**
 * Replace framework-owned writable output subtrees with SHA-scoped state links.
 *
 * Build caches are saved first. The sealed release therefore contains a stable
 * symlink while Next/image caches and similar runtime writes land outside the
 * immutable release tree.
 */
export async function materializeRuntimeState(input: {
  project: ReleaseProject;
  releaseRoot: string;
  runtimeStateRoot: string;
  outputs?: readonly string[];
  platform?: NodeJS.Platform;
  geteuid?: () => number | undefined;
  resolveOwner?: (user: string, group: string) => Promise<{ uid: number; gid: number }>;
  chown?: (targetPath: string, uid: number, gid: number) => Promise<void>;
}): Promise<void> {
  const outputs = input.outputs ? new Set(input.outputs) : null;
  const runtimeStatePaths = getRuntimeStatePaths(input.project).filter(
    (runtimeStatePath) =>
      !outputs ||
      [...outputs].some((output) => runtimeStatePath.startsWith(`${output}/`)),
  );
  if (runtimeStatePaths.length === 0) return;

  const ownershipByPath = await resolveRuntimeStateOwnership({
    project: input.project,
    runtimeStatePaths,
    platform: input.platform ?? process.platform,
    geteuid: input.geteuid ?? (() => process.geteuid?.()),
    resolveOwner: input.resolveOwner ?? resolvePosixOwner,
  });
  const chownTarget = input.chown ?? chown;
  const traverseRoot = runtimeStateTraverseRoot(input.runtimeStateRoot);

  await rm(input.runtimeStateRoot, { recursive: true, force: true });
  for (const runtimeStatePath of runtimeStatePaths) {
    const releasePath = path.join(input.releaseRoot, runtimeStatePath);
    const statePath = path.join(input.runtimeStateRoot, runtimeStatePath);
    const owner = ownershipByPath.get(runtimeStatePath);
    await rm(releasePath, { recursive: true, force: true });
    if (owner?.traverseParents) {
      await ensureTraverseParents(traverseRoot, path.dirname(statePath));
    }
    await mkdirExactMode(statePath, { mode: 0o750, recursive: true });
    if (owner) await chownTarget(statePath, owner.uid, owner.gid);
    await mkdir(path.dirname(releasePath), { recursive: true });
    const target = path.relative(path.dirname(releasePath), statePath);
    await symlink(target, releasePath, 'dir');
    console.log(`✓ runtime state linked: ${runtimeStatePath}`);
  }
}

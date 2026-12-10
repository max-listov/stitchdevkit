import { chmod, chown, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../src/index.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import { resolvePosixOwner } from '../system/os-identity.ts';
import { DEPLOYMENT_BARRIER_MODE } from './deployment-access.ts';

export function getRuntimeStatePaths(project: RepositoryReleaseProject): string[] {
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

/**
 * The directories above a release's runtime state that are shared with every other release:
 * `state`, `state/runtime` and `state/runtime/releases`, when the state root has that shape.
 *
 * Preparing a release makes the ones that are missing and changes none that exist: their group is
 * the deployment's, given by the activation (`adoptDeploymentAccess`). Changed here, a rehearsal
 * under another group took the serving release's state from it before anything was activated, and
 * a rollback left it taken.
 */
function sharedStateAncestors(runtimeStateRoot: string): string[] {
  const resolved = path.resolve(runtimeStateRoot);
  const releasesDir = path.dirname(resolved);
  const runtimeDir = path.dirname(releasesDir);
  if (
    path.basename(releasesDir) !== 'releases' ||
    path.basename(runtimeDir) !== 'runtime'
  )
    return [];
  return [path.dirname(runtimeDir), runtimeDir, releasesDir];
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

/**
 * The mode of every directory between a release's runtime state root and a unit's runtime state:
 * its owner reads and writes, the unit's group may cross it, nobody else enters. Above it the
 * deployment's barrier (`DEPLOYMENT_BARRIER_MODE`, the same mode) keeps every other account out.
 */
export const RUNTIME_STATE_CHAIN_MODE = DEPLOYMENT_BARRIER_MODE;

async function ensureTraverseParents(
  runtimeStateRoot: string,
  leafParent: string,
  gid: number,
  chownTarget: (targetPath: string, uid: number, gid: number) => Promise<void>,
): Promise<void> {
  for (const shared of sharedStateAncestors(runtimeStateRoot))
    await mkdirExactMode(shared, { mode: RUNTIME_STATE_CHAIN_MODE, recursive: true });
  for (const directory of intermediateDirectories(runtimeStateRoot, leafParent)) {
    await mkdirExactMode(directory, { mode: RUNTIME_STATE_CHAIN_MODE, recursive: true });
    await chownTarget(directory, (await stat(directory)).uid, gid);
    await chmod(directory, RUNTIME_STATE_CHAIN_MODE);
  }
}

/**
 * The one group the chain admits. The chain is shared by every process of the release, and a
 * directory has one group: processes whose runtime state is owned by different groups cannot be
 * admitted together without admitting a third party, so the release refuses before it changes a
 * mode. A deployment's processes run as one account in every recipe this package ships.
 */
function chainGroup(
  ownership: ReadonlyMap<string, RuntimeStateOwnership>,
): number | null {
  const groups = new Set(
    [...ownership.values()]
      .filter((owner) => owner.traverseParents)
      .map((owner) => owner.gid),
  );
  if (groups.size > 1)
    throw new Error(
      `runtime-state-groups-diverge: the runtime state of this release is owned by groups ${[...groups].sort((a, b) => a - b).join(', ')}; the directories above it admit one group, so run its processes under one group`,
    );
  return groups.values().next().value ?? null;
}

/**
 * Makes the missing directories of the release tree above a state link with the mode of the
 * release tree (`0o755`, what `RELEASE_UMASK` gives every other directory of it), whatever the
 * umask of the caller.
 *
 * The unit resolves the link through them, and an application may list them (`.next/server`
 * holds the link and the build's own files). Made with the umask instead, a caller whose umask is
 * `0o077` left them `0o700`, and a unit running as another account was refused at the release
 * side of its own link. Directories the build already made keep their mode: they are the build's.
 */
async function mkdirReleaseLinkParent(directory: string): Promise<void> {
  await mkdirExactMode(directory, { mode: 0o755, recursive: true });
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
  const group = chainGroup(ownershipByPath);

  await rm(input.runtimeStateRoot, { recursive: true, force: true });
  for (const runtimeStatePath of runtimeStatePaths) {
    const releasePath = path.join(input.releaseRoot, runtimeStatePath);
    const statePath = path.join(input.runtimeStateRoot, runtimeStatePath);
    const owner = ownershipByPath.get(runtimeStatePath);
    await rm(releasePath, { recursive: true, force: true });
    if (owner?.traverseParents && group !== null) {
      await ensureTraverseParents(
        input.runtimeStateRoot,
        path.dirname(statePath),
        group,
        chownTarget,
      );
    }
    await mkdirExactMode(statePath, { mode: 0o750, recursive: true });
    if (owner) await chownTarget(statePath, owner.uid, owner.gid);
    await mkdirReleaseLinkParent(path.dirname(releasePath));
    const target = path.relative(path.dirname(releasePath), statePath);
    await symlink(target, releasePath, 'dir');
    console.log(`✓ runtime state linked: ${runtimeStatePath}`);
  }
}

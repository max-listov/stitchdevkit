import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { resolveThroughExistingAncestor } from '../../../src/path-ancestor.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { impossibleRuntimeRoot, temporaryDirectories } from '../host-apps/catalog.ts';

/** Two-segment home roots whose direct directories represent whole user homes, not apps. */
const PROTECTED_HOME_PARENTS = new Set(['home', 'Users']);

/** Two-segment system directories that must never be adopted or deleted as a deployment root. */
const PROTECTED_TWO_SEGMENT_ROOTS = new Set([
  '/var/lib',
  '/var/log',
  '/var/tmp',
  '/var/run',
  '/usr/local',
  '/private/tmp',
  '/private/var',
  '/private/etc',
]);

/** Format a deployment identity tuple for operator diagnostics. */
export function formatDeploymentIdentity(identity: ReleaseObservationIdentity): string {
  return `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
}

/** True when `ancestor` equals `target` or strictly contains `target` by path boundary. */
function isSameOrAncestorPath(ancestor: string, target: string): boolean {
  const from = path.resolve(ancestor);
  const to = path.resolve(target);
  const relative = path.relative(from, to);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** True when either path equals or contains the other by path boundary. */
export function pathsOverlap(left: string, right: string): boolean {
  return isSameOrAncestorPath(left, right) || isSameOrAncestorPath(right, left);
}

function pathSegments(absolutePath: string): string[] {
  return absolutePath.split(path.sep).filter((segment) => segment.length > 0);
}

function homeRootBoundaries(): string[] {
  const currentHome = homedir();
  if (!currentHome || !path.isAbsolute(currentHome)) {
    return [];
  }
  const resolvedHome = path.resolve(currentHome);
  try {
    return [...new Set([resolvedHome, realpathSync(resolvedHome)])];
  } catch {
    // tolerates: a configured home directory that does not exist on this host; the lexical path is still checked.
    return [resolvedHome];
  }
}

function isProtectedSystemOrHomeRoot(resolved: string): string | null {
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    return `${resolved} is the filesystem root`;
  }
  const segments = pathSegments(resolved);
  if (segments.length < 2) {
    return `${resolved} is a top-level system directory`;
  }
  if (segments.length === 2 && PROTECTED_HOME_PARENTS.has(segments[0] ?? '')) {
    return `${resolved} is a user home directory`;
  }
  if (segments.length === 2 && PROTECTED_TWO_SEGMENT_ROOTS.has(resolved)) {
    return `${resolved} is a protected system directory`;
  }
  for (const tempRoot of temporaryDirectories()) {
    if (isSameOrAncestorPath(resolved, tempRoot)) {
      return `${resolved} equals or contains temporary root ${tempRoot}`;
    }
  }
  for (const homeRoot of homeRootBoundaries()) {
    if (isSameOrAncestorPath(resolved, homeRoot)) {
      return `${resolved} equals or contains home directory ${homeRoot}`;
    }
  }
  return null;
}

class BrokenSymlinkError extends Error {
  constructor(symlinkPath: string) {
    super(`path traverses broken symlink ${symlinkPath}`);
    this.name = 'BrokenSymlinkError';
  }
}

type RuntimeRootSafetyIssue =
  | {
      kind:
        | 'invalid'
        | 'unsafe'
        | 'temporary'
        | 'not-canonical'
        | 'not-a-directory'
        | 'source-checkout';
      detail: string;
    }
  | { kind: 'ok'; runtimeRoot: string; exists: boolean };

/**
 * Shared fail-closed path safety gate for deployment runtime roots.
 *
 * Used by both `relocateDeploymentRoot` and `removeRetiredDeploymentData` so a root that
 * retirement would refuse to touch can never be adopted by relocation, and vice versa.
 */
export async function inspectDeploymentRuntimeRootSafety(input: {
  targetRoot: string;
  stateRoot: string;
  catalogFile: string;
  profileFile?: string | undefined;
  observationStateRoot?: string | undefined;
  checkCwd?: boolean | undefined;
  rejectTemporaryForDurableCatalog?: boolean | undefined;
}): Promise<RuntimeRootSafetyIssue> {
  if (!path.isAbsolute(input.targetRoot)) {
    return {
      kind: 'invalid',
      detail: `${input.targetRoot} must be an absolute path`,
    };
  }
  const resolved = path.resolve(input.targetRoot);
  const protectedReason = isProtectedSystemOrHomeRoot(resolved);
  if (protectedReason !== null) {
    return { kind: 'unsafe', detail: protectedReason };
  }

  const protectedNodePaths: Array<[string, string]> = [
    ['node state root', input.stateRoot],
    ['host catalog', input.catalogFile],
    ...(input.observationStateRoot
      ? ([['observation state root', input.observationStateRoot]] satisfies Array<
          [string, string]
        >)
      : []),
    ...(input.profileFile
      ? ([['node profile', input.profileFile]] satisfies Array<[string, string]>)
      : []),
  ];
  for (const [label, nodePath] of protectedNodePaths) {
    const lexicalNodePath = path.resolve(nodePath);
    if (pathsOverlap(resolved, lexicalNodePath)) {
      return {
        kind: 'unsafe',
        detail: `${resolved} overlaps ${label} (${lexicalNodePath})`,
      };
    }
    // tolerates: a protected node path traversing an inaccessible or dangling link; its lexical path was already checked above.
    const canonicalNodePath = await resolveThroughExistingAncestor(lexicalNodePath).catch(
      () => null,
    );
    if (canonicalNodePath !== null && pathsOverlap(resolved, canonicalNodePath)) {
      return {
        kind: 'unsafe',
        detail: `${resolved} overlaps ${label} (${canonicalNodePath})`,
      };
    }
  }

  if (input.checkCwd) {
    const cwd = path.resolve(process.cwd());
    // tolerates: current working directory may not be resolvable if already removed or inaccessible; raw `cwd` is still checked.
    const realCwd = await realpath(cwd).catch(() => null);
    if (
      isSameOrAncestorPath(resolved, cwd) ||
      (realCwd !== null && isSameOrAncestorPath(resolved, realCwd))
    ) {
      return {
        kind: 'unsafe',
        detail: `${resolved} equals or contains the current working directory (${cwd})`,
      };
    }
  }

  let canonical: string;
  try {
    canonical = await resolveThroughExistingAncestor(resolved, {
      onBrokenSymlink: (symlinkPath) => new BrokenSymlinkError(symlinkPath),
    });
  } catch (error) {
    if (error instanceof BrokenSymlinkError) {
      return { kind: 'not-canonical', detail: `${resolved}: ${error.message}` };
    }
    throw error;
  }
  if (canonical !== resolved) {
    return {
      kind: 'not-canonical',
      detail: `${resolved} traverses a symbolic link and resolves to ${canonical}`,
    };
  }

  if (input.rejectTemporaryForDurableCatalog) {
    const temporary = impossibleRuntimeRoot(resolved, input.catalogFile);
    if (temporary !== null) {
      return { kind: 'temporary', detail: temporary };
    }
  }

  const entry = await lstatOrNull(resolved);
  if (entry === null) {
    return { kind: 'ok', runtimeRoot: resolved, exists: false };
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    return {
      kind: 'not-a-directory',
      detail: `${resolved} is not a real directory`,
    };
  }
  if ((await lstatOrNull(path.join(resolved, '.git'))) !== null) {
    return {
      kind: 'source-checkout',
      detail: `${resolved} contains .git and looks like a source checkout rather than a deployment runtime root`,
    };
  }
  return { kind: 'ok', runtimeRoot: resolved, exists: true };
}

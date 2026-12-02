import { copyFile, lstat, mkdir, readdir, readlink, symlink } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { orNullWhenAbsent } from '../../../src/index.ts';
import {
  isInvalidOrAbsoluteSymlinkTarget,
  isPathWithinDeclaredOutputs,
  normalizeArtifactPosixPath,
  parseArtifactPathSegments,
} from './artifact-path.ts';

/** Maximum symlink expansions allowed during physical resolution (POSIX `SYMLOOP_MAX`). */
const MAX_SYMLINK_EXPANSIONS = 40;

export type SymlinkRefusalReason =
  | 'escapes-root'
  | 'escapes-outputs'
  | 'loop'
  | 'symlink-ancestor'
  | 'undeclared'
  | 'target-mismatch';

export interface ArtifactSymlinkEntry {
  readonly path: string;
  readonly target: string;
}

export type ArtifactSymlinkCheckVerdict =
  | { status: 'ok'; resolved: string }
  | {
      status: 'refused';
      reason: 'escapes-root' | 'escapes-outputs' | 'loop' | 'symlink-ancestor';
      detail: string;
    };

export interface VerifiedArtifactSymlink {
  path: string;
  target: string;
  from: 'delivered' | 'held';
}

export type DeclaredSymlinksVerificationResult =
  | { status: 'ok'; symlinks: VerifiedArtifactSymlink[] }
  | {
      status: 'refused';
      reason:
        | 'path-escapes-root'
        | 'symlink-in-artifact'
        | 'file-missing'
        | 'held-file-changed';
      detail: string;
    };

function splitTargetSegments(target: string): string[] {
  return target
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
}

function isNotDirectoryError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOTDIR';
}

export function formatPortableSymlinkRefusal(input: {
  linkPath: string;
  target?: string | undefined;
  reason: SymlinkRefusalReason;
  expectedTarget?: string | undefined;
  ancestor?: string | undefined;
}): string {
  const pointer = input.target ? `${input.linkPath} -> ${input.target}` : input.linkPath;
  const advice =
    "narrow outputs so symlinks stay relative within the artifact or switch to buildMode: 'build-in-place'";
  const messages: Record<SymlinkRefusalReason, string> = {
    'escapes-outputs': 'resolves outside the declared outputs',
    'escapes-root': 'is absolute or escapes the portable artifact root',
    loop: 'exceeds symlink resolution depth (cycle or excessive chain)',
    'symlink-ancestor': `traverses${input.ancestor ? ` through symlink ${input.ancestor}` : ' through a symlink'}`,
    'target-mismatch': `does not match manifest target ${input.expectedTarget ?? '(unknown)'}`,
    undeclared: 'is not declared in the portable artifact manifest',
  };
  return `symlink-in-artifact: ${pointer} ${messages[input.reason]}; ${advice}`;
}

export function buildArtifactSymlinkMap(
  symlinks: readonly ArtifactSymlinkEntry[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of symlinks) {
    const segments = parseArtifactPathSegments(entry.path);
    const key =
      segments !== null ? segments.join('/') : normalizeArtifactPosixPath(entry.path);
    map.set(key, entry.target);
  }
  return map;
}

/**
 * Single-entry syntactic check for `ArtifactSymlinkSchema`: verifies that the
 * link path and target are relative and that the target alone does not climb
 * above the artifact root or resolve to the root itself.
 */
export function isRelativeArtifactSymlinkWithinRoot(
  linkPath: string,
  target: string,
): boolean {
  const linkSegments = parseArtifactPathSegments(linkPath);
  if (linkSegments === null || isInvalidOrAbsoluteSymlinkTarget(target)) return false;
  let depth = linkSegments.length - 1;
  for (const segment of splitTargetSegments(target)) {
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) return false;
    } else {
      depth += 1;
    }
  }
  return depth > 0;
}

async function readSymlinkTargetOnDisk(
  root: string,
  normalizedRelative: string,
): Promise<string | null> {
  const full = path.join(root, normalizedRelative);
  try {
    const metadata = await lstat(full);
    return metadata.isSymbolicLink() ? await readlink(full) : null;
  } catch (error) {
    /* Absence or a non-directory parent means no symlink exists here; other I/O errors propagate. */
    if (isMissing(error) || isNotDirectoryError(error)) return null;
    throw error;
  }
}

/**
 * Find the first strict ancestor component of `relativePath` that is a symlink
 * either in `knownSymlinks` or on disk under `root`, without ever dereferencing
 * through a symlink.
 */
export async function findSymlinkAncestor(input: {
  relativePath: string;
  root?: string | undefined;
  knownSymlinks?: ReadonlyMap<string, string> | undefined;
  verifiedDirs?: Set<string> | undefined;
}): Promise<string | null> {
  const segments = parseArtifactPathSegments(input.relativePath);
  if (segments === null || segments.length <= 1) return null;
  let diskActive = input.root !== undefined;
  for (let index = 1; index < segments.length; index += 1) {
    const ancestor = segments.slice(0, index).join('/');
    if (input.knownSymlinks?.has(ancestor)) return ancestor;
    if (!diskActive || input.root === undefined || input.verifiedDirs?.has(ancestor)) {
      continue;
    }
    try {
      const metadata = await lstat(path.join(input.root, ancestor));
      if (metadata.isSymbolicLink()) return ancestor;
      if (metadata.isDirectory()) {
        input.verifiedDirs?.add(ancestor);
      } else {
        diskActive = false;
      }
    } catch (error) {
      /* Missing or non-directory ancestor ends the on-disk walk; unreadable parents propagate. */
      if (isMissing(error) || isNotDirectoryError(error)) {
        diskActive = false;
        continue;
      }
      throw error;
    }
  }
  return null;
}

/**
 * Physically resolve a symlink target (POSIX realpath semantics) inside an
 * artifact root, expanding every intermediate and terminal symlink found in
 * `knownSymlinks` or on disk under `root`, and verifying that the final target
 * stays within the artifact root and any `declaredOutputs`.
 */
export async function checkArtifactSymlink(input: {
  linkPath: string;
  target: string;
  root?: string | undefined;
  knownSymlinks?: ReadonlyMap<string, string> | undefined;
  replacedFiles?: ReadonlySet<string> | undefined;
  declaredOutputs?: readonly string[] | undefined;
}): Promise<ArtifactSymlinkCheckVerdict> {
  const refuse = (
    reason: 'escapes-root' | 'escapes-outputs' | 'loop' | 'symlink-ancestor',
    ancestor?: string,
  ): ArtifactSymlinkCheckVerdict => ({
    status: 'refused',
    reason,
    detail: formatPortableSymlinkRefusal({
      linkPath: input.linkPath,
      target: input.target,
      reason,
      ...(ancestor !== undefined ? { ancestor } : {}),
    }),
  });

  const linkSegments = parseArtifactPathSegments(input.linkPath);
  if (linkSegments === null) return refuse('escapes-root');
  const ancestor = await findSymlinkAncestor({
    relativePath: input.linkPath,
    root: input.root,
    knownSymlinks: input.knownSymlinks,
  });
  if (ancestor !== null) return refuse('symlink-ancestor', ancestor);
  if (isInvalidOrAbsoluteSymlinkTarget(input.target)) return refuse('escapes-root');

  const normalizedLink = linkSegments.join('/');
  const outputs = input.declaredOutputs ?? [];
  const hasOutputs = outputs.length > 0;
  const cwd = linkSegments.slice(0, -1);
  const pending = splitTargetSegments(input.target).reverse();
  let expansions = 0;

  const lookupLink = async (candidate: string): Promise<string | null> => {
    if (candidate === normalizedLink) return input.target;
    const declared = input.knownSymlinks?.get(candidate);
    if (declared !== undefined) return declared;
    if (input.replacedFiles?.has(candidate) || input.root === undefined) return null;
    return readSymlinkTargetOnDisk(input.root, candidate);
  };

  while (pending.length > 0) {
    const segment = pending.pop();
    if (segment === undefined) break;
    if (segment === '..') {
      if (cwd.length === 0) return refuse('escapes-root');
      cwd.pop();
      continue;
    }
    const candidate = cwd.length === 0 ? segment : `${cwd.join('/')}/${segment}`;
    const nestedTarget = await lookupLink(candidate);
    if (nestedTarget !== null) {
      if (isInvalidOrAbsoluteSymlinkTarget(nestedTarget)) return refuse('escapes-root');
      if (hasOutputs && !isPathWithinDeclaredOutputs(candidate, outputs)) {
        return refuse('escapes-outputs');
      }
      expansions += 1;
      if (expansions > MAX_SYMLINK_EXPANSIONS) return refuse('loop');
      const expanded = splitTargetSegments(nestedTarget);
      for (let index = expanded.length - 1; index >= 0; index -= 1) {
        const piece = expanded[index];
        if (piece !== undefined) pending.push(piece);
      }
      continue;
    }
    cwd.push(segment);
  }

  if (cwd.length === 0) return refuse('escapes-root');
  const resolved = cwd.join('/');
  if (hasOutputs && !isPathWithinDeclaredOutputs(resolved, outputs)) {
    return refuse('escapes-outputs');
  }
  return { status: 'ok', resolved };
}

/** Throw a `symlink-in-artifact` refusal when a symlink physically escapes the artifact or outputs. */
export async function assertArtifactSymlinkAllowed(input: {
  linkPath: string;
  target: string;
  root?: string | undefined;
  knownSymlinks?: ReadonlyMap<string, string> | undefined;
  declaredOutputs?: readonly string[] | undefined;
}): Promise<string> {
  const verdict = await checkArtifactSymlink(input);
  if (verdict.status === 'refused') throw new Error(verdict.detail);
  return verdict.resolved;
}

/** Validate an entire set of artifact symlinks against each other and the root directory. */
export async function assertArtifactSymlinksAllowed(input: {
  symlinks: readonly ArtifactSymlinkEntry[];
  root?: string | undefined;
  declaredOutputs?: readonly string[] | undefined;
}): Promise<void> {
  const knownSymlinks = buildArtifactSymlinkMap(input.symlinks);
  for (const link of input.symlinks) {
    await assertArtifactSymlinkAllowed({
      linkPath: link.path,
      target: link.target,
      root: input.root,
      knownSymlinks,
      declaredOutputs: input.declaredOutputs,
    });
  }
}

/**
 * Copy one declared output into the artifact root while preserving relative
 * symlinks whose physical targets stay within the declared outputs.
 */
export async function copyOutputPreservingInternalSymlinks(input: {
  sourceRoot: string;
  destinationRoot: string;
  relative: string;
  declaredOutputs: readonly string[];
}): Promise<void> {
  const ancestor = await findSymlinkAncestor({
    relativePath: input.relative,
    root: input.sourceRoot,
  });
  if (ancestor !== null) {
    throw new Error(
      formatPortableSymlinkRefusal({
        linkPath: input.relative,
        reason: 'symlink-ancestor',
        ancestor,
      }),
    );
  }
  const copyEntry = async (relative: string): Promise<void> => {
    const source = path.join(input.sourceRoot, relative);
    const destination = path.join(input.destinationRoot, relative);
    const metadata = await lstat(source);
    if (metadata.isSymbolicLink()) {
      const target = await readlink(source);
      await assertArtifactSymlinkAllowed({
        linkPath: relative,
        target,
        root: input.sourceRoot,
        declaredOutputs: input.declaredOutputs,
      });
      await mkdir(path.dirname(destination), { recursive: true });
      const existing = await orNullWhenAbsent(() => lstat(destination));
      if (existing?.isSymbolicLink() && (await readlink(destination)) === target) {
        return;
      }
      await symlink(target, destination);
      return;
    }
    if (metadata.isDirectory()) {
      await mkdir(destination, { recursive: true });
      for (const name of (await readdir(source)).sort()) {
        await copyEntry(path.join(relative, name));
      }
      return;
    }
    if (!metadata.isFile()) {
      throw new Error(`gated-output-not-a-file: ${relative}`);
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
  };
  await copyEntry(input.relative);
}

/** Verify that every declared symlink stays physically within the artifact root before reading files. */
export async function verifyManifestSymlinkContainment(input: {
  root: string;
  symlinks: readonly ArtifactSymlinkEntry[];
  knownSymlinks: ReadonlyMap<string, string>;
  replacedFiles?: ReadonlySet<string> | undefined;
}): Promise<{
  reason: 'path-escapes-root' | 'symlink-in-artifact';
  detail: string;
} | null> {
  for (const link of input.symlinks) {
    const target = path.resolve(input.root, link.path);
    if (target !== input.root && !target.startsWith(`${input.root}${path.sep}`)) {
      return { reason: 'path-escapes-root', detail: link.path };
    }
    const containment = await checkArtifactSymlink({
      linkPath: link.path,
      target: link.target,
      root: input.root,
      knownSymlinks: input.knownSymlinks,
      replacedFiles: input.replacedFiles,
    });
    if (containment.status === 'refused') {
      return { reason: 'symlink-in-artifact', detail: containment.detail };
    }
  }
  return null;
}

/** Verify every declared symlink matches the link on disk (or in `heldRoot`). */
export async function verifyDeclaredArtifactSymlinks(input: {
  root: string;
  heldRoot: string | null;
  symlinks: readonly ArtifactSymlinkEntry[];
  nodeHoldsSymlink: (heldRoot: string, link: ArtifactSymlinkEntry) => Promise<boolean>;
}): Promise<DeclaredSymlinksVerificationResult> {
  const verified: VerifiedArtifactSymlink[] = [];
  for (const link of input.symlinks) {
    const target = path.resolve(input.root, link.path);
    const metadata = await orNullWhenAbsent(() => lstat(target));
    if (metadata !== null) {
      const actualTarget = metadata.isSymbolicLink() ? await readlink(target) : undefined;
      if (actualTarget !== link.target) {
        return {
          status: 'refused',
          reason: 'symlink-in-artifact',
          detail: formatPortableSymlinkRefusal({
            linkPath: link.path,
            target: actualTarget,
            expectedTarget: link.target,
            reason: 'target-mismatch',
          }),
        };
      }
      verified.push({ path: link.path, target: link.target, from: 'delivered' });
      continue;
    }
    if (input.heldRoot === null) {
      return { status: 'refused', reason: 'file-missing', detail: link.path };
    }
    if (!(await input.nodeHoldsSymlink(input.heldRoot, link))) {
      return {
        status: 'refused',
        reason: 'held-file-changed',
        detail: `${link.path} did not travel, and ${input.heldRoot} does not hold its symlink target: the release this node serves changed after the transport asked what it holds; run the release again`,
      };
    }
    verified.push({ path: link.path, target: link.target, from: 'held' });
  }
  return { status: 'ok', symlinks: verified };
}

/**
 * Validate `releaseRoot` before adoption writes a file or recreates a symlink,
 * refusing pre-existing symlink ancestors or chains that would escape `releaseRoot`.
 */
export async function validateReleaseRootForAdoption(input: {
  releaseRoot: string;
  filePaths: readonly string[];
  symlinks: readonly ArtifactSymlinkEntry[];
}): Promise<{
  reason: 'path-escapes-root' | 'symlink-in-artifact';
  detail: string;
} | null> {
  const knownSymlinks = buildArtifactSymlinkMap(input.symlinks);
  const replacedFiles = new Set(input.filePaths.map(normalizeArtifactPosixPath));
  const verifiedDirs = new Set<string>();
  for (const relativePath of [
    ...input.filePaths,
    ...input.symlinks.map((entry) => entry.path),
  ]) {
    const ancestor = await findSymlinkAncestor({
      relativePath,
      root: input.releaseRoot,
      knownSymlinks,
      verifiedDirs,
    });
    if (ancestor !== null) {
      return {
        reason: 'symlink-in-artifact',
        detail: formatPortableSymlinkRefusal({
          linkPath: relativePath,
          reason: 'symlink-ancestor',
          ancestor,
        }),
      };
    }
  }
  return verifyManifestSymlinkContainment({
    root: path.resolve(input.releaseRoot),
    symlinks: input.symlinks,
    knownSymlinks,
    replacedFiles,
  });
}

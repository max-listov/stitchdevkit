import { lstat, readlink } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { normalizeArtifactPosixPath } from './artifact-path.ts';
import {
  buildArtifactSymlinkMap,
  findSymlinkAncestor,
  formatPortableSymlinkRefusal,
  verifyDeclaredArtifactSymlinks,
  verifyManifestSymlinkContainment,
} from './artifact-symlinks.ts';
import {
  artifactTargetMismatch,
  nodeHoldsArtifactFile,
  nodeHoldsArtifactSymlink,
  type PortableArtifact,
  portableArtifactContentDigest,
} from './hermetic-artifact.ts';
import { collectPortableArtifactEntries } from './portable-artifact-limits.ts';

/** Where the bytes of one file of an artifact were found on the receiving node. */
export interface ArtifactFileSource {
  path: string;
  /** `delivered`: it travelled; `held`: a release this node already has holds the same bytes. */
  from: 'delivered' | 'held';
  file: string;
}

/** One verified relative symlink belonging to the artifact. */
export interface ArtifactSymlinkSource {
  path: string;
  target: string;
  from: 'delivered' | 'held';
}

type PortableArtifactVerdict =
  | {
      status: 'accepted';
      sources: readonly ArtifactFileSource[];
      symlinks: readonly ArtifactSymlinkSource[];
    }
  | {
      status: 'refused';
      reason:
        | 'platform-mismatch'
        | 'file-missing'
        | 'digest-mismatch'
        | 'held-file-changed'
        | 'extra-file'
        | 'manifest-digest-mismatch'
        | 'path-escapes-root'
        | 'symlink-in-artifact'
        | 'unhashable-entry-in-artifact';
      detail: string;
    };

/**
 * The receiving end. It checks the bytes it was given and never reaches for the
 * source they were made from — that is the whole difference between this and
 * building again.
 *
 * A file that did not travel is looked for in `heldRoot`, a release this node already has: the
 * transport leaves out what the node holds, and the node proves it holds it by the same digest a
 * delivered file is proven by. Every byte of the release is hashed here, wherever it came from.
 * The tree is read where it lies: `besides` names the files at its root that describe the
 * artifact and are not part of it.
 */
export async function verifyPortableArtifact(input: {
  artifactRoot: string;
  manifest: PortableArtifact;
  platform: string;
  arch: string;
  runtimeVersion: string;
  runsNothing?: boolean;
  heldRoot?: string | null;
  besides?: readonly string[];
}): Promise<PortableArtifactVerdict> {
  const identity = input.manifest.identity;
  const mismatch = artifactTargetMismatch(identity, input);
  if (mismatch !== null) {
    return { status: 'refused', reason: 'platform-mismatch', detail: mismatch };
  }
  /*
   * The manifest is checked against itself before it is trusted about anything
   * else: a digest that does not describe the list it travels with cannot be
   * evidence that the list is intact.
   */
  const contentDigest = portableArtifactContentDigest(input.manifest);
  if (contentDigest !== input.manifest.contentDigest) {
    return {
      status: 'refused',
      reason: 'manifest-digest-mismatch',
      detail: `file list hashes to ${contentDigest}, not ${input.manifest.contentDigest}`,
    };
  }
  const root = path.resolve(input.artifactRoot);
  const heldRoot = input.heldRoot ?? null;
  const declared = new Set(input.manifest.files.map((file) => file.path));
  const manifestSymlinks = input.manifest.symlinks ?? [];
  const declaredSymlinks = buildArtifactSymlinkMap(manifestSymlinks);
  const symlinkContainment = await verifyManifestSymlinkContainment({
    root,
    symlinks: manifestSymlinks,
    knownSymlinks: declaredSymlinks,
  });
  if (symlinkContainment !== null) {
    return { status: 'refused', ...symlinkContainment };
  }
  const verifiedDirs = new Set<string>();
  const sources: ArtifactFileSource[] = [];
  for (const file of input.manifest.files) {
    const target = path.resolve(root, file.path);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      return { status: 'refused', reason: 'path-escapes-root', detail: file.path };
    }
    const ancestor = await findSymlinkAncestor({
      relativePath: file.path,
      root,
      knownSymlinks: declaredSymlinks,
      verifiedDirs,
    });
    if (ancestor !== null) {
      return {
        status: 'refused',
        reason: 'symlink-in-artifact',
        detail: formatPortableSymlinkRefusal({
          linkPath: file.path,
          reason: 'symlink-ancestor',
          ancestor,
        }),
      };
    }
    const metadata = await orNullWhenAbsent(() => lstat(target));
    if (metadata?.isSymbolicLink()) {
      return {
        status: 'refused',
        reason: 'symlink-in-artifact',
        detail: formatPortableSymlinkRefusal({
          linkPath: file.path,
          target: await readlink(target),
          reason: 'undeclared',
        }),
      };
    }
    if (metadata?.isFile()) {
      const sha256 = await fileSha256(target);
      if (sha256 !== file.sha256) {
        return {
          status: 'refused',
          reason: 'digest-mismatch',
          detail: `${file.path} hashes to ${sha256}, not ${file.sha256}`,
        };
      }
      sources.push({ path: file.path, from: 'delivered', file: target });
      continue;
    }
    if (heldRoot === null) {
      return { status: 'refused', reason: 'file-missing', detail: file.path };
    }
    if (!(await nodeHoldsArtifactFile(heldRoot, file))) {
      return {
        status: 'refused',
        reason: 'held-file-changed',
        detail: `${file.path} did not travel, and ${heldRoot} does not hold its bytes: the release this node serves changed after the transport asked what it holds; run the release again`,
      };
    }
    sources.push({ path: file.path, from: 'held', file: path.join(heldRoot, file.path) });
  }
  const verifiedLinks = await verifyDeclaredArtifactSymlinks({
    root,
    heldRoot,
    symlinks: manifestSymlinks,
    nodeHoldsSymlink: nodeHoldsArtifactSymlink,
  });
  if (verifiedLinks.status === 'refused') {
    return {
      status: 'refused',
      reason: verifiedLinks.reason,
      detail: verifiedLinks.detail,
    };
  }
  const besides = new Set(input.besides ?? []);
  const present = await collectPortableArtifactEntries(input.artifactRoot);
  if (present.special !== null) {
    return {
      status: 'refused',
      reason: 'unhashable-entry-in-artifact',
      detail: `${present.special} is not a regular file: there is nothing stable to hash`,
    };
  }
  for (const link of present.symlinks) {
    if (!declaredSymlinks.has(normalizeArtifactPosixPath(link.path))) {
      return {
        status: 'refused',
        reason: 'symlink-in-artifact',
        detail: formatPortableSymlinkRefusal({
          linkPath: link.path,
          target: link.target,
          reason: 'undeclared',
        }),
      };
    }
  }
  for (const relative of present.files) {
    if (!declared.has(relative) && !besides.has(relative)) {
      return { status: 'refused', reason: 'extra-file', detail: relative };
    }
  }
  return { status: 'accepted', sources, symlinks: verifiedLinks.symlinks };
}

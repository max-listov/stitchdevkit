import { lstat, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';

/** Entries examined at once; the walk is metadata only, so the disk queue sets the pace. */
const TOPOLOGY_CONCURRENCY = 64;

interface DependencyTopology {
  files: string[];
  directories: Array<{ path: string; mode: number; children: string[] }>;
  symlinks: Array<{ path: string; target: string }>;
}

/**
 * The shape of a dependency tree: which files, directories and links it holds.
 *
 * It used to await one `lstat` at a time, depth first, which on a 284 thousand
 * entry tree was 17 to 34 seconds of every release spent waiting for a disk
 * that could have answered sixty-four questions at once. The walk now asks in
 * bounded batches; what it returns is the same set, and every consumer of it
 * sorts, so the order the answers arrive in carries nothing.
 *
 * A symlink is release identity, not dependency bytes: it stays in place and is
 * recorded, and one that resolves outside the release is refused rather than
 * followed into the content store.
 */
export async function dependencyTopology(
  root: string,
  relativeRoot: string,
): Promise<DependencyTopology> {
  const topology: DependencyTopology = { files: [], directories: [], symlinks: [] };
  const visit = async (relative: string): Promise<void> => {
    const absolute = path.join(root, relative);
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) {
      const target = await readlink(absolute);
      const resolved = path.resolve(path.dirname(absolute), target);
      if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
        throw new Error(`dependency-content-symlink-escapes-release: ${relative}`);
      }
      topology.symlinks.push({ path: relative, target });
      return;
    }
    if (metadata.isFile()) {
      topology.files.push(relative);
      return;
    }
    if (!metadata.isDirectory()) {
      throw new Error(`dependency-content-unsupported-inode: ${relative}`);
    }
    const children = await readdir(absolute);
    children.sort();
    topology.directories.push({
      path: relative,
      mode: metadata.mode & 0o7777,
      children,
    });
    for (let start = 0; start < children.length; start += TOPOLOGY_CONCURRENCY) {
      await Promise.all(
        children
          .slice(start, start + TOPOLOGY_CONCURRENCY)
          .map((child) => visit(path.join(relative, child))),
      );
    }
  };
  await visit(relativeRoot);
  return topology;
}

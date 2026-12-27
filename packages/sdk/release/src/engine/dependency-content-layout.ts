import { randomUUID } from 'node:crypto';
import { link, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { DependencyContentManifest } from './dependency-content-manifest.ts';

export function storeLayout(stateRoot: string) {
  const root = path.join(path.resolve(stateRoot), 'dependency-content', 'v1');
  return {
    root,
    objects: path.join(root, 'objects'),
    refs: path.join(root, 'refs'),
    evidence: path.join(root, 'evidence'),
  };
}

/**
 * The manifest as it is stored: gzip, and one copy of it.
 *
 * It is a ledger of every file in a dependency tree, and at one consumer that is
 * 289 286 entries and 148 MB of indented JSON per release — with a second, byte
 * identical copy beside it under the reuse identity, because the same object was
 * written twice. Measured on a production node: 61 manifests holding 7.3 GB, on a
 * machine with 3 GB free, while the content they describe was already shared by
 * hardlink and cost nothing per release.
 *
 * Gzip is 5.7× on the same bytes (148.5 MB → 26.2 MB), and the second copy becomes
 * a hardlink to the first, which is the refcount this store already uses for
 * objects: the bytes live while either the release's ref or the reuse index needs
 * them, and the collector frees them when neither does.
 */
const MANIFEST_SUFFIX = '.json.gz';

export function manifestFile(directory: string, name: string): string {
  return path.join(directory, `${name}${MANIFEST_SUFFIX}`);
}

export async function writeManifest(target: string, manifest: DependencyContentManifest) {
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(
    target,
    gzipSync(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)),
    { mode: 0o640 },
  );
}

/**
 * The same bytes under a second name, by link rather than by a second write.
 *
 * Atomic in the way every other publication here is: the link is made at a
 * temporary name and renamed over whatever was there, so a reader never meets a
 * half-written manifest, and a previous manifest under this identity is replaced
 * rather than appended to.
 */
export async function linkManifest(source: string, target: string): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.link`;
  await rm(temporary, { force: true });
  await link(source, temporary);
  await rename(temporary, target);
}

/** The stored manifest text, or `null` when no compressed manifest exists under the name. */
export async function readManifest(
  directory: string,
  name: string,
): Promise<string | null> {
  const raw = await readFile(manifestFile(directory, name)).catch(
    (error: NodeJS.ErrnoException) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  return raw === null ? null : gunzipSync(raw).toString('utf8');
}

export async function inBoundedBatches<T, R>(
  values: readonly T[],
  operation: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < values.length; offset += 32) {
    results.push(
      ...(await Promise.all(values.slice(offset, offset + 32).map(operation))),
    );
  }
  return results;
}

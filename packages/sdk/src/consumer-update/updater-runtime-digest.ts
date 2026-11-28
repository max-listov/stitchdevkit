import type { BigIntStats } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { canonicalDigest, sha256Hex } from '../canonical-json.ts';
import { isMissing } from '../fs-presence.ts';
import { devkitPackageRoot } from '../package-root.ts';
import {
  assertPackageManagerSupply,
  PACKED_UPDATER_BIN,
  PackageSupplyMetadataSchema,
} from '../package-supply-contract.ts';

// The one-package archive includes the original dependency/native closure: the qualified
// 0.224.0 tree has 8034 covered files and 130.13 MiB. Keep bounded room for that whole tree.
const MAX_RUNTIME_FILES = 16_384;
const MAX_RUNTIME_FILE_BYTES = 64 * 1024 * 1024;
const MAX_RUNTIME_TOTAL_BYTES = 256 * 1024 * 1024;
// In-flight file payload stays within the tree's byte cap; each stable read owns its fd.
const RUNTIME_READ_CONCURRENCY = MAX_RUNTIME_TOTAL_BYTES / MAX_RUNTIME_FILE_BYTES;
const SMALL_RUNTIME_FILE_BYTES = 64 * 1024;
const SMALL_RUNTIME_READ_CONCURRENCY = 32;
const RUNTIME_IDENTITY_READ_CONCURRENCY = 32;
/**
 * A file rewritten within one filesystem timestamp tick of the hashing pass keeps the
 * identity the pass recorded. Identity is trusted only once the newest change is older
 * than this, which is several ticks of any timestamp granularity in use.
 */
const IDENTITY_SETTLE_MS = 100;

type RuntimeTree = {
  files: string[];
  /** Digest of every visited entry's identity: path, inode, size, mode, mtime and ctime. */
  identity: string;
  newestChangeMs: bigint;
};

const refused = (message: string) => new Error(message);

/** The current supply's runtime is its own sources and the self-contained updater outputs. */
async function observeRuntimeTree(packageRoot: string): Promise<RuntimeTree> {
  const metadata = PackageSupplyMetadataSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  assertPackageManagerSupply(metadata);
  const files: string[] = [];
  const rows: string[][] = [];
  let newestChangeMs = 0n;
  const record = (relative: string, metadata: BigIntStats) => {
    if (metadata.isSymbolicLink()) throw refused('Updater runtime symlink refused');
    rows.push([
      relative.replaceAll(path.sep, '/'),
      String(metadata.dev),
      String(metadata.ino),
      String(metadata.size),
      String(metadata.mode),
      String(metadata.mtimeNs),
      String(metadata.ctimeNs),
    ]);
    if (metadata.ctimeMs > newestChangeMs) newestChangeMs = metadata.ctimeMs;
    if (metadata.mtimeMs > newestChangeMs) newestChangeMs = metadata.mtimeMs;
    return metadata;
  };
  const observe = async (relative: string) =>
    record(relative, await lstat(path.join(packageRoot, relative), { bigint: true }));
  const visit = async (relative: string): Promise<void> => {
    await observe(relative);
    let pending: string[] = [];
    const flush = async () => {
      const batch = pending;
      pending = [];
      const observed = await Promise.allSettled(
        batch.map((file) => lstat(path.join(packageRoot, file), { bigint: true })),
      );
      // A batch settles before refusal; the original traversal order defines identity.
      for (const [index, result] of observed.entries()) {
        if (result.status === 'rejected') throw result.reason;
        const file = batch[index];
        if (file === undefined) throw refused('Updater runtime observation unavailable');
        record(file, result.value);
        files.push(file);
      }
    };
    for (const item of await readdir(path.join(packageRoot, relative), {
      withFileTypes: true,
    })) {
      const file = path.join(relative, item.name);
      if (item.isSymbolicLink()) {
        await flush();
        throw refused('Updater runtime symlink refused');
      }
      if (item.isDirectory()) {
        await flush();
        await visit(file);
      } else if (item.isFile()) {
        if (files.length + pending.length >= MAX_RUNTIME_FILES) {
          await flush();
          throw refused('Updater runtime file budget exceeded');
        }
        pending.push(file);
        if (pending.length === RUNTIME_IDENTITY_READ_CONCURRENCY) await flush();
      } else {
        await flush();
        throw refused('Updater runtime entry is not regular');
      }
    }
    await flush();
  };
  await visit('src');
  const directories = await readdir(packageRoot);
  for (const directory of ['lib', 'release', 'quality'])
    if (directories.includes(directory)) await visit(directory);
  if (!directories.includes('lib'))
    throw refused('Self-contained updater output missing');
  const updater = await observe(PACKED_UPDATER_BIN.slice('./'.length)).catch((cause) => {
    throw isMissing(cause)
      ? new Error('Self-contained updater entrypoint missing', { cause })
      : cause;
  });
  if (!updater.isFile()) throw refused('Self-contained updater entrypoint not regular');
  if (files.length >= MAX_RUNTIME_FILES)
    throw refused('Updater runtime file budget exceeded');
  await observe('package.json');
  files.push('package.json');
  return { files, identity: canonicalDigest(rows), newestChangeMs };
}

/** Reads and hashes every covered file once; the digest is bound to bytes, never to identity. */
export async function hashRuntimeFiles(
  packageRoot: string,
  files: readonly string[],
  createBoundary = createManagedFileBoundary,
): Promise<string> {
  if (files.length > MAX_RUNTIME_FILES)
    throw refused('Updater runtime file budget exceeded');
  const boundary = await createBoundary({
    root: packageRoot,
    maxReadBytes: MAX_RUNTIME_FILE_BYTES,
  });
  const entries: Record<string, string> = {};
  let remaining = MAX_RUNTIME_TOTAL_BYTES;
  const read = async (file: string, maxBytes: number) => {
    const bytes = await boundary.read(file, {
      rejectSymlinks: true,
      singleLink: false,
      stable: true,
      maxBytes,
    });
    return {
      file,
      size: bytes.bytes.byteLength,
      digest: sha256Hex(bytes.bytes),
    };
  };
  for (let offset = 0; offset < files.length; offset += SMALL_RUNTIME_READ_CONCURRENCY) {
    const batch = files.slice(offset, offset + SMALL_RUNTIME_READ_CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(async (file) => {
        try {
          return await read(file, SMALL_RUNTIME_FILE_BYTES);
        } catch (error) {
          if (
            error instanceof Error &&
            'code' in error &&
            error.code === 'FILE_TOO_LARGE'
          )
            return { file, large: true };
          throw error;
        }
      }),
    );
    const large = results.flatMap((result, index) =>
      result.status === 'fulfilled' && 'large' in result.value ? [index] : [],
    );
    for (let start = 0; start < large.length; start += RUNTIME_READ_CONCURRENCY) {
      const indices = large.slice(start, start + RUNTIME_READ_CONCURRENCY);
      const retried = await Promise.allSettled(
        indices.map((index) => {
          const file = batch[index];
          if (file === undefined) throw new Error('Runtime read batch index unavailable');
          return read(file, MAX_RUNTIME_FILE_BYTES);
        }),
      );
      for (const [position, result] of retried.entries()) {
        const index = indices[position];
        if (index === undefined) throw new Error('Runtime read result index unavailable');
        results[index] = result;
      }
    }
    // Every sibling settles before refusal; input order decides the first error and budget.
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      if ('large' in result.value) throw new Error('Runtime large read did not settle');
      remaining -= result.value.size;
      if (remaining < 0) throw refused('Updater runtime byte budget exceeded');
      entries[result.value.file.replaceAll(path.sep, '/')] = result.value.digest;
    }
  }
  return canonicalDigest(entries);
}

/**
 * Digest of the supported updater code and bundled native payload; ordinary package
 * metadata is included.
 *
 * The bytes of a root are hashed once per process. Later calls re-observe the identity
 * of every covered entry (a stat walk, not a read) and answer from the first hash only
 * while that identity is unchanged, so a rewritten, added, removed or touched file is
 * hashed again. `hash` is the byte reader; it is a parameter so a test can count reads.
 */
export function createUpdaterRuntimeDigest(hash = hashRuntimeFiles) {
  const verified = new Map<string, { identity: string; digest: string }>();
  return async function digest(packageRoot: string): Promise<string> {
    const root = path.resolve(packageRoot);
    const startedMs = BigInt(Date.now());
    const tree = await observeRuntimeTree(root);
    const known = verified.get(root);
    if (known?.identity === tree.identity) return known.digest;
    const computed = await hash(root, tree.files);
    if ((await observeRuntimeTree(root)).identity !== tree.identity)
      throw refused('Updater runtime changed while it was being digested');
    if (startedMs - tree.newestChangeMs >= BigInt(IDENTITY_SETTLE_MS))
      verified.set(root, { identity: tree.identity, digest: computed });
    else verified.delete(root);
    return computed;
  };
}

const ownRuntimeDigest = createUpdaterRuntimeDigest();

export function consumerUpdaterRuntimeDigest(
  packageRoot = devkitPackageRoot,
): Promise<string> {
  return ownRuntimeDigest(packageRoot);
}

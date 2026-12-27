import { createHash } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  FileDigestNonRegularError,
  fileSha256WithStats,
} from '../../../src/file-sha256.ts';
import { isMissing, lstatOrNull, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { inspectEntriesWithPool } from './release-retention-pool.ts';

const MAX_DIRECTORY_DEPTH = 1_024;
const MAX_ENTRIES = 1_000_000;
const LOW_MEMORY_HOST_BYTES = 6 * 1024 * 1024 * 1024;

/**
 * Leaves read and hashed at once, bounded for background housekeeping memory and page-cache
 * pressure (especially on 4 GiB production hosts).
 */
export function releaseInventoryContentConcurrency(
  totalMemoryBytes: number = os.totalmem(),
): number {
  return totalMemoryBytes <= LOW_MEMORY_HOST_BYTES ? 4 : 8;
}

export const ReleaseRetentionInventoryFailureCodeSchema = z.enum([
  'root-ambiguous',
  'directory-depth-exceeded',
  'entry-limit-exceeded',
  'unsupported-inode',
  'byte-range-exceeded',
  'tree-changed-during-inventory',
]);

export const ReleaseTreeInventoryStatusSchema = z.enum(['measured', 'live-tree-churn']);

const ReleaseTreeInventorySchema = z.strictObject({
  schema: z.literal('release-tree-inventory/v1'),
  digest: Sha256HexSchema,
  /** Reclaimable bytes if this root alone is removed. */
  bytes: z.number().int().nonnegative(),
  logicalBytes: z.number().int().nonnegative(),
  exclusiveBytes: z.number().int().nonnegative(),
  sharedBytes: z.number().int().nonnegative(),
  entries: z.number().int().nonnegative().max(MAX_ENTRIES),
  status: ReleaseTreeInventoryStatusSchema,
});
export type ReleaseTreeInventory = z.infer<typeof ReleaseTreeInventorySchema>;

type ReleaseRetentionInventoryFailureCode = z.infer<
  typeof ReleaseRetentionInventoryFailureCodeSchema
>;

export class ReleaseRetentionInventoryError extends Error {
  readonly code: ReleaseRetentionInventoryFailureCode;

  constructor(code: ReleaseRetentionInventoryFailureCode, evidence: string) {
    super(`Release retention inventory ${code}: ${evidence}`);
    this.name = 'ReleaseRetentionInventoryError';
    this.code = code;
  }
}

export function releaseRetentionInventoryFailureCode(
  error: unknown,
): ReleaseRetentionInventoryFailureCode | null {
  return error instanceof ReleaseRetentionInventoryError ? error.code : null;
}

type Hardlink = { size: number; nlink: number; occurrences: number };

/**
 * Format one inventory entry in exact canonical JSON key order (`content`, `kind`, `mode`,
 * `path`, `size`), byte-for-byte identical to `canonicalJson(...)`.
 */
function formatCanonicalInventoryEntry(
  relativePath: string,
  kind: 'directory' | 'file' | 'symlink',
  mode: number,
  size: number,
  content: string | null,
): string {
  const modeBits = mode & 0o7777;
  if (kind === 'directory') {
    return `{"kind":"directory","mode":${modeBits},"path":${JSON.stringify(relativePath)}}\n`;
  }
  const contentPrefix = content === null ? '' : `"content":${JSON.stringify(content)},`;
  return `{${contentPrefix}"kind":"${kind}","mode":${modeBits},"path":${JSON.stringify(relativePath)},"size":${size}}\n`;
}

function compareDirentNames(left: Dirent, right: Dirent): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

function directoryEntriesChanged(
  before: readonly Dirent[],
  after: readonly string[],
): boolean {
  if (before.length !== after.length) return true;
  for (let index = 0; index < before.length; index += 1) {
    if (before[index]?.name !== after[index]) return true;
  }
  return false;
}

function isReplacedRegularFileError(error: unknown): boolean {
  if (error instanceof FileDigestNonRegularError) return true;
  const code = errnoCodeOf(error);
  return (
    code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO' || code === 'EOPNOTSUPP'
  );
}

/**
 * Measure a content-bound immutable release snapshot once.
 *
 * Paths are streamed into the root digest in canonical directory order. mtime
 * is deliberately absent from identity; file bytes, link targets, type, mode
 * and size are not. A second name for one inode contributes logical bytes but
 * not physical bytes. An inode linked outside this root is shared, so deleting
 * this root cannot claim those bytes as reclaimed capacity.
 */
export async function measureReleaseTree(
  root: string,
  mode: 'strict' | 'live-pinned' = 'strict',
  options: {
    assertContinue?: () => Promise<void>;
    batchEntries?: number;
    contentConcurrency?: number;
  } = {},
): Promise<ReleaseTreeInventory> {
  const contentConcurrency =
    options.contentConcurrency ?? releaseInventoryContentConcurrency();
  if (!Number.isInteger(contentConcurrency) || contentConcurrency < 1) {
    throw new Error('release-retention-inventory-concurrency-invalid');
  }
  const requestedRoot = path.resolve(root);
  /*
   * A root is measured under its canonical path, and only a root that *is* a
   * link is refused.
   *
   * This used to refuse any path that differed from its own `realpath`, which
   * reads as "no symlinks anywhere above me" — and on macOS that is every
   * temporary directory, because `/var` is itself a link to `/private/var`. So a
   * Darwin node refused to measure any release tree under `/var` or `/tmp`,
   * including the one its own tests build. What the check exists for is identity:
   * two names for one tree must not measure as two trees, and deleting this root
   * must not follow a link somewhere shared. Resolving the name answers both,
   * while a final component that is itself a symlink is genuinely ambiguous — it
   * names a link, not a tree — and stays refused.
   */
  const requestedMetadata = await lstatOrNull(requestedRoot);
  if (requestedMetadata?.isSymbolicLink()) {
    throw new ReleaseRetentionInventoryError('root-ambiguous', requestedRoot);
  }
  /* A root that is not there resolves to itself and fails the next read by name; any other failure stops here. */
  const resolvedRoot =
    (await orNullWhenAbsent(() => realpath(requestedRoot))) ?? requestedRoot;
  const identity = createHash('sha256');
  const hardlinks = new Map<string, Hardlink>();
  let logicalBytes = 0;
  let nonFileExclusiveBytes = 0;
  let physicalFileBytes = 0;
  let exclusiveFileBytes = 0;
  let entries = 0;
  const batchEntries = options.batchEntries ?? 128;
  if (!Number.isInteger(batchEntries) || batchEntries < 1) {
    throw new Error('release-retention-inventory-batch-invalid');
  }
  /*
   * A pinned root is allowed to move while it is measured.  A clean-looking
   * traversal cannot prove that it stayed still between individual syscalls:
   * a create/remove cycle may finish entirely between two directory reads.
   * Therefore the status describes the guarantee of the measurement, not
   * whether this particular traversal happened to catch one mutation.
   */
  let liveTreeChurn = mode === 'live-pinned';

  const changed = (target: string): void => {
    if (mode === 'strict') {
      throw new ReleaseRetentionInventoryError(
        'tree-changed-during-inventory',
        path.relative(resolvedRoot, target) || '.',
      );
    }
    liveTreeChurn = true;
  };

  const metadataOrChurn = async (
    target: string,
    rootRequired = false,
  ): Promise<Stats | null> =>
    lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (!isMissing(error) || rootRequired) throw error;
      changed(target);
      return null;
    });

  const addBytes = (value: number, target: string): void => {
    logicalBytes += value;
    if (!Number.isSafeInteger(logicalBytes)) {
      throw new ReleaseRetentionInventoryError(
        'byte-range-exceeded',
        path.relative(resolvedRoot, target) || '.',
      );
    }
  };

  const record = (
    target: string,
    metadata: Stats,
    kind: 'directory' | 'file' | 'symlink',
    content: string | null,
  ): void => {
    entries += 1;
    if (entries > MAX_ENTRIES) {
      throw new ReleaseRetentionInventoryError(
        'entry-limit-exceeded',
        path.relative(resolvedRoot, target) || '.',
      );
    }
    const relativePath = path.relative(resolvedRoot, target) || '.';
    identity.update(
      formatCanonicalInventoryEntry(
        relativePath,
        kind,
        metadata.mode,
        metadata.size,
        content,
      ),
    );
    if (kind === 'directory') return;
    addBytes(metadata.size, target);
    if (kind === 'symlink') {
      nonFileExclusiveBytes += metadata.size;
      return;
    }
    if (metadata.nlink === 1) {
      physicalFileBytes += metadata.size;
      exclusiveFileBytes += metadata.size;
      return;
    }
    const key = `${metadata.dev}:${metadata.ino}`;
    const previous = hardlinks.get(key);
    if (previous) {
      previous.occurrences += 1;
      return;
    }
    hardlinks.set(key, {
      size: metadata.size,
      nlink: metadata.nlink,
      occurrences: 1,
    });
  };

  const yieldPoint = async (): Promise<void> => {
    if (entries % batchEntries === 0) await options.assertContinue?.();
  };

  type InspectedEntry =
    | { kind: 'directory'; target: string; metadata: Stats }
    | { kind: 'file' | 'symlink'; target: string; metadata: Stats; content: string };

  const inspectRegularFile = async (
    target: string,
    knownBefore?: Stats,
  ): Promise<InspectedEntry | null> => {
    let content: string;
    let before: Stats;
    try {
      const hashed = await fileSha256WithStats(target, { sharedInode: true });
      content = hashed.sha256;
      before = knownBefore ?? hashed.metadata;
    } catch (error) {
      if (isMissing(error)) {
        changed(target);
        return null;
      }
      if (!knownBefore && isReplacedRegularFileError(error)) {
        changed(target);
        return inspectEntryByLstat(target);
      }
      throw error;
    }
    const after = await metadataOrChurn(target);
    if (!after) return null;
    if (
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeMs !== after.ctimeMs
    ) {
      changed(target);
    }
    return { kind: 'file', target, metadata: after, content };
  };

  /** One entry's metadata and content via `lstat`, checked against a second look for churn. */
  const inspectEntryByLstat = async (target: string): Promise<InspectedEntry | null> => {
    const before = await metadataOrChurn(target);
    if (!before) return null;
    if (before.isDirectory()) return { kind: 'directory', target, metadata: before };
    if (before.isFile()) return inspectRegularFile(target, before);
    if (before.isSymbolicLink()) {
      const link = await readlink(target).catch((error: NodeJS.ErrnoException) => {
        if (isMissing(error)) {
          changed(target);
          return null;
        }
        throw error;
      });
      if (link === null) return null;
      const after = await metadataOrChurn(target);
      if (!after) return null;
      if (
        !after.isSymbolicLink() ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.ctimeMs !== after.ctimeMs
      ) {
        changed(target);
      }
      return { kind: 'symlink', target, metadata: after, content: link };
    }
    throw new ReleaseRetentionInventoryError(
      'unsupported-inode',
      path.relative(resolvedRoot, target),
    );
  };

  const walkDirectory = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_DIRECTORY_DEPTH) {
      throw new ReleaseRetentionInventoryError(
        'directory-depth-exceeded',
        path.relative(resolvedRoot, directory) || '.',
      );
    }
    const beforeEntries = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (!isMissing(error) || directory === resolvedRoot) throw error;
        changed(directory);
        return null;
      },
    );
    if (!beforeEntries) return;
    beforeEntries.sort(compareDirentNames);
    /*
     * Leaves are read and hashed through a continuous bounded worker pool, then
     * recorded strictly in canonical order, so the identity digest is the one a
     * sequential walk writes without stalling behind the slowest file in a fixed chunk.
     */
    await inspectEntriesWithPool(
      beforeEntries,
      contentConcurrency,
      (dirent) => {
        const target = path.join(directory, dirent.name);
        return dirent.isFile() ? inspectRegularFile(target) : inspectEntryByLstat(target);
      },
      yieldPoint,
      async (entry, controls) => {
        if (entry === null) return;
        if (entry.kind === 'directory') {
          record(entry.target, entry.metadata, 'directory', null);
          controls.pause();
          try {
            await walkDirectory(entry.target, depth + 1);
          } finally {
            controls.resume();
          }
          return;
        }
        record(entry.target, entry.metadata, entry.kind, entry.content);
      },
    );
    const afterNames = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (!isMissing(error) || directory === resolvedRoot) throw error;
      changed(directory);
      return null;
    });
    if (!afterNames) return;
    afterNames.sort();
    if (directoryEntriesChanged(beforeEntries, afterNames)) changed(directory);
  };

  const rootMetadata = await lstat(resolvedRoot);
  if (!rootMetadata.isDirectory()) {
    throw new ReleaseRetentionInventoryError('root-ambiguous', resolvedRoot);
  }
  record(resolvedRoot, rootMetadata, 'directory', null);
  await options.assertContinue?.();
  await walkDirectory(resolvedRoot, 0);

  for (const value of hardlinks.values()) {
    physicalFileBytes += value.size;
    if (value.nlink === value.occurrences) exclusiveFileBytes += value.size;
  }
  const exclusiveBytes = exclusiveFileBytes + nonFileExclusiveBytes;
  const sharedBytes = physicalFileBytes - exclusiveFileBytes;
  return ReleaseTreeInventorySchema.parse({
    schema: 'release-tree-inventory/v1',
    digest: identity.digest('hex'),
    bytes: exclusiveBytes,
    logicalBytes,
    exclusiveBytes,
    sharedBytes,
    entries,
    status: liveTreeChurn ? 'live-tree-churn' : 'measured',
  });
}

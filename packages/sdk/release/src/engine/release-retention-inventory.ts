import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  canonicalJson,
  fileSha256,
  isMissing,
  lstatOrNull,
  orNullWhenAbsent,
  Sha256HexSchema,
} from '../../../src/index.ts';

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
      `${canonicalJson({
        path: relativePath,
        kind,
        mode: metadata.mode & 0o7777,
        ...(kind === 'directory' ? {} : { size: metadata.size }),
        ...(content === null ? {} : { content }),
      })}\n`,
    );
    if (kind === 'directory') return;
    addBytes(metadata.size, target);
    if (kind === 'symlink') {
      nonFileExclusiveBytes += metadata.size;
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

  /** One entry's metadata and content, checked against a second look for churn. */
  const inspectEntry = async (target: string): Promise<InspectedEntry | null> => {
    const before = await metadataOrChurn(target);
    if (!before) return null;
    if (before.isDirectory()) return { kind: 'directory', target, metadata: before };
    if (before.isFile()) {
      const content = await fileSha256(target, { sharedInode: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (isMissing(error)) {
            changed(target);
            return null;
          }
          throw error;
        },
      );
      if (content === null) return null;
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
    }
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
    const beforeNames = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (!isMissing(error) || directory === resolvedRoot) throw error;
      changed(directory);
      return null;
    });
    if (!beforeNames) return;
    beforeNames.sort();
    /*
     * Leaves are read and hashed a batch at a time, then recorded strictly in
     * canonical order, so the identity digest is the one a sequential walk
     * writes. One file at a time left the disk queue mostly empty: 79 thousand
     * entries took 66 s, and the same walk over a release root was most of the
     * minutes post-release housekeeping spent.
     */
    for (let start = 0; start < beforeNames.length; start += contentConcurrency) {
      /* Every entry settles first, so a refusal is the first one in canonical order,
       * not whichever read happened to fail soonest. */
      const settled = await Promise.allSettled(
        beforeNames
          .slice(start, start + contentConcurrency)
          .map((name) => inspectEntry(path.join(directory, name))),
      );
      for (const outcome of settled) {
        await yieldPoint();
        if (outcome.status === 'rejected') throw outcome.reason;
        const entry = outcome.value;
        if (entry === null) continue;
        if (entry.kind === 'directory') {
          record(entry.target, entry.metadata, 'directory', null);
          await walkDirectory(entry.target, depth + 1);
          continue;
        }
        record(entry.target, entry.metadata, entry.kind, entry.content);
      }
    }
    const afterNames = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (!isMissing(error) || directory === resolvedRoot) throw error;
      changed(directory);
      return null;
    });
    if (!afterNames) return;
    afterNames.sort();
    if (canonicalJson(beforeNames) !== canonicalJson(afterNames)) changed(directory);
  };

  const rootMetadata = await lstat(resolvedRoot);
  if (!rootMetadata.isDirectory()) {
    throw new ReleaseRetentionInventoryError('root-ambiguous', resolvedRoot);
  }
  record(resolvedRoot, rootMetadata, 'directory', null);
  await options.assertContinue?.();
  await walkDirectory(resolvedRoot, 0);

  let physicalFileBytes = 0;
  let exclusiveFileBytes = 0;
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

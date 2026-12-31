import type { Stats } from 'node:fs';

/** How strictly a read proves that it saw one version of a file. */
export interface FileSnapshotPolicy {
  /**
   * The file is a hard-linked store object: another process linking or re-moding it moves its
   * ctime without touching a byte, so only the size and mtime that a write moves are compared.
   */
  sharedInode?: boolean;
}

/**
 * A file of an installed package. Bun links it into its cache, so an install of another project at the same
 * moment moves its ctime.
 */
export const INSTALLED_PACKAGE_FILE: FileSnapshotPolicy = { sharedInode: true };

/**
 * Whether a descriptor's metadata after a read says the bytes may not be the ones read.
 * Self-contained: the owner bootstrap embeds it by source beside `readBoundedRegularBytes`.
 */
export function fileChangedDuringRead(
  before: Stats,
  after: Stats,
  policy: FileSnapshotPolicy = {},
): boolean {
  return (
    after.size !== before.size ||
    after.mtimeMs !== before.mtimeMs ||
    (!policy.sharedInode && after.ctimeMs !== before.ctimeMs)
  );
}

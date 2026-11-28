import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isMissing } from '../../../src/fs-presence.ts';

/**
 * What the review buffer holds, read from `.git/index` without git: for every entry its mode,
 * object id, merge stage, intent-to-add bit and path, and nothing else.
 *
 * The file also carries a stat cache (ctime, mtime, device, inode, size) and extensions such as the
 * cache tree and the untracked cache, which any `git status` may rewrite while the staged content
 * stays the same. A guard that compared the file's bytes therefore turned an IDE refreshing that
 * cache into "the review buffer was modified". The digest here changes only when what is staged
 * changes: an added, removed or restaged path, or a conflict stage.
 *
 * Read synchronously because the guard also judges from an `exit` handler. A split index keeps its
 * entries in a shared file this reader does not follow, so it is refused by name rather than
 * digested as empty.
 */
export function stagedContentDigest(indexBytes: Uint8Array, oidBytes: number): string {
  const view = new DataView(
    indexBytes.buffer,
    indexBytes.byteOffset,
    indexBytes.byteLength,
  );
  const text = new TextDecoder('utf-8', { fatal: true });
  if (text.decode(indexBytes.subarray(0, 4)) !== 'DIRC')
    throw new Error('local-check-index-unreadable: the index has no DIRC signature');
  const version = view.getUint32(4);
  if (version < 2 || version > 4)
    throw new Error(
      `local-check-index-unreadable: index version ${version} is not 2, 3 or 4`,
    );
  const count = view.getUint32(8);
  const digest = createHash('sha256');
  let offset = 12;
  let previousPath = '';
  for (let entry = 0; entry < count; entry += 1) {
    const start = offset;
    const mode = view.getUint32(start + 24);
    const oid = Buffer.from(
      indexBytes.subarray(start + 40, start + 40 + oidBytes),
    ).toString('hex');
    const flags = view.getUint16(start + 40 + oidBytes);
    let cursor = start + 40 + oidBytes + 2;
    let intentToAdd = false;
    if (version >= 3 && (flags & 0x4000) !== 0) {
      intentToAdd = (view.getUint16(cursor) & 0x2000) !== 0;
      cursor += 2;
    }
    let entryPath: string;
    if (version === 4) {
      let strip = 0;
      let byte: number;
      do {
        byte = indexBytes[cursor] ?? 0;
        cursor += 1;
        strip = (strip << 7) | (byte & 0x7f);
        if (byte & 0x80) strip += 1;
      } while (byte & 0x80);
      const end = indexBytes.indexOf(0, cursor);
      entryPath =
        previousPath.slice(0, previousPath.length - strip) +
        text.decode(indexBytes.subarray(cursor, end));
      offset = end + 1;
    } else {
      const end = indexBytes.indexOf(0, cursor);
      entryPath = text.decode(indexBytes.subarray(cursor, end));
      const length = end - start;
      offset = start + (Math.floor(length / 8) + 1) * 8;
    }
    previousPath = entryPath;
    const stage = (flags >> 12) & 0x3;
    digest.update(
      `${mode.toString(8)} ${oid} ${stage}${intentToAdd ? ' i' : ''}\t${entryPath}\n`,
    );
  }
  for (let cursor = offset; cursor + 8 <= indexBytes.byteLength - oidBytes; ) {
    const signature = text.decode(indexBytes.subarray(cursor, cursor + 4));
    if (signature === 'link')
      throw new Error(
        'local-check-index-split-unsupported: the index is split (core.splitIndex); its entries live in a shared index this guard does not read',
      );
    cursor += 8 + view.getUint32(cursor + 4);
  }
  return digest.digest('hex');
}

/** The digest of the index at `file`, or null when the repository has no index yet. */
export function readStagedContentDigest(file: string, oidBytes: number): string | null {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  return stagedContentDigest(bytes, oidBytes);
}

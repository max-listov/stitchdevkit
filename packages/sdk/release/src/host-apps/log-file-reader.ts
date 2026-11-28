import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import type { HostAppsFileCursor } from './log-cursors.ts';
import type { HostAppsReadOptions } from './read-options.ts';

type HostAppsFileLogRead =
  | { status: 'ok'; lines: string[]; cursor: HostAppsFileCursor }
  | { status: 'gap'; reason: 'source-rotated' | 'source-truncated' }
  | { status: 'unavailable' };
const MAX_BYTES = 1_048_576;

/** One bounded complete-line reader shared by declared runtime and manager log sources. */
export async function readHostAppsFileLog(input: {
  root: string;
  relativePath: string;
  lines: number;
  maxBytes?: number;
  cursor?: HostAppsFileCursor;
  options?: HostAppsReadOptions;
}): Promise<HostAppsFileLogRead> {
  input.options?.signal?.throwIfAborted();
  try {
    return await withAnchoredFilePath(
      input.root,
      input.relativePath,
      (file) => readLogFile(file, input),
      { allowLinkedRootAncestors: true },
    );
  } catch {
    input.options?.signal?.throwIfAborted();
    return { status: 'unavailable' };
  }
}

async function readLogFile(
  file: string,
  input: Parameters<typeof readHostAppsFileLog>[0],
): Promise<HostAppsFileLogRead> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) return { status: 'unavailable' };
    const cursor = input.cursor;
    if (cursor && (cursor.dev !== Number(stat.dev) || cursor.ino !== Number(stat.ino)))
      return { status: 'gap', reason: 'source-rotated' };
    if (cursor && cursor.offset > stat.size)
      return { status: 'gap', reason: 'source-truncated' };
    const anchor = async (offset: number) => {
      const length = Math.min(256, offset);
      const buffer = Buffer.alloc(length);
      const read = await handle.read(buffer, 0, length, offset - length);
      return sha256Hex(buffer.subarray(0, read.bytesRead));
    };
    if (cursor?.anchorSha256 && (await anchor(cursor.offset)) !== cursor.anchorSha256)
      return { status: 'gap', reason: 'source-truncated' };
    const maximum = Math.min(MAX_BYTES, Math.max(1, input.maxBytes ?? MAX_BYTES));
    const position = cursor ? cursor.offset : Math.max(0, stat.size - maximum);
    const length = Math.min(stat.size - position, maximum);
    const allocated = Buffer.alloc(length);
    const read = await handle.read(allocated, 0, length, position);
    input.options?.signal?.throwIfAborted();
    const buffer = allocated.subarray(0, read.bytesRead);
    const firstCompleteByte = !cursor && position > 0 ? buffer.indexOf(10) + 1 : 0;
    const newlineOffsets: number[] = [];
    for (let index = firstCompleteByte; index < buffer.length; index++)
      if (buffer[index] === 10) newlineOffsets.push(index + 1);
    if (length === maximum && !newlineOffsets.length) return { status: 'unavailable' };
    const selectedEnd = cursor
      ? (newlineOffsets[Math.min(input.lines, newlineOffsets.length) - 1] ?? 0)
      : (newlineOffsets.at(-1) ?? 0);
    const completeBytes = buffer.subarray(firstCompleteByte, selectedEnd);
    const values = completeBytes.toString('utf8').split('\n');
    values.pop();
    const offset = position + selectedEnd;
    const anchorSha256 = await anchor(offset);
    const after = await handle.stat();
    const current = await lstat(path.resolve(input.root, input.relativePath));
    if (
      after.nlink !== 1 ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      current.isSymbolicLink()
    )
      return { status: 'gap', reason: 'source-rotated' };
    if (after.size < stat.size) return { status: 'gap', reason: 'source-truncated' };
    return {
      status: 'ok',
      lines: cursor ? values : input.lines === 0 ? [] : values.slice(-input.lines),
      cursor: { dev: Number(stat.dev), ino: Number(stat.ino), offset, anchorSha256 },
    };
  } finally {
    await handle.close();
  }
}

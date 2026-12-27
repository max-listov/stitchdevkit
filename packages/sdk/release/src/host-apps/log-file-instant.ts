import type { FileHandle } from 'node:fs/promises';
import { extractLogLineTimestamp } from './log-query.ts';

const PROBE_BYTES = 65_536;

/**
 * Where a log file reaches an instant: the start of a line before which every line is older, near
 * enough to the instant that reading on from it meets the first line that is not.
 *
 * A log is written in time order, so the place is searched by halves and a file of any size costs a
 * few short reads. A stretch without one readable time counts as later than the instant, so the
 * answer can lie too early and never too late. A file without any time answers 0.
 */
export async function logFileOffsetAtInstant(
  handle: FileHandle,
  size: number,
  instantMs: number,
): Promise<number> {
  let older = 0;
  let later = size;
  while (later - older > PROBE_BYTES) {
    const middle = older + Math.floor((later - older) / 2);
    const line = await firstTimedLine(handle, middle);
    if (line !== null && line.ms < instantMs) older = line.offset;
    else later = middle;
  }
  return older;
}

/** The first whole line after `position` that carries a time, within one probe. */
async function firstTimedLine(
  handle: FileHandle,
  position: number,
): Promise<{ offset: number; ms: number } | null> {
  const allocated = Buffer.alloc(PROBE_BYTES);
  const { bytesRead } = await handle.read(allocated, 0, PROBE_BYTES, position);
  const buffer = allocated.subarray(0, bytesRead);
  let start = buffer.indexOf(10) + 1;
  while (start > 0) {
    const end = buffer.indexOf(10, start);
    if (end === -1) return null;
    const at = extractLogLineTimestamp(buffer.subarray(start, end).toString('utf8'));
    if (at !== null) return { offset: position + start, ms: Date.parse(at) };
    start = end + 1;
  }
  return null;
}

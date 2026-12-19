import { lstat, open, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { type NodeEventWriter, NodeEventWriterSchema } from './contract.ts';
import { NodeEventEpochSchema } from './cursor.ts';

const SEGMENT_FILE_PATTERN = /^seg-(\d{6})\.jsonl$/;

export const JournalMetaSchema = z.strictObject({
  schema: z.literal('node-events-meta/v1'),
  epoch: NodeEventEpochSchema,
  nextSequence: z.number().int().min(1),
  activeSegment: z.number().int().min(1),
  createdAt: UtcInstantSchema,
});
export type JournalMeta = z.infer<typeof JournalMetaSchema>;

interface SegmentInfo {
  readonly index: number;
  readonly file: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
}

export function segmentFileName(index: number): string {
  return `seg-${String(index).padStart(6, '0')}.jsonl`;
}

function parseSegmentIndex(name: string): number | null {
  const match = SEGMENT_FILE_PATTERN.exec(name);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

async function loadMetaIfExists(
  metaFile: string,
): Promise<
  | { status: 'ok'; meta: JournalMeta }
  | { status: 'missing' }
  | { status: 'corrupt'; detail: string }
> {
  try {
    const stats = await lstat(metaFile);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      return { status: 'corrupt', detail: 'meta.json is not a regular file' };
    }
    const raw = await readFile(metaFile, 'utf8');
    return { status: 'ok', meta: JournalMetaSchema.parse(JSON.parse(raw)) };
  } catch (error) {
    if (isMissing(error)) return { status: 'missing' };
    return {
      status: 'corrupt',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function listSegments(directory: string): Promise<SegmentInfo[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const items: SegmentInfo[] = [];
  for (const name of names) {
    const index = parseSegmentIndex(name);
    if (index === null) continue;
    const file = path.join(directory, name);
    const st = await lstat(file, { bigint: true });
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`segment ${name} is not a regular file`);
    }
    items.push({
      index,
      file,
      size: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
      dev: st.dev,
      ino: st.ino,
      mtimeNs: st.mtimeNs,
    });
  }
  return items.sort((left, right) => left.index - right.index);
}

/**
 * The events of one segment as last parsed, and the file they were parsed from. A segment only
 * grows by `appendFile` (`journal.ts`) and leaves by an unlink, so the same inode at the same size
 * and time holds the same events, and the same inode grown holds them followed by the new lines.
 * The read service answered every events poll by reading and validating the whole segment again,
 * three and a half megabytes and nine thousand records, a quarter of its time.
 */
interface ParsedSegment {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
  readonly events: readonly NodeEventWriter[];
}

const parsedSegments = new Map<string, ParsedSegment>();

type SegmentEvents =
  | { status: 'ok'; events: readonly NodeEventWriter[] }
  | { status: 'corrupt'; detail: string };

async function readSegmentEvents(segment: SegmentInfo): Promise<SegmentEvents> {
  const cached = parsedSegments.get(segment.file);
  const same =
    cached !== undefined && cached.dev === segment.dev && cached.ino === segment.ino;
  if (same && cached.size === segment.size && cached.mtimeNs === segment.mtimeNs)
    return { status: 'ok', events: cached.events };
  let from = same && cached.size < segment.size ? cached.size : 0;
  let text: string;
  try {
    const tail = from > 0 ? await readSegmentTail(segment.file, from) : null;
    if (tail === null) from = 0;
    text = tail ?? (await readFile(segment.file, 'utf8'));
  } catch (error) {
    return {
      status: 'corrupt',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const parsed = parseSegmentLines(path.basename(segment.file), text);
  if (parsed.status === 'corrupt') {
    parsedSegments.delete(segment.file);
    return parsed;
  }
  const events =
    from > 0 && cached ? [...cached.events, ...parsed.events] : parsed.events;
  parsedSegments.set(segment.file, {
    dev: segment.dev,
    ino: segment.ino,
    size: from + Buffer.byteLength(text),
    mtimeNs: segment.mtimeNs,
    events,
  });
  return { status: 'ok', events };
}

/**
 * The segment's bytes from `from` on, or `null` when the byte before them is not the end of the
 * line the last read ended on: a file that is not the one held is read whole again.
 */
async function readSegmentTail(file: string, from: number): Promise<string | null> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size < from) return null;
    const bytes = Buffer.alloc(size - from + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, from - 1);
    if (bytesRead === 0 || bytes[0] !== 0x0a) return null;
    return bytes.subarray(1, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

function parseSegmentLines(name: string, text: string): SegmentEvents {
  if (text.length > 0 && !text.endsWith('\n')) {
    return { status: 'corrupt', detail: `truncated segment ${name}` };
  }
  const events: NodeEventWriter[] = [];
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      return {
        status: 'corrupt',
        detail: `invalid JSON in ${name}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const parsed = NodeEventWriterSchema.safeParse(decoded);
    if (!parsed.success)
      return { status: 'corrupt', detail: `schema mismatch in ${name}` };
    events.push(parsed.data);
  }
  return { status: 'ok', events };
}

/** Drops what is held for segments of `directory` that it no longer lists. */
function forgetSegmentsOtherThan(
  directory: string,
  segments: readonly SegmentInfo[],
): void {
  const listed = new Set(segments.map((segment) => segment.file));
  const prefix = `${directory}${path.sep}`;
  for (const file of parsedSegments.keys())
    if (file.startsWith(prefix) && !listed.has(file)) parsedSegments.delete(file);
}

export async function readAllEventsFromDisk(
  directory: string,
  metaFile: string,
): Promise<
  | { status: 'ok'; meta: JournalMeta | null; events: NodeEventWriter[] }
  | { status: 'corrupt'; detail: string }
> {
  const metaResult = await loadMetaIfExists(metaFile);
  if (metaResult.status === 'corrupt') {
    return { status: 'corrupt', detail: metaResult.detail };
  }
  if (metaResult.status === 'missing') {
    return { status: 'ok', meta: null, events: [] };
  }
  let segments: SegmentInfo[];
  try {
    segments = await listSegments(directory);
  } catch (error) {
    return {
      status: 'corrupt',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const events: NodeEventWriter[] = [];
  for (const segment of segments) {
    const parsed = await readSegmentEvents(segment);
    if (parsed.status === 'corrupt') return parsed;
    for (const event of parsed.events) events.push(event);
  }
  forgetSegmentsOtherThan(directory, segments);
  return { status: 'ok', meta: metaResult.meta, events };
}

export async function pruneOldSegments(input: {
  directory: string;
  activeSegment: number;
  retentionMaxAgeMs: number;
  retentionMaxBytes: number;
  nowMs: number;
}): Promise<void> {
  const segments = await listSegments(input.directory);
  const cutoffMs = input.nowMs - input.retentionMaxAgeMs;
  let totalBytes = segments.reduce((sum, seg) => sum + seg.size, 0);
  for (const segment of segments) {
    if (segment.index >= input.activeSegment) continue;
    const expiredByAge = segment.mtimeMs < cutoffMs;
    const exceedsBytes = totalBytes > input.retentionMaxBytes;
    if (!expiredByAge && !exceedsBytes) continue;
    await rm(segment.file, { force: true });
    totalBytes -= segment.size;
  }
}

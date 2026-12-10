import { lstat, readdir, readFile, rm } from 'node:fs/promises';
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

export interface SegmentInfo {
  readonly index: number;
  readonly file: string;
  readonly size: number;
  readonly mtimeMs: number;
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

export async function loadMetaIfExists(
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

export async function listSegments(directory: string): Promise<SegmentInfo[]> {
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
    const st = await lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`segment ${name} is not a regular file`);
    }
    items.push({ index, file, size: st.size, mtimeMs: st.mtimeMs });
  }
  return items.sort((left, right) => left.index - right.index);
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
    let text: string;
    try {
      text = await readFile(segment.file, 'utf8');
    } catch (error) {
      return {
        status: 'corrupt',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    if (text.length > 0 && !text.endsWith('\n')) {
      return {
        status: 'corrupt',
        detail: `truncated segment ${path.basename(segment.file)}`,
      };
    }
    for (const line of text.split('\n')) {
      if (line.length === 0) continue;
      let decoded: unknown;
      try {
        decoded = JSON.parse(line);
      } catch (error) {
        return {
          status: 'corrupt',
          detail: `invalid JSON in ${path.basename(segment.file)}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const parsed = NodeEventWriterSchema.safeParse(decoded);
      if (!parsed.success) {
        return {
          status: 'corrupt',
          detail: `schema mismatch in ${path.basename(segment.file)}`,
        };
      }
      events.push(parsed.data);
    }
  }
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

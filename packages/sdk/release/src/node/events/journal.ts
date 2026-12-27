import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  MAX_NODE_EVENTS_LIMIT,
  MAX_NODE_EVENTS_WAIT_MS,
  NODE_EVENT_PAGE_SCHEMA_ID,
  NODE_EVENT_SCHEMA_ID,
  type NodeEventPageWriter,
  NodeEventPageWriterSchema,
  type NodeEventWriter,
  NodeEventWriterSchema,
} from './contract.ts';
import {
  formatNodeEventCursor,
  type NodeEventCursor,
  parseNodeEventCursor,
} from './cursor.ts';
import {
  type JournalMeta,
  JournalMetaSchema,
  pruneOldSegments,
  readAllEventsFromDisk,
  segmentFileName,
} from './journal-storage.ts';

const DEFAULT_EVENT_SEGMENT_MAX_BYTES = 4 * 1_048_576;
const DEFAULT_EVENT_RETENTION_MAX_BYTES = 64 * 1_048_576;
const DEFAULT_EVENT_RETENTION_MAX_AGE_MS = 7 * 86_400_000;

const NodeEventWatermarksSchema = z.strictObject({
  schema: z.literal('node-events-watermarks/v1'),
  failureSequence: z.number().int().nonnegative().default(0),
  /** The last record of the node's application control journal already indexed. */
  appsControlSequence: z.number().int().nonnegative().default(0),
  observationCursor: z.string().min(1).nullable().default(null),
  activeRunIds: z.array(z.string()).default([]),
  queuedRunIds: z.array(z.string()).default([]),
  /** Absent before the first queue read. Null means the read saw no arrivals. */
  runArrivalCursor: z.uuid().nullable().optional(),
  pausedUnits: z.array(z.string()).default([]),
  gateRecorded: z.record(z.string(), z.string()).default({}),
  /** The last record of this machine's publication journal already indexed. */
  publicationCursor: z.string().min(1).nullable().default(null),
  sectionRevisions: z.record(z.string(), z.string()).default({}),
  updatedAt: UtcInstantSchema,
});
export type NodeEventWatermarks = z.infer<typeof NodeEventWatermarksSchema>;

export type AppendNodeEventInput = Omit<NodeEventWriter, 'schema' | 'cursor'>;

interface NodeEventJournalOptions {
  readonly stateRoot: string;
  readonly segmentMaxBytes?: number;
  readonly retentionMaxBytes?: number;
  readonly retentionMaxAgeMs?: number;
  readonly now?: () => Date;
}

export interface NodeEventJournal {
  readonly directory: string;
  headCursor(): Promise<NodeEventCursor | null>;
  append(event: AppendNodeEventInput): Promise<NodeEventWriter>;
  read(input: {
    after?: NodeEventCursor | null;
    limit?: number;
    waitMs?: number;
    sections?: readonly string[];
    signal?: AbortSignal;
  }): Promise<NodeEventPageWriter>;
  readWatermarks(): Promise<NodeEventWatermarks>;
  writeWatermarks(watermarks: Omit<NodeEventWatermarks, 'schema'>): Promise<void>;
}

export function nodeEventsDirectory(stateRoot: string): string {
  return path.join(stateRoot, 'node-events');
}

function buildGapPage(input: {
  reason: 'retention' | 'epoch-changed' | 'journal-corrupt';
  oldest: NodeEventCursor | null;
  head: NodeEventCursor | null;
  detail: string;
}): NodeEventPageWriter {
  return NodeEventPageWriterSchema.parse({
    schema: NODE_EVENT_PAGE_SCHEMA_ID,
    status: 'gap',
    events: [],
    nextCursor: input.head,
    head: input.head,
    oldest: input.oldest,
    gap: {
      reason: input.reason,
      oldestAvailable: input.oldest,
      head: input.head,
      detail: input.detail.slice(0, 512),
    },
  });
}

async function readEventPageOnce(input: {
  directory: string;
  metaFile: string;
  after: NodeEventCursor | null;
  limit: number;
  sections?: readonly string[];
}): Promise<NodeEventPageWriter> {
  const loaded = await readAllEventsFromDisk(input.directory, input.metaFile);
  if (loaded.status === 'corrupt') {
    return buildGapPage({
      reason: 'journal-corrupt',
      oldest: null,
      head: null,
      detail: loaded.detail,
    });
  }
  const { meta, events } = loaded;
  const head =
    meta === null || meta.nextSequence <= 1
      ? null
      : formatNodeEventCursor(meta.epoch, meta.nextSequence - 1);
  const oldest = events[0]?.cursor ?? null;

  if (input.after !== null) {
    const parsedAfter = parseNodeEventCursor(input.after);
    if (parsedAfter === null) {
      return buildGapPage({
        reason: 'epoch-changed',
        oldest,
        head,
        detail: 'cursor format invalid',
      });
    }
    if (meta === null || parsedAfter.epoch !== meta.epoch) {
      return buildGapPage({
        reason: 'epoch-changed',
        oldest,
        head,
        detail: 'event journal epoch changed; refresh full snapshot',
      });
    }
    const headSeq = meta.nextSequence - 1;
    if (parsedAfter.sequence > headSeq) {
      return buildGapPage({
        reason: 'epoch-changed',
        oldest,
        head,
        detail: 'cursor sequence is ahead of journal head',
      });
    }
    const oldestSeq =
      oldest !== null ? (parseNodeEventCursor(oldest)?.sequence ?? 1) : headSeq + 1;
    if (events.length > 0 && parsedAfter.sequence < oldestSeq - 1) {
      return buildGapPage({
        reason: 'retention',
        oldest,
        head,
        detail: 'requested cursor fell behind retained event window',
      });
    }
    if (events.length === 0 && parsedAfter.sequence < headSeq) {
      return buildGapPage({
        reason: 'retention',
        oldest: null,
        head,
        detail: 'all events prior to head were pruned by retention',
      });
    }
  }

  const afterSeq =
    input.after === null ? 0 : (parseNodeEventCursor(input.after)?.sequence ?? 0);
  const sectionFilter =
    input.sections && input.sections.length > 0 ? new Set(input.sections) : null;

  const matched: NodeEventWriter[] = [];
  let lastSeenCursor: NodeEventCursor | null = input.after;
  for (const event of events) {
    const seq = parseNodeEventCursor(event.cursor)?.sequence ?? 0;
    if (seq <= afterSeq) continue;
    if (sectionFilter !== null && !sectionFilter.has(event.section)) {
      lastSeenCursor = event.cursor;
      continue;
    }
    matched.push(event);
    lastSeenCursor = event.cursor;
    if (matched.length >= input.limit) break;
  }

  return NodeEventPageWriterSchema.parse({
    schema: NODE_EVENT_PAGE_SCHEMA_ID,
    status: matched.length > 0 ? 'events' : 'idle',
    events: matched,
    nextCursor:
      matched.length > 0
        ? (matched.at(-1)?.cursor ?? lastSeenCursor)
        : (lastSeenCursor ?? head),
    head,
    oldest,
  });
}

/**
 * Segmented on-disk node event journal (`<stateRoot>/node-events/`).
 *
 * Single writer inside the resident read service: rolls 4 MiB segments, prunes past 7 days or
 * 64 MiB, generates a random 64-bit `epoch` per initialized directory, and wakes long-pollers on
 * `append()`.
 */
export function createNodeEventJournal(
  options: NodeEventJournalOptions,
): NodeEventJournal {
  const directory = nodeEventsDirectory(options.stateRoot);
  const metaFile = path.join(directory, 'meta.json');
  const watermarksFile = path.join(directory, 'watermarks.json');
  const segmentMaxBytes = options.segmentMaxBytes ?? DEFAULT_EVENT_SEGMENT_MAX_BYTES;
  const retentionMaxBytes =
    options.retentionMaxBytes ?? DEFAULT_EVENT_RETENTION_MAX_BYTES;
  const retentionMaxAgeMs =
    options.retentionMaxAgeMs ?? DEFAULT_EVENT_RETENTION_MAX_AGE_MS;
  const now = options.now ?? (() => new Date());

  const waiters = new Set<() => void>();
  let writeChain = Promise.resolve();

  const notifyWaiters = () => {
    for (const wake of [...waiters]) wake();
  };

  async function ensureDirectory(): Promise<void> {
    await mkdirExactMode(directory, { recursive: true, mode: 0o755 });
  }

  async function loadOrInitializeMeta(): Promise<JournalMeta> {
    try {
      const stats = await lstat(metaFile);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error('node-events-meta-not-regular');
      }
      const raw = await readFile(metaFile, 'utf8');
      return JournalMetaSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (!isMissing(error)) throw error;
      await ensureDirectory();
      const fresh: JournalMeta = {
        schema: 'node-events-meta/v1',
        epoch: randomBytes(8).toString('hex'),
        nextSequence: 1,
        activeSegment: 1,
        createdAt: now().toISOString(),
      };
      await writeFileAtomic(metaFile, `${JSON.stringify(fresh, null, 2)}\n`, {
        mode: 0o644,
      });
      return fresh;
    }
  }

  async function appendInternal(input: AppendNodeEventInput): Promise<NodeEventWriter> {
    const meta = await loadOrInitializeMeta();
    const sequence = meta.nextSequence;
    const cursor = formatNodeEventCursor(meta.epoch, sequence);
    const event = NodeEventWriterSchema.parse({
      schema: NODE_EVENT_SCHEMA_ID,
      cursor,
      ...input,
    });
    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line);
    let targetSegment = meta.activeSegment;
    const activePath = path.join(directory, segmentFileName(targetSegment));
    let currentSize = 0;
    try {
      currentSize = (await stat(activePath)).size;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (currentSize > 0 && currentSize + lineBytes > segmentMaxBytes) {
      targetSegment += 1;
    }
    await appendFile(path.join(directory, segmentFileName(targetSegment)), line, {
      mode: 0o644,
    });
    const nextMeta: JournalMeta = {
      ...meta,
      nextSequence: sequence + 1,
      activeSegment: targetSegment,
    };
    await writeFileAtomic(metaFile, `${JSON.stringify(nextMeta, null, 2)}\n`, {
      mode: 0o644,
    });
    await pruneOldSegments({
      directory,
      activeSegment: targetSegment,
      retentionMaxAgeMs,
      retentionMaxBytes,
      nowMs: now().getTime(),
    });
    notifyWaiters();
    return event;
  }

  function waitForUpdate(remainingMs: number, signal?: AbortSignal): Promise<void> {
    if (remainingMs <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        waiters.delete(finish);
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, remainingMs);
      timer.unref?.();
      waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  return {
    directory,
    async headCursor() {
      const meta = await loadOrInitializeMeta();
      return formatNodeEventCursor(meta.epoch, Math.max(0, meta.nextSequence - 1));
    },
    append(event) {
      const result = writeChain.then(() => appendInternal(event));
      // tolerates: failed append rejects its own caller while leaving the serialization chain usable for subsequent appends.
      writeChain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async read(input) {
      const after = input.after ?? null;
      const limit = Math.min(Math.max(1, input.limit ?? 100), MAX_NODE_EVENTS_LIMIT);
      const waitMs = Math.min(Math.max(0, input.waitMs ?? 0), MAX_NODE_EVENTS_WAIT_MS);
      const deadline = Date.now() + waitMs;
      while (true) {
        const page = await readEventPageOnce({
          directory,
          metaFile,
          after,
          limit,
          sections: input.sections,
        });
        if (page.status !== 'idle' || waitMs <= 0) return page;
        const remaining = deadline - Date.now();
        if (remaining <= 0 || input.signal?.aborted) return page;
        await waitForUpdate(remaining, input.signal);
      }
    },
    async readWatermarks() {
      try {
        // Synchronous: the indexer reads it every two seconds, and a pool round trip costs more.
        const raw = readFileSync(watermarksFile, 'utf8');
        return NodeEventWatermarksSchema.parse(JSON.parse(raw));
      } catch {
        // tolerates: missing or first-run watermarks.json initializes empty watermarks cleanly.
        return NodeEventWatermarksSchema.parse({
          schema: 'node-events-watermarks/v1',
          updatedAt: now().toISOString(),
        });
      }
    },
    async writeWatermarks(watermarks) {
      await ensureDirectory();
      const parsed = NodeEventWatermarksSchema.parse({
        schema: 'node-events-watermarks/v1',
        ...watermarks,
      });
      await writeFileAtomic(watermarksFile, `${JSON.stringify(parsed, null, 2)}\n`, {
        mode: 0o644,
      });
    },
  };
}

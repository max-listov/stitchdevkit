import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { BuildAdmissionContextSchema } from '../build/build-admission-contract.ts';
import { RELEASE_PROGRESS_TEXT_MAX } from '../progress/progress-contract.ts';
import {
  StageLogEntrySchema,
  StageStepRecordSchema,
} from '../release/log-artifact-contract.ts';

/**
 * What an operator watching a direct release is told about its progress.
 *
 * The attempt file holds only the current stage and is rewritten whole, so a
 * command shorter than one poll never appears in it. The attempt's stage log
 * is append-only, so the node reads it from a byte cursor the operator hands
 * back: no event is lost between polls and none is shown twice. Only the
 * engine's structural entries and the sentences it printed for the operator
 * travel — command output stays on the node.
 */
const StageProgressTypeSchema = z.enum([
  'stage-start',
  'stage-finish',
  'command-start',
  'command-finish',
  'failure',
  'step-start',
  'step-finish',
]);

/** Characters of one event's text: a command line or a failure, never its output. */
export const LAUNCHER_PROGRESS_TEXT_MAX = 160;

/** Events in one observation, which shares a 32 KiB reply with the launcher evidence. */
export const LAUNCHER_PROGRESS_MAX_EVENTS = 64;

/** Serialised progress budget inside one 32 KiB observation reply (leaves room for evidence and failureDetail). */
const PROGRESS_REPLY_MAX_BYTES = 20_480;

/** Log bytes one poll reads: four of the longest line the stage log writes. */
const PROGRESS_WINDOW_BYTES = 262_144;

const ProgressEntry = {
  at: UtcInstantSchema,
  stage: z.string().min(1).max(100).nullable(),
  text: z.string().max(LAUNCHER_PROGRESS_TEXT_MAX),
  /** A step that ran while a maintenance window held the service down. */
  outage: z.boolean().optional(),
  /** How a step ended. */
  outcome: z.enum(['passed', 'failed']).optional(),
};
const LauncherProgressEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...ProgressEntry,
    type: StageProgressTypeSchema,
    commandId: z.uuid().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().nullable().optional(),
  }),
  z.strictObject({
    ...ProgressEntry,
    type: z.literal('build-admission'),
    ...BuildAdmissionContextSchema.shape,
  }),
  /**
   * A sentence the engine printed on the node for whoever watches the release (a supervisor
   * handoff, an undeclared environment): bounded as the operator's stream bounds a line, so a
   * command it names to finish the work by hand still arrives whole.
   */
  z.strictObject({
    ...ProgressEntry,
    type: z.literal('said'),
    text: z.string().max(RELEASE_PROGRESS_TEXT_MAX),
  }),
]);
export type LauncherProgressEvent = z.infer<typeof LauncherProgressEventSchema>;

export const LauncherProgressSchema = z.strictObject({
  /** Byte offset after the last line this reply accounts for; the next poll starts here. */
  cursor: z.number().int().nonnegative(),
  events: z.array(LauncherProgressEventSchema).max(LAUNCHER_PROGRESS_MAX_EVENTS),
  /** Complete lines remain past the cursor: read again before judging the release. */
  more: z.boolean(),
  /** Lines past the previous cursor that were not stage log entries. */
  skippedLines: z.number().int().nonnegative(),
});
export type LauncherProgress = z.infer<typeof LauncherProgressSchema>;

export const LauncherProgressCursorSchema = z.coerce
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

function boundedText(text: string, max = LAUNCHER_PROGRESS_TEXT_MAX): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/** A step the engine named, out of the evidence it wrote; any other evidence stays on the node. */
function stepEvent(
  entry: z.infer<typeof StageLogEntrySchema>,
): LauncherProgressEvent | null {
  /* Evidence that is no step record stays evidence on the node. */
  const parsed = StageStepRecordSchema.safeParse(parseJsonOrNull(entry.text));
  if (!parsed.success) return null;
  const record = parsed.data;
  return {
    at: entry.timestamp,
    type: record.phase === 'start' ? 'step-start' : 'step-finish',
    stage: entry.stage === null ? null : entry.stage.slice(0, 100),
    text: boundedText(record.step),
    ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
    ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
    outage: record.outage,
  };
}

function progressEvent(line: string): LauncherProgressEvent | 'skipped' | null {
  let entry: z.infer<typeof StageLogEntrySchema>;
  try {
    entry = StageLogEntrySchema.parse(JSON.parse(line));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return 'skipped';
    throw error;
  }
  const location = {
    at: entry.timestamp,
    stage: entry.stage === null ? null : entry.stage.slice(0, 100),
    text: boundedText(entry.text),
  };
  if (entry.type === 'evidence') {
    if (entry.buildAdmission)
      return { ...location, type: 'build-admission', ...entry.buildAdmission };
    if (entry.said !== undefined)
      return {
        ...location,
        type: 'said',
        text: boundedText(entry.said, RELEASE_PROGRESS_TEXT_MAX),
      };
    return stepEvent(entry);
  }
  const type = StageProgressTypeSchema.safeParse(entry.type);
  if (!type.success) return null;
  return {
    ...location,
    type: type.data,
    ...(entry.commandId === undefined ? {} : { commandId: entry.commandId }),
    ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
    ...(entry.exitCode === undefined ? {} : { exitCode: entry.exitCode }),
  };
}

async function readWindow(file: string, from: number): Promise<Buffer | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (handle === null) return null;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error('launcher-progress-log-not-a-file');
    if (metadata.size < from) throw new Error('launcher-progress-cursor-past-log');
    const length = Math.min(PROGRESS_WINDOW_BYTES, metadata.size - from);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const result = await handle.read(buffer, read, length - read, from + read);
      if (result.bytesRead === 0) break;
      read += result.bytesRead;
    }
    return buffer.subarray(0, read);
  } finally {
    await handle.close();
  }
}

/**
 * The structural events of one attempt's stage log after `from`.
 *
 * Only whole lines count: the writer appends without a lock, so the last line
 * may still be arriving and is left for the next poll. A window with no line
 * end at all cannot happen with the writer's own bound; were it to, the window
 * is skipped and counted rather than read forever.
 */
export async function readLauncherProgress(
  logFile: string,
  from: number,
): Promise<LauncherProgress> {
  const window = await readWindow(logFile, from);
  if (window === null || window.length === 0)
    return { cursor: from, events: [], more: false, skippedLines: 0 };
  const events: LauncherProgressEvent[] = [];
  let cursor = from;
  let skippedLines = 0;
  let start = 0;
  let more = false;
  let eventBytes = 0;
  for (;;) {
    const end = window.indexOf(0x0a, start);
    if (end === -1) break;
    const event = progressEvent(window.subarray(start, end).toString('utf8'));
    if (event !== null && event !== 'skipped') {
      const size = Buffer.byteLength(JSON.stringify(event)) + 1;
      if (
        events.length === LAUNCHER_PROGRESS_MAX_EVENTS ||
        (events.length > 0 && eventBytes + size > PROGRESS_REPLY_MAX_BYTES)
      ) {
        more = true;
        break;
      }
      events.push(event);
      eventBytes += size;
    } else if (event === 'skipped') skippedLines += 1;
    start = end + 1;
    cursor = from + start;
  }
  const full = window.length === PROGRESS_WINDOW_BYTES;
  if (full && cursor === from)
    return { cursor: from + window.length, events, more: true, skippedLines: 1 };
  return { cursor, events, more: more || full, skippedLines };
}

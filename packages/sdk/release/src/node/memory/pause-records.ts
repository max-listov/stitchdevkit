import { rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ProcessInstanceSchema, probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import {
  BoundedFileReadError,
  readBoundedRegularBytes,
} from '../../../../src/bounded-file.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { lstatOrNull, orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import {
  type RunProgressKind,
  RunProgressKindSchema,
} from '../../../../src/run-progress-contract.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  type NodeMemoryPauseHistoryEntry,
  NodeMemoryPauseHistoryEntrySchema,
  type NodeMemoryPauseOutcome,
  tryAppendPauseHistory,
} from './pause-history.ts';

/** Subdirectory under `<records>` holding per-PID pause attribution sidecars (`context/<pid>.json`). */
export const PAUSE_CONTEXT_DIRECTORY = 'context';

const MAX_PAUSE_RECORD_BYTES = 256 * 1_024;
const MAX_PAUSE_CONTEXT_BYTES = 256 * 1_024;

/**
 * What a run or release paused, written before the first stop and marked returned after the stands
 * start again, one file per pausing process so concurrent runs never settle each other's. A process
 * that ended before its return ran leaves its file behind, and the next run or status starts those
 * stands.
 *
 * The return does not remove the record either: it marks it `returnedAt`, because PM2 answering a
 * start says nothing about the stand a second later. Whoever reads the records next removes it once
 * the stands stayed up, and starts once more a stand PM2 gave up on (`startedOnceMore`); one that
 * falls again is named and left.
 */
export const ReleaseMemoryPauseSchema = z.strictObject({
  schema: z.literal('release-memory-pause/v1'),
  pid: z.number().int().positive(),
  /** The pausing process as the kernel knows it, so a reused pid is not taken for it. */
  process: ProcessInstanceSchema,
  stands: z.array(z.string().min(1)).min(1),
  pausedAt: UtcInstantSchema,
  returnedAt: UtcInstantSchema.optional(),
  startedOnceMore: z.boolean().optional(),
});
export type ReleaseMemoryPause = z.infer<typeof ReleaseMemoryPauseSchema>;

/** Run identity metadata passed into stand pausing so observers can name who paused a stand. */
export interface ReleaseMemoryPauseRunContext {
  admissionId: string | null;
  label: string | null;
  project: string | null;
  kind: RunProgressKind | null;
}

const ReleaseMemoryPauseContextSchema = z.strictObject({
  schema: z.literal('release-memory-pause-context/v1'),
  pid: z.number().int().positive(),
  process: ProcessInstanceSchema,
  pausedAt: UtcInstantSchema,
  admissionId: z.uuid().nullable(),
  label: z.string().min(1).nullable(),
  project: z.string().min(1).nullable(),
  kind: RunProgressKindSchema.nullable(),
  reasons: z.record(z.string().min(1), z.string()),
});
export type ReleaseMemoryPauseContext = z.infer<typeof ReleaseMemoryPauseContextSchema>;

/** Typed failure thrown when `<pid>.json` cannot be read or fails regular-file/schema validation. */
export class PauseRecordReadError extends Error {
  constructor(
    readonly reason: 'records-unreadable' | 'record-invalid',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'PauseRecordReadError';
  }
}

/** Typed failure thrown when `context/<pid>.json` cannot be read or fails schema validation. */
export class PauseContextReadError extends Error {
  constructor(
    readonly reason: 'records-unreadable' | 'record-invalid',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'PauseContextReadError';
  }
}

function pauseContextFile(records: string, pid: number): string {
  return path.join(records, PAUSE_CONTEXT_DIRECTORY, `${pid}.json`);
}

function pauseContextMatches(
  context: ReleaseMemoryPauseContext,
  pause: ReleaseMemoryPause,
): boolean {
  return (
    context.pid === pause.pid &&
    context.pausedAt === pause.pausedAt &&
    context.process.platform === pause.process.platform &&
    context.process.bootId === pause.process.bootId &&
    context.process.namespace === pause.process.namespace &&
    context.process.startId === pause.process.startId
  );
}

/** Write the companion pause context sidecar atomically before writing `<pid>.json`. */
export async function writePauseContext(
  records: string,
  context: ReleaseMemoryPauseContext,
): Promise<void> {
  const mode = process.platform === 'linux' ? 0o2770 : 0o750;
  await mkdirExactMode(path.join(records, PAUSE_CONTEXT_DIRECTORY), {
    mode,
    recursive: true,
  });
  await writeFileAtomic(
    pauseContextFile(records, context.pid),
    `${JSON.stringify(ReleaseMemoryPauseContextSchema.parse(context))}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** Remove the companion pause context sidecar for `pid` when its `<pid>.json` is removed. */
export async function removePauseContext(records: string, pid: number): Promise<void> {
  await rm(pauseContextFile(records, pid), { force: true });
}

/**
 * Read and validate one context sidecar file at `file`.
 * Returns `null` when absent (including concurrent unlink); throws `PauseContextReadError` on
 * permission errors, non-regular files, oversized files, invalid UTF-8, or schema violations.
 */
export async function readPauseContextFileOrNull(
  file: string,
): Promise<ReleaseMemoryPauseContext | null> {
  let metadata: Awaited<ReturnType<typeof lstatOrNull>>;
  try {
    metadata = await lstatOrNull(file);
  } catch (cause) {
    throw new PauseContextReadError(
      'records-unreadable',
      `cannot inspect ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  if (metadata === null) return null;
  if (!metadata.isFile()) {
    throw new PauseContextReadError(
      'records-unreadable',
      `${file} is not a regular file`,
    );
  }
  let bytes: Buffer | null;
  try {
    bytes = await orNullWhenAbsent(() =>
      readBoundedRegularBytes(file, MAX_PAUSE_CONTEXT_BYTES, { sharedInode: true }),
    );
  } catch (cause) {
    if (cause instanceof BoundedFileReadError) {
      throw new PauseContextReadError('record-invalid', `${file}: ${cause.message}`, {
        cause,
      });
    }
    throw new PauseContextReadError(
      'records-unreadable',
      `${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  if (bytes === null) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return ReleaseMemoryPauseContextSchema.parse(JSON.parse(text));
  } catch (cause) {
    throw new PauseContextReadError(
      'record-invalid',
      `${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

/**
 * Read `<records>/context/<pid>.json` bound to `pause` by `(pid, process, pausedAt)`.
 * Missing or mismatched sidecars return `null`; permission errors, non-regular files and corrupt
 * JSON/schema throw `PauseContextReadError` so observers fail closed.
 */
export async function readPauseContext(
  records: string,
  pause: ReleaseMemoryPause,
): Promise<ReleaseMemoryPauseContext | null> {
  const parsed = await readPauseContextFileOrNull(pauseContextFile(records, pause.pid));
  if (parsed === null) return null;
  return pauseContextMatches(parsed, pause) ? parsed : null;
}

/** Assemble a validated pause history journal entry for a subset of stands from a pause record. */
export function buildPauseHistoryEntry(input: {
  pause: ReleaseMemoryPause;
  context: ReleaseMemoryPauseContext | null;
  stands: readonly string[];
  endedAt: string;
  interrupted: boolean;
  outcome: NodeMemoryPauseOutcome;
  detail: string | null;
}): NodeMemoryPauseHistoryEntry {
  return NodeMemoryPauseHistoryEntrySchema.parse({
    schema: 'release-memory-pause-history/v1',
    pid: input.pause.pid,
    admissionId: input.context?.admissionId ?? null,
    label: input.context?.label ?? null,
    project: input.context?.project ?? null,
    kind: input.context?.kind ?? null,
    stands: input.stands.map((name) => ({
      name,
      reason: input.context?.reasons[name] ?? null,
    })),
    pausedAt: input.pause.pausedAt,
    endedAt: input.endedAt,
    interrupted: input.interrupted,
    outcome: input.outcome,
    detail: input.detail,
  });
}

/** Minimal PM2 control surface needed to judge and restore paused stands. */
export interface PauseRecordPm2 {
  held(): Promise<string[] | null>;
  fallen(names: readonly string[]): Promise<string[] | null>;
  start(names: readonly string[]): Promise<void>;
}

/**
 * The paused stands PM2 still holds, and the ones it no longer does.
 *
 * A stand is paused by name, and while it is paused something else can delete that name from PM2:
 * a PM2 daemon restarted from an old dump forgets every app the dump does not list. A name PM2 no
 * longer holds has nothing to start; it is named, and its owner registers it again. PM2 that
 * cannot be read is asked to start them all, which is what it was asked before.
 */
export async function standsPm2Holds(
  control: Pick<PauseRecordPm2, 'held'>,
  names: readonly string[],
): Promise<{ present: string[]; gone: string[] }> {
  if (names.length === 0) return { present: [], gone: [] };
  const held = await control.held();
  if (held === null) return { present: [...names], gone: [] };
  return {
    present: names.filter((name) => held.includes(name)),
    gone: names.filter((name) => !held.includes(name)),
  };
}

export function describeGoneStands(gone: readonly string[]): string {
  return `→ release memory: ${gone.join(', ')} left PM2 while paused (no app of that name is registered now); nothing to start — their owner registers them again`;
}

export async function writePause(
  record: string,
  pause: ReleaseMemoryPause,
): Promise<void> {
  await writeFileAtomic(
    record,
    `${JSON.stringify(ReleaseMemoryPauseSchema.parse(pause))}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/**
 * Read one `<pid>.json` pause record, returning `null` when it vanished concurrently (`ENOENT`).
 * Non-regular, oversized, invalid UTF-8, or schema-invalid records fail closed with
 * `PauseRecordReadError('record-invalid', ...)`; permission and I/O failures fail with
 * `PauseRecordReadError('records-unreadable', ...)`.
 */
export async function readReleaseMemoryPauseOrNull(
  record: string,
): Promise<ReleaseMemoryPause | null> {
  const unreadable = (
    reason: 'records-unreadable' | 'record-invalid',
    detail: string,
    cause?: unknown,
  ) =>
    new PauseRecordReadError(
      reason,
      `release-memory-pause-unreadable: ${record} (${detail}); start the stands it names with pm2 and remove it`,
      cause === undefined ? undefined : { cause },
    );

  let metadata: Awaited<ReturnType<typeof lstatOrNull>>;
  try {
    metadata = await lstatOrNull(record);
  } catch (cause) {
    throw unreadable(
      'records-unreadable',
      cause instanceof Error ? cause.message : String(cause),
      cause,
    );
  }
  if (metadata === null) return null;
  if (!metadata.isFile()) {
    throw unreadable('record-invalid', 'not a regular file');
  }
  let bytes: Buffer | null;
  try {
    bytes = await orNullWhenAbsent(() =>
      readBoundedRegularBytes(record, MAX_PAUSE_RECORD_BYTES, { sharedInode: true }),
    );
  } catch (cause) {
    if (cause instanceof BoundedFileReadError) {
      throw unreadable('record-invalid', cause.message, cause);
    }
    throw unreadable(
      'records-unreadable',
      cause instanceof Error ? cause.message : String(cause),
      cause,
    );
  }
  if (bytes === null) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return ReleaseMemoryPauseSchema.parse(JSON.parse(text));
  } catch (cause) {
    throw unreadable(
      'record-invalid',
      cause instanceof Error ? cause.message : String(cause),
      cause,
    );
  }
}

export async function pausingProcess(
  pid: number,
  instance: z.infer<typeof ProcessInstanceSchema>,
): Promise<'running' | 'gone' | 'unknown'> {
  const owner = await probeProcessOwner(pid, instance);
  if (owner.identity === 'matched') return 'running';
  if (['pid-gone', 'reused-pid', 'different-boot'].includes(owner.identity))
    return 'gone';
  return 'unknown';
}

/**
 * Judge stands a run returned: remove the record when they stayed up, start once more the ones PM2
 * gave up on, and name the ones that fell after that. A return younger than `settleMs` and a PM2
 * that cannot be read are left for the next reader, and said: a record nobody has judged is not a
 * stand known to be up.
 */
export async function settleReturnedStands(input: {
  record: string;
  records?: string;
  pause: ReleaseMemoryPause;
  context?: ReleaseMemoryPauseContext | null;
  returnedAt: string;
  control: Pick<PauseRecordPm2, 'fallen' | 'start'>;
  report: (line: string) => void;
  now: number;
  settleMs: number;
}): Promise<string[]> {
  const stands = input.pause.stands.join(', ');
  if (input.now - Date.parse(input.returnedAt) < input.settleMs) {
    input.report(
      `→ release memory: ${stands} returned at ${input.returnedAt}, not judged yet (${input.settleMs / 1_000} s after a return)`,
    );
    return [];
  }
  const fallen = await input.control.fallen(input.pause.stands);
  if (fallen === null) {
    input.report(
      `→ release memory: ${stands} returned at ${input.returnedAt}, and PM2 cannot be read to judge them; the record is kept (${input.record})`,
    );
    return [];
  }
  const records = input.records ?? path.dirname(input.record);
  if (fallen.length === 0) {
    await rm(input.record, { force: true });
    await removePauseContext(records, input.pause.pid);
    return [];
  }
  const context =
    input.context !== undefined
      ? input.context
      : // tolerates: corrupt pause context sidecar must not block settling a returned stand.
        await readPauseContext(records, input.pause).catch(() => null);
  const nowIso = new Date(input.now).toISOString();
  if (input.pause.startedOnceMore) {
    await tryAppendPauseHistory(
      records,
      [
        buildPauseHistoryEntry({
          pause: input.pause,
          context,
          stands: fallen,
          endedAt: nowIso,
          interrupted: false,
          outcome: 'left-down',
          detail: 'fell-again-after-retry',
        }),
      ],
      input.report,
      { nowMs: input.now },
    );
    await rm(input.record, { force: true });
    await removePauseContext(records, input.pause.pid);
    input.report(
      `→ release memory: ${fallen.join(', ')} left down — a release returned them at ${input.pause.returnedAt}, they fell, and one more start did not keep them up; read their pm2 logs`,
    );
    return [];
  }
  try {
    await input.control.start(fallen);
  } catch (cause) {
    const causeMessage = cause instanceof Error ? cause.message : String(cause);
    await tryAppendPauseHistory(
      records,
      [
        buildPauseHistoryEntry({
          pause: input.pause,
          context,
          stands: fallen,
          endedAt: nowIso,
          interrupted: false,
          outcome: 'left-down',
          detail: `retry-start-failed: ${causeMessage}`,
        }),
      ],
      input.report,
      { nowMs: input.now },
    );
    await rm(input.record, { force: true });
    await removePauseContext(records, input.pause.pid);
    input.report(
      `→ release memory: ${fallen.join(', ')} left down — a release returned them at ${input.returnedAt}, they fell, and PM2 refused to start them once more (${causeMessage}); read their pm2 logs`,
    );
    return [];
  }
  await tryAppendPauseHistory(
    records,
    [
      buildPauseHistoryEntry({
        pause: input.pause,
        context,
        stands: fallen,
        endedAt: nowIso,
        interrupted: false,
        outcome: 'started-again',
        detail: null,
      }),
    ],
    input.report,
    { nowMs: input.now },
  );
  await writePause(input.record, {
    ...input.pause,
    stands: fallen,
    returnedAt: nowIso,
    startedOnceMore: true,
  });
  input.report(
    `→ release memory: started ${fallen.join(', ')} once more — returned by a release at ${input.returnedAt}, and PM2 did not keep them up`,
  );
  return fallen;
}

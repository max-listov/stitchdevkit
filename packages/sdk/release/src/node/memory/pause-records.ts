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
import type { ReleaseMemoryStandKind } from './systemd-stand-control.ts';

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
 * The return does not remove the record either: it marks it `returnedAt`, because a supervisor
 * answering a start says nothing about the stand a second later. Whoever reads the records next
 * removes it once the stands stayed up, and starts once more a stand the supervisor gave up on
 * (`startedOnceMore`); one that falls again is named and left.
 *
 * `standKinds` is omitted when every stand in `stands` is supervised by PM2 so older DevKit
 * binaries can read PM2-only records unchanged, and is recorded whenever at least one stand is
 * supervised by systemd.
 */
export const ReleaseMemoryPauseSchema = z
  .strictObject({
    schema: z.literal('release-memory-pause/v1'),
    pid: z.number().int().positive(),
    /** The pausing process as the kernel knows it, so a reused pid is not taken for it. */
    process: ProcessInstanceSchema,
    stands: z.array(z.string().min(1)).min(1),
    standKinds: z.record(z.string().min(1), z.enum(['pm2', 'systemd'])).optional(),
    pausedAt: UtcInstantSchema,
    returnedAt: UtcInstantSchema.optional(),
    startedOnceMore: z.boolean().optional(),
  })
  .superRefine((pause, context) => {
    if (pause.standKinds === undefined) return;
    const keys = Object.keys(pause.standKinds);
    if (keys.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['standKinds'],
        message: 'standKinds must not be empty when present',
      });
      return;
    }
    const standSet = new Set(pause.stands);
    for (const key of keys) {
      if (!standSet.has(key)) {
        context.addIssue({
          code: 'custom',
          path: ['standKinds', key],
          message: `${key} in standKinds is not listed in stands`,
        });
      }
    }
  });
export type ReleaseMemoryPause = z.infer<typeof ReleaseMemoryPauseSchema>;

/** Resolve a stand's supervisor from `standKinds`, defaulting historical records to `'pm2'`. */
export function standKindOf(
  standKinds: Readonly<Record<string, ReleaseMemoryStandKind>> | undefined,
  name: string,
): ReleaseMemoryStandKind {
  return standKinds?.[name] ?? 'pm2';
}

/**
 * Build `standKinds` for `stands`, omitting the field completely (`undefined`) when all stands
 * are PM2 so PM2-only pause records stay wire-compatible with older DevKit releases.
 */
export function buildStandKindsForStands(
  stands: readonly string[],
  kindsByName: Readonly<Record<string, ReleaseMemoryStandKind>> | undefined,
): Record<string, ReleaseMemoryStandKind> | undefined {
  if (kindsByName === undefined || stands.length === 0) return undefined;
  const hasSystemd = stands.some((name) => standKindOf(kindsByName, name) === 'systemd');
  if (!hasSystemd) return undefined;
  const narrowed: Record<string, ReleaseMemoryStandKind> = {};
  for (const name of stands) {
    narrowed[name] = standKindOf(kindsByName, name);
  }
  return narrowed;
}

/**
 * Narrow an existing pause record to a subset of `stands`, filtering `standKinds` to match and
 * dropping `standKinds` completely whenever all remaining stands are PM2.
 */
export function narrowPauseRecord(
  pause: ReleaseMemoryPause,
  stands: readonly string[],
  extra: { returnedAt?: string; startedOnceMore?: boolean } = {},
): ReleaseMemoryPause {
  const standKinds = buildStandKindsForStands(stands, pause.standKinds);
  const next: ReleaseMemoryPause = {
    schema: pause.schema,
    pid: pause.pid,
    process: pause.process,
    stands: [...stands],
    pausedAt: pause.pausedAt,
  };
  if (standKinds !== undefined) next.standKinds = standKinds;
  const returnedAt = extra.returnedAt ?? pause.returnedAt;
  if (returnedAt !== undefined) next.returnedAt = returnedAt;
  const startedOnceMore = extra.startedOnceMore ?? pause.startedOnceMore;
  if (startedOnceMore !== undefined) next.startedOnceMore = startedOnceMore;
  return next;
}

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

async function readValidatedJsonFileOrNull<T>(input: {
  file: string;
  maxBytes: number;
  schema: z.ZodType<T>;
  nonRegularReason: 'records-unreadable' | 'record-invalid';
  makeError: (
    reason: 'records-unreadable' | 'record-invalid',
    detail: string,
    cause?: unknown,
  ) => Error;
}): Promise<T | null> {
  let metadata: Awaited<ReturnType<typeof lstatOrNull>>;
  try {
    metadata = await lstatOrNull(input.file);
  } catch (cause) {
    throw input.makeError(
      'records-unreadable',
      cause instanceof Error ? cause.message : String(cause),
      cause,
    );
  }
  if (metadata === null) return null;
  if (!metadata.isFile()) {
    throw input.makeError(input.nonRegularReason, 'not a regular file');
  }
  let bytes: Buffer | null;
  try {
    bytes = await orNullWhenAbsent(() =>
      readBoundedRegularBytes(input.file, input.maxBytes, { sharedInode: true }),
    );
  } catch (cause) {
    if (cause instanceof BoundedFileReadError) {
      throw input.makeError('record-invalid', cause.message, cause);
    }
    throw input.makeError(
      'records-unreadable',
      cause instanceof Error ? cause.message : String(cause),
      cause,
    );
  }
  if (bytes === null) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return input.schema.parse(JSON.parse(text));
  } catch (cause) {
    throw input.makeError(
      'record-invalid',
      cause instanceof Error ? cause.message : String(cause),
      cause,
    );
  }
}

/**
 * Read and validate one context sidecar file at `file`.
 * Returns `null` when absent (including concurrent unlink); throws `PauseContextReadError` on
 * permission errors, non-regular files, oversized files, invalid UTF-8, or schema violations.
 */
export async function readPauseContextFileOrNull(
  file: string,
): Promise<ReleaseMemoryPauseContext | null> {
  return await readValidatedJsonFileOrNull({
    file,
    maxBytes: MAX_PAUSE_CONTEXT_BYTES,
    schema: ReleaseMemoryPauseContextSchema,
    nonRegularReason: 'records-unreadable',
    makeError: (reason, detail, cause) =>
      new PauseContextReadError(
        reason,
        `${file}: ${detail}`,
        cause === undefined ? undefined : { cause },
      ),
  });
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
  return await readValidatedJsonFileOrNull({
    file: record,
    maxBytes: MAX_PAUSE_RECORD_BYTES,
    schema: ReleaseMemoryPauseSchema,
    nonRegularReason: 'record-invalid',
    makeError: (reason, detail, cause) =>
      new PauseRecordReadError(
        reason,
        `release-memory-pause-unreadable: ${record} (${detail}); start the stands it names with pm2/systemctl and remove it`,
        cause === undefined ? undefined : { cause },
      ),
  });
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

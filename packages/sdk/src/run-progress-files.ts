import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { type ProcessInstance, probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import type { Actor } from './actor.ts';
import { BoundedFileReadError, readBoundedRegularBytes } from './bounded-file.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { isMissing, lstatOrNull, orNullWhenAbsent } from './fs-presence.ts';
import {
  computeRunHistoryKey,
  type NodeRunProgress,
  NodeRunProgressSchema,
  RUN_PROGRESS_ACTOR_SCHEMA,
  RUN_PROGRESS_RETENTION_MS,
  RunProgressActorFileSchema,
  type RunProgressFile,
  RunProgressFileSchema,
  type RunProgressHistoryFile,
  RunProgressHistoryFileSchema,
  type RunProgressUnavailableReason,
  type RunProgressVisibility,
  StrictRunProgressActorFileSchema,
} from './run-progress-contract.ts';

const MAX_PROGRESS_FILE_BYTES = 1_048_576;
const MAX_RETAINED_COMPLETED = 64;
const HISTORY_DIRECTORY = 'history';
const ACTORS_DIRECTORY = '.actors';
/*
 * Every DevKit on the node reads the progress folder strictly, and one that does not know the kind
 * `wait` would refuse the whole folder. It passes over names that begin with a dot.
 */
const WAITS_DIRECTORY = '.waits';
const UUID_SCHEMA = z.uuid();

/**
 * Typed failure thrown by the strict progress reader so `readNodeRunProgress()` can classify
 * unreadable storage, malformed records and unavailable process probes without string matching.
 */
export class RunProgressReadError extends Error {
  constructor(
    readonly reason: RunProgressUnavailableReason,
    readonly detail: string,
    cause?: unknown,
  ) {
    super(`${reason}: ${detail}`, { cause });
    this.name = 'RunProgressReadError';
  }
}

export function runProgressModes(visibility: RunProgressVisibility): {
  directory: number;
  file: number;
} {
  if (visibility === 'group') {
    return {
      directory: process.platform === 'linux' ? 0o2770 : 0o770,
      file: 0o640,
    };
  }
  return { directory: 0o700, file: 0o600 };
}

function runProgressFilePath(root: string, id: string): string {
  return path.join(root, `${UUID_SCHEMA.parse(id)}.json`);
}

function runWaitsDirectory(root: string): string {
  return path.join(root, WAITS_DIRECTORY);
}

function runProgressActorsDirectory(root: string): string {
  return path.join(root, ACTORS_DIRECTORY);
}

function runProgressActorFilePath(root: string, id: string): string {
  return path.join(runProgressActorsDirectory(root), `${UUID_SCHEMA.parse(id)}.json`);
}

function runProgressHistoryDirectory(root: string): string {
  return path.join(root, HISTORY_DIRECTORY);
}

function runProgressHistoryFilePath(
  root: string,
  project: string,
  planDigest: string,
): string {
  return path.join(
    runProgressHistoryDirectory(root),
    `${computeRunHistoryKey(project, planDigest)}.json`,
  );
}

export async function writeRunProgressFile(
  root: string,
  record: RunProgressFile,
  visibility: RunProgressVisibility,
): Promise<void> {
  /*
   * Keep `<id>.json` strictly free of the `actor` key on disk: older DevKit versions on the same
   * node validate `<id>.json` with a strict `run-progress/v1` schema and fail with `record-invalid`
   * on unknown keys. Structured actors live in `.actors/<id>.json` (`run-progress-actor/v1`),
   * which older readers skip because the directory starts with `.`.
   */
  const { actor: _omittedActor, ...diskProgress } = record.progress;
  /* No older reader opens a wait, so its actor stays in its record. */
  const isWait = record.progress.kind === 'wait';
  const validated = RunProgressFileSchema.parse({
    ...record,
    progress: isWait ? record.progress : diskProgress,
  });
  const directory = isWait ? runWaitsDirectory(root) : root;
  const modes = runProgressModes(visibility);
  await mkdirExactMode(directory, { mode: modes.directory, recursive: true });
  await writeFileAtomic(
    runProgressFilePath(directory, validated.progress.id),
    `${JSON.stringify(validated, null, 2)}\n`,
    { mode: modes.file, durability: 'none' },
  );
}

/** Put the actor of a run back beside its record when it is not there. */
export async function restoreRunProgressActor(
  root: string,
  id: string,
  actor: Actor,
  visibility: RunProgressVisibility,
): Promise<void> {
  if ((await lstatOrNull(runProgressActorFilePath(root, id))) === null)
    await writeRunProgressActorFile(root, id, actor, visibility);
}

/**
 * Persist structured actor metadata for a run in `<root>/.actors/<id>.json` (`run-progress-actor/v1`).
 * `{ kind: 'unknown' }` is written too: nobody could say who started the run, which is not the same as a
 * run whose file is not there.
 */
export async function writeRunProgressActorFile(
  root: string,
  id: string,
  actor: Actor,
  visibility: RunProgressVisibility,
): Promise<void> {
  const validated = StrictRunProgressActorFileSchema.parse({
    schema: RUN_PROGRESS_ACTOR_SCHEMA,
    id,
    actor,
  });
  const modes = runProgressModes(visibility);
  const file = runProgressActorFilePath(root, validated.id);
  await mkdirExactMode(path.dirname(file), { mode: modes.directory, recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: modes.file,
    durability: 'none',
  });
}

export async function readRunProgressHistory(
  root: string,
  project: string,
  planDigest: string,
): Promise<RunProgressHistoryFile | null> {
  const file = runProgressHistoryFilePath(root, project, planDigest);
  const bytes = await orNullWhenAbsent(() =>
    readBoundedRegularBytes(file, MAX_PROGRESS_FILE_BYTES, { sharedInode: true }),
  );
  if (bytes === null) return null;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = RunProgressHistoryFileSchema.parse(JSON.parse(text));
  if (parsed.project !== project || parsed.planDigest !== planDigest) {
    throw new Error(`run-progress history key mismatch in ${file}`);
  }
  return parsed;
}

export async function readAllRunProgressHistory(
  root: string,
): Promise<RunProgressHistoryFile[]> {
  const historyDir = runProgressHistoryDirectory(root);
  let names: string[];
  try {
    names = (await orNullWhenAbsent(() => readdir(historyDir))) ?? [];
  } catch {
    // tolerates: optional run-progress history directory may be absent or unreadable; callers treat history as unavailable.
    return [];
  }
  const entries: RunProgressHistoryFile[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(historyDir, name);
    try {
      const bytes = await orNullWhenAbsent(() =>
        readBoundedRegularBytes(file, MAX_PROGRESS_FILE_BYTES, { sharedInode: true }),
      );
      if (bytes === null) continue;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const parsed = RunProgressHistoryFileSchema.safeParse(JSON.parse(text));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // tolerates: corrupt or unreadable run-progress history file is skipped; callers treat missing ETA as unknown.
    }
  }
  return entries;
}

export async function writeRunProgressHistory(
  root: string,
  record: RunProgressHistoryFile,
  visibility: RunProgressVisibility,
): Promise<void> {
  const validated = RunProgressHistoryFileSchema.parse(record);
  const modes = runProgressModes(visibility);
  const file = runProgressHistoryFilePath(root, validated.project, validated.planDigest);
  await mkdirExactMode(path.dirname(file), { mode: modes.directory, recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: modes.file,
    durability: 'none',
  });
}

function processKey(pid: number, instance: ProcessInstance): string {
  return JSON.stringify([
    pid,
    instance.platform,
    instance.bootId,
    instance.namespace,
    instance.startId,
  ]);
}

async function probeOwnerStatus(
  probe: typeof probeProcessOwner,
  pid: number,
  instance: ProcessInstance,
): Promise<'live' | 'gone' | 'unknown'> {
  const answer = await probe(pid, instance).catch((cause: unknown) => {
    throw new RunProgressReadError(
      'process-unavailable',
      `cannot verify process ${pid}`,
      cause,
    );
  });
  if (answer.liveness === 'gone') return 'gone';
  return answer.liveness === 'alive' && answer.identity === 'matched'
    ? 'live'
    : 'unknown';
}

function recordTerminalMs(progress: NodeRunProgress): number {
  return Date.parse(progress.finishedAt ?? progress.updatedAt);
}

async function readSingleProgressFile(
  file: string,
  expectedId: string,
): Promise<RunProgressFile | null> {
  const metadata = await lstatOrNull(file);
  if (metadata === null) return null;
  if (!metadata.isFile()) {
    throw new RunProgressReadError(
      'store-unreadable',
      `${path.basename(file)} is not a regular file`,
    );
  }
  let bytes: Buffer | null;
  try {
    /*
     * Progress files are replaced atomically via `writeFileAtomic` (`rename()`). Unlinking the
     * previous directory entry while a reader holds an open descriptor bumps the inode's `ctime`
     * without mutating a single byte, so `sharedInode: true` checks size and `mtime` only.
     */
    bytes = await orNullWhenAbsent(() =>
      readBoundedRegularBytes(file, MAX_PROGRESS_FILE_BYTES, { sharedInode: true }),
    );
  } catch (cause) {
    if (cause instanceof BoundedFileReadError) {
      throw new RunProgressReadError(
        'record-invalid',
        `${path.basename(file)}: ${cause.message}`,
        cause,
      );
    }
    throw new RunProgressReadError(
      'store-unreadable',
      `${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
  if (bytes === null) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const record = RunProgressFileSchema.parse(JSON.parse(text));
    if (record.progress.id !== expectedId) {
      throw new Error(
        `record id ${record.progress.id} does not match filename ${expectedId}.json`,
      );
    }
    return record;
  } catch (cause) {
    throw new RunProgressReadError(
      'record-invalid',
      `${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
}

/**
 * The record of the plan a run followed, `null` when it declared none. The plan of a run started inside
 * another one has an id of its own and names the place, or the named run, it was followed in.
 */
export async function findRunProgress(
  root: string,
  run: { id: string; parentId: string | null },
): Promise<NodeRunProgress | null> {
  const own = await readSingleProgressFile(runProgressFilePath(root, run.id), run.id);
  if (own !== null) return own.progress;
  if (run.parentId === null) return null;
  for (const name of (await orNullWhenAbsent(() => readdir(root))) ?? []) {
    const id = name.slice(0, -'.json'.length);
    if (!UUID_SCHEMA.safeParse(id).success) continue;
    const progress = (await readSingleProgressFile(path.join(root, name), id))?.progress;
    if (
      progress?.parentId === run.parentId &&
      (progress.admissionId === run.id || progress.namedRunId === run.id)
    )
      return progress;
  }
  return null;
}

async function readSingleProgressActorFile(
  root: string,
  expectedId: string,
): Promise<Actor | null> {
  const file = runProgressActorFilePath(root, expectedId);
  const metadata = await lstatOrNull(file);
  if (metadata === null) return null;
  if (!metadata.isFile()) {
    throw new RunProgressReadError(
      'store-unreadable',
      `${ACTORS_DIRECTORY}/${path.basename(file)} is not a regular file`,
    );
  }
  let bytes: Buffer | null;
  try {
    bytes = await orNullWhenAbsent(() =>
      readBoundedRegularBytes(file, MAX_PROGRESS_FILE_BYTES, { sharedInode: true }),
    );
  } catch (cause) {
    if (cause instanceof BoundedFileReadError) {
      throw new RunProgressReadError(
        'record-invalid',
        `${ACTORS_DIRECTORY}/${path.basename(file)}: ${cause.message}`,
        cause,
      );
    }
    throw new RunProgressReadError(
      'store-unreadable',
      `${ACTORS_DIRECTORY}/${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
  if (bytes === null) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const record = RunProgressActorFileSchema.parse(JSON.parse(text));
    if (record.id !== expectedId) {
      throw new Error(
        `actor sidecar id ${record.id} does not match filename ${expectedId}.json`,
      );
    }
    return record.actor;
  } catch (cause) {
    throw new RunProgressReadError(
      'record-invalid',
      `${ACTORS_DIRECTORY}/${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
}

/**
 * Strictly read all live and within-retention finished run progress records from `root`.
 * Missing `root` is empty; an unreadable directory, broken JSON or schema violation throws
 * `RunProgressReadError` so callers never turn corruption into an empty list.
 */
export async function readRunProgressFiles(
  root: string,
  options: RunProgressReadOptions = {},
): Promise<NodeRunProgress[]> {
  const runs = [
    ...(await readRunProgressDirectory(root, options)),
    ...(await readRunProgressDirectory(runWaitsDirectory(root), options)),
  ];
  return runs.sort(
    (left, right) =>
      left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id),
  );
}

interface RunProgressReadOptions {
  now?: () => Date;
  retentionMs?: number;
  probeOwner?: typeof probeProcessOwner;
}

async function readRunProgressDirectory(
  root: string,
  options: RunProgressReadOptions,
): Promise<NodeRunProgress[]> {
  let metadata: Awaited<ReturnType<typeof lstatOrNull>>;
  try {
    metadata = await lstatOrNull(root);
  } catch (cause) {
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot inspect ${root}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
  if (metadata === null) return [];
  if (!metadata.isDirectory()) {
    throw new RunProgressReadError('store-unreadable', `${root} is not a directory`);
  }
  let names: string[];
  try {
    names = await readdir(root);
  } catch (cause) {
    if (isMissing(cause)) return [];
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot list ${root}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }

  const nowMs = (options.now ?? (() => new Date()))().getTime();
  const retentionMs = options.retentionMs ?? RUN_PROGRESS_RETENTION_MS;
  const probe = options.probeOwner ?? probeProcessOwner;
  const probeCache = new Map<string, Promise<'live' | 'gone' | 'unknown'>>();
  const runs: NodeRunProgress[] = [];

  for (const name of names) {
    if (name === HISTORY_DIRECTORY || name.startsWith('.')) continue;
    if (!name.endsWith('.json')) {
      throw new RunProgressReadError(
        'record-invalid',
        `unexpected progress entry: ${name}`,
      );
    }
    const id = name.slice(0, -'.json'.length);
    if (!UUID_SCHEMA.safeParse(id).success) {
      throw new RunProgressReadError(
        'record-invalid',
        `progress filename is not a UUID: ${name}`,
      );
    }
    const record = await readSingleProgressFile(path.join(root, name), id);
    if (record === null) continue;
    let progress = record.progress;
    if (progress.status === 'running') {
      const key = processKey(progress.pid, record.process);
      const pending =
        probeCache.get(key) ?? probeOwnerStatus(probe, progress.pid, record.process);
      probeCache.set(key, pending);
      const owner = await pending;
      if (owner === 'unknown') {
        throw new RunProgressReadError(
          'process-unavailable',
          `owner process ${progress.pid} for run ${progress.id} is unverifiable`,
        );
      }
      if (owner === 'gone') {
        progress = NodeRunProgressSchema.parse({
          ...progress,
          status: 'aborted',
          currentStep: null,
        });
      }
    }
    if (progress.status !== 'running') {
      const ageMs = nowMs - recordTerminalMs(progress);
      if (ageMs > retentionMs) continue;
    }
    const sidecarActor = await readSingleProgressActorFile(root, id);
    if (sidecarActor !== null) {
      progress = NodeRunProgressSchema.parse({
        ...progress,
        actor: sidecarActor,
      });
    }
    runs.push(progress);
  }

  return runs;
}

/**
 * Best-effort sweep of expired completed/aborted progress files run by writers when opening a
 * new run. Never removes live runs or unreadable/corrupt files (those belong to the reader).
 */
export async function sweepExpiredRunProgress(
  root: string,
  options: RunProgressReadOptions = {},
): Promise<void> {
  await sweepRunProgressDirectory(root, options);
  await sweepRunProgressDirectory(runWaitsDirectory(root), options);
}

async function sweepRunProgressDirectory(
  root: string,
  options: RunProgressReadOptions,
): Promise<void> {
  const metadata = await lstatOrNull(root);
  if (metadata === null || !metadata.isDirectory()) return;
  const names = await readdir(root).catch((cause: unknown) => {
    if (isMissing(cause)) return [];
    throw cause;
  });
  const nowMs = (options.now ?? (() => new Date()))().getTime();
  const retentionMs = options.retentionMs ?? RUN_PROGRESS_RETENTION_MS;
  const probe = options.probeOwner ?? probeProcessOwner;
  const retainedCompleted: Array<{ id: string; file: string; finishedMs: number }> = [];
  const removeActorSidecar = (id: string) =>
    orNullWhenAbsent(() => unlink(runProgressActorFilePath(root, id)));

  for (const name of names) {
    if (name === HISTORY_DIRECTORY || name.startsWith('.') || !name.endsWith('.json'))
      continue;
    const id = name.slice(0, -'.json'.length);
    if (!UUID_SCHEMA.safeParse(id).success) continue;
    const file = path.join(root, name);
    // tolerates: corrupt or unreadable progress files stay on disk so the reader surfaces them as unavailable rather than sweeping them away.
    const record = await readSingleProgressFile(file, id).catch(() => null);
    if (record === null) continue;
    if (record.progress.status === 'running') {
      if (nowMs - Date.parse(record.progress.updatedAt) <= retentionMs) continue;
      // tolerates: an unverifiable process keeps its record until the probe answers gone.
      const owner: 'live' | 'gone' | 'unknown' = await probeOwnerStatus(
        probe,
        record.progress.pid,
        record.process,
      ).catch((): 'unknown' => 'unknown');
      if (owner === 'gone') {
        await orNullWhenAbsent(() => unlink(file));
        await removeActorSidecar(id);
      }
      continue;
    }
    const finishedMs = recordTerminalMs(record.progress);
    if (nowMs - finishedMs > retentionMs) {
      await orNullWhenAbsent(() => unlink(file));
      await removeActorSidecar(id);
    } else {
      retainedCompleted.push({ id, file, finishedMs });
    }
  }

  if (retainedCompleted.length > MAX_RETAINED_COMPLETED) {
    retainedCompleted.sort((left, right) => left.finishedMs - right.finishedMs);
    const excess = retainedCompleted.slice(
      0,
      retainedCompleted.length - MAX_RETAINED_COMPLETED,
    );
    for (const entry of excess) {
      await orNullWhenAbsent(() => unlink(entry.file));
      await removeActorSidecar(entry.id);
    }
  }

  const actorsDir = runProgressActorsDirectory(root);
  // tolerates: optional .actors directory may be absent or unreadable during best-effort maintenance sweep.
  const actorNames = await orNullWhenAbsent(() => readdir(actorsDir)).catch(() => null);
  if (actorNames !== null) {
    for (const actorName of actorNames) {
      if (!actorName.endsWith('.json')) continue;
      const actorId = actorName.slice(0, -'.json'.length);
      if (!UUID_SCHEMA.safeParse(actorId).success) continue;
      const sidecar = path.join(actorsDir, actorName);
      // tolerates: an unreadable sidecar is not swept.
      const written = await lstatOrNull(sidecar).catch(() => null);
      /* The record beside it is replaced at every step, so one look that misses it proves nothing. */
      if (written === null || nowMs - written.mtimeMs <= retentionMs) continue;
      // tolerates: unreadable owner lstat skips sweeping that sidecar so live runs are never stripped.
      const ownerMetadata = await lstatOrNull(runProgressFilePath(root, actorId)).catch(
        () => ({ exists: true }),
      );
      if (ownerMetadata === null) {
        await orNullWhenAbsent(() => unlink(sidecar));
      }
    }
  }
}

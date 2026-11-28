import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { mkdirExactMode, parseJsonOrNull, UtcInstantSchema } from '../../../src/index.ts';
import { kernelFlock } from '../../../src/kernel-flock.ts';

const DEFAULT_WAIT_MS = 60_000;
const POLL_MS = 25;
/** Group-readable, so a second user of the group can open the file and take the lock. */
const LOCK_FILE_MODE = 0o640;
const PERMISSION_BITS = 0o777;
/** Lock traces are a single small JSON line; refuse unbounded reads when inspecting contention. */
const LOCK_TRACE_MAX_BYTES = 4096;

const KernelFileLockTraceSchema = z.object({
  holder: z.literal('kernel-flock'),
  pid: z.number().int().positive(),
  host: z.string().min(1).optional(),
  acquiredAt: UtcInstantSchema,
});

/**
 * The process that last wrote the held lock's trace, still alive on this host. It is the likely
 * holder, not a proof: a taker through a read-only descriptor or without a trace leaves the
 * previous writer's line in place, so this names who last took the lock and is alive now.
 */
export interface KernelFileLockHolder {
  pid: number;
  acquiredAt: string;
}

/** The lock stayed held by someone else for the whole wait. */
export class KernelFileLockTimeoutError extends Error {
  constructor(
    lockFile: string,
    waitMs: number,
    readonly holder: KernelFileLockHolder | null = null,
  ) {
    super(`kernel-file-lock-timeout: ${path.basename(lockFile)} after ${waitMs} ms`);
    this.name = 'KernelFileLockTimeoutError';
  }
}

/** Whether `pid` names a process on this machine now; `EPERM` is a process of another user. */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/**
 * The trace of a lock somebody holds, when its writer still lives here. A trace from another
 * machine, without a machine, or of a process that is gone names nobody who holds it now.
 */
async function readLockTrace(handle: FileHandle): Promise<KernelFileLockHolder | null> {
  try {
    const buffer = Buffer.alloc(LOCK_TRACE_MAX_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      buffer.subarray(0, bytesRead),
    );
    const parsed = KernelFileLockTraceSchema.safeParse(parseJsonOrNull(text.trim()));
    if (!parsed.success || parsed.data.host !== hostname()) return null;
    if (!processIsAlive(parsed.data.pid)) return null;
    return { pid: parsed.data.pid, acquiredAt: parsed.data.acquiredAt };
  } catch {
    // tolerates: an unreadable, truncated or legacy lock trace; contention is still reported without holder attribution.
    return null;
  }
}

/**
 * A lock path names a regular file and nothing else. A directory cannot be locked, and a
 * symbolic link would lock whatever it points at (or create it), so both are refused by
 * name — the operator removes the path, and the next taker creates the file.
 */
function refusePathKind(lockFile: string, cause: unknown): never {
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
  if (code === 'ELOOP')
    throw new Error(
      `kernel-file-lock-path-not-regular: ${lockFile} is a symbolic link; remove it so the lock can create a regular file`,
      { cause },
    );
  if (code === 'EISDIR')
    throw new Error(
      `kernel-file-lock-path-not-regular: ${lockFile} is a directory; remove it so the lock can create a regular file`,
      { cause },
    );
  throw cause;
}

/**
 * A lock file outlives its holders, so it belongs to whichever user created it
 * first. A second user in the file's group can read it and cannot append, and
 * `flock` needs no write access: that taker locks through a read-only
 * descriptor and leaves the trace to the writers. Any other refusal is real.
 *
 * The creating process's umask would narrow the mode `open` applies (077 gives
 * 0600 and shuts the group out), so the owner sets the exact mode through its
 * descriptor, whoever created the file.
 */
async function openLockFile(
  lockFile: string,
  preserveExisting = false,
): Promise<{ handle: FileHandle; writable: boolean }> {
  try {
    const flags =
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
    const handle = await open(
      lockFile,
      preserveExisting ? flags | constants.O_EXCL : flags,
      LOCK_FILE_MODE,
    );
    await restoreLockFileMode(handle).catch(async (cause: unknown) => {
      await handle.close();
      throw cause;
    });
    return { handle, writable: true };
  } catch (cause) {
    const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
    if (code === 'EACCES' || (preserveExisting && code === 'EEXIST'))
      return { handle: await openReadOnlyLockFile(lockFile), writable: false };
    return refusePathKind(lockFile, cause);
  }
}

async function openReadOnlyLockFile(lockFile: string): Promise<FileHandle> {
  const handle = await open(
    lockFile,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((cause: unknown) => refusePathKind(lockFile, cause));
  try {
    if (!(await handle.stat()).isFile())
      throw new Error(`kernel-file-lock-path-not-regular: ${lockFile}`);
    return handle;
  } catch (cause) {
    await handle.close();
    throw cause;
  }
}

async function restoreLockFileMode(handle: FileHandle): Promise<void> {
  const { mode, uid } = await handle.stat();
  if ((mode & PERMISSION_BITS) !== LOCK_FILE_MODE && uid === process.geteuid?.())
    await handle.chmod(LOCK_FILE_MODE);
}

/**
 * Serialize a node writer in this process, without a lock-holder child.
 *
 * The open descriptor owns an advisory kernel flock. The kernel releases it
 * when the descriptor or process disappears, so crash recovery has no stale
 * PID race and no timeout can unlink a live writer. Readers do not participate:
 * every node document is atomically replaced and read as a stable snapshot.
 *
 * This is the node's only lock primitive. A process that dies after creating
 * the lock file and before writing its trace leaves a file nobody holds, so the
 * next taker proceeds at once; a lock made of the file's existence or of an
 * owner record would have to decide whether that file is stale. A lock that
 * must prove ownership to another process (a token handed across a process
 * boundary) would need something else; no node mechanism does.
 */
export async function withKernelFileLock<T>(
  lockFile: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
  waitMs = DEFAULT_WAIT_MS,
  options: {
    /** `shared` admits other shared holders and keeps out an exclusive one, which waits for all of them. */
    mode?: 'shared' | 'exclusive';
    /** `false` leaves the trace as the last holder wrote it, for a taker whose visit is not a use. */
    trace?: boolean;
    /** Open an existing lock read-only, preserving its mode and trace. */
    preserveExisting?: boolean;
  } = {},
): Promise<T> {
  signal?.throwIfAborted();
  const flock = await kernelFlock();
  await mkdirExactMode(path.dirname(lockFile), { mode: 0o750, recursive: true });
  const { handle, writable } = await openLockFile(lockFile, options.preserveExisting);
  const deadline = performance.now() + waitMs;
  try {
    while (!flock.tryLock(handle.fd, options.mode ?? 'exclusive')) {
      signal?.throwIfAborted();
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const holder = await readLockTrace(handle);
        throw new KernelFileLockTimeoutError(lockFile, waitMs, holder);
      }
      await sleepAbortable(Math.min(POLL_MS, remaining), signal);
    }
    // Cancellation revokes a queued claim, never an action already writing under lock.
    signal?.throwIfAborted();
    if (writable && options.trace !== false) await writeTrace(handle);
    return await action();
  } finally {
    try {
      flock.unlock(handle.fd);
    } finally {
      await handle.close();
    }
  }
}

/**
 * A trace, not a claim. The kernel holds the lock on the descriptor and
 * releases it when the process disappears, so these bytes are true about the
 * past and say nothing about now. They are shaped like a pid-file, which a reader may
 * take for a live holder, so `holder` says which mechanism to believe, and `host`
 * names the machine, because a line without one is unreadable from anywhere else.
 * A completed write makes the trace visible while the node runs. The protected
 * action sets the durability of its own records independently.
 */
async function writeTrace(handle: FileHandle): Promise<void> {
  await handle.truncate(0);
  await handle.writeFile(
    `${JSON.stringify({
      holder: 'kernel-flock',
      note: 'the flock on the open descriptor is the lock; this line is a trace of who last took it, and a dead pid here blocks nothing',
      pid: process.pid,
      host: hostname(),
      acquiredAt: new Date().toISOString(),
    })}\n`,
  );
}

/**
 * Observe whether an exclusive flock can be taken without waiting.
 *
 * Maintenance uses this only as a yield signal. It never performs mutation
 * under this probe: a release that already owns the deploy lock gets priority,
 * while an idle node pays one open/flock/close round trip per bounded inventory
 * batch.
 */
export async function kernelFileLockIsAvailable(lockFile: string): Promise<boolean> {
  const flock = await kernelFlock();
  await mkdirExactMode(path.dirname(lockFile), { mode: 0o750, recursive: true });
  const { handle } = await openLockFile(lockFile);
  try {
    if (!flock.tryLock(handle.fd, 'exclusive')) return false;
    flock.unlock(handle.fd);
    return true;
  } finally {
    await handle.close();
  }
}

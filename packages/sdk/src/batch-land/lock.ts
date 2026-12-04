import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { sleepAbortable } from '../abortable-sleep.ts';
import { sha256Hex } from '../canonical-json.ts';
import { CodedError } from '../coded-error.ts';
import { currentProcessEnvironment } from '../command.ts';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { lstatOrNull } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { kernelFlock } from '../kernel-flock.ts';
import { processAlive } from '../os-errno.ts';
import { UtcInstantSchema } from '../wire-primitives.ts';

const LOCK_POLL_INTERVAL_MS = 50;
const LOCK_HOLDER_READ_MAX_BYTES = 16 * 1024;

export const BatchLandLockHolderSchema = z.strictObject({
  holder: z.literal('kernel-flock'),
  pid: z.number().int().positive(),
  host: z.string().min(1),
  label: z.string().min(1),
  startedAt: UtcInstantSchema,
  checkoutRoot: z.string().min(1),
});
export type BatchLandLockHolder = z.infer<typeof BatchLandLockHolderSchema>;

export interface BatchLandLockOptions {
  readonly waitMs?: number;
  readonly label?: string;
  readonly lockDir?: string;
}

export interface AcquiredBatchLandLock {
  readonly ok: true;
  readonly lockFile: string;
  readonly holder: BatchLandLockHolder;
  readonly release: () => Promise<void>;
}

export interface ContendedBatchLandLock {
  readonly ok: false;
  readonly code: 'locked' | 'lock-unavailable';
  readonly lockFile: string;
  readonly holder: BatchLandLockHolder | null;
  readonly holderAlive: boolean | null;
  readonly detail: string;
}

export type AcquireBatchLandLockResult = AcquiredBatchLandLock | ContendedBatchLandLock;

/**
 * Resolve the owner-private state directory used to store per-checkout batch-land lock files.
 *
 * Uses `$XDG_STATE_HOME/stitchdevkit/batch-land-locks` when `XDG_STATE_HOME` is an absolute path,
 * falling back to `~/.local/state/stitchdevkit/batch-land-locks`.
 */
export function resolveDefaultBatchLandLockDir(
  env: Readonly<Record<string, string | undefined>> = currentProcessEnvironment(),
): string {
  const xdgState = env.XDG_STATE_HOME;
  if (typeof xdgState === 'string' && xdgState.length > 0 && path.isAbsolute(xdgState)) {
    return path.join(xdgState, 'stitchdevkit', 'batch-land-locks');
  }
  return path.join(os.homedir(), '.local', 'state', 'stitchdevkit', 'batch-land-locks');
}

async function readHolderFromHandle(
  handle: FileHandle,
): Promise<BatchLandLockHolder | null> {
  const buffer = Buffer.allocUnsafe(LOCK_HOLDER_READ_MAX_BYTES);
  const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
  if (bytesRead === 0) return null;
  const text = buffer.subarray(0, bytesRead).toString('utf8').trim();
  if (text.length === 0) return null;
  const parsed = BatchLandLockHolderSchema.safeParse(parseJsonOrNull(text));
  return parsed.success ? parsed.data : null;
}

async function writeHolderToHandle(
  handle: FileHandle,
  holder: BatchLandLockHolder,
): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(holder, null, 2)}\n`, 'utf8');
  await handle.truncate(0);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
    if (written.bytesWritten === 0) break;
    offset += written.bytesWritten;
  }
}

function formatContentionDetail(
  checkoutRoot: string,
  holder: BatchLandLockHolder | null,
  holderAlive: boolean | null,
  waitedMs: number,
): string {
  if (holder === null) {
    return `checkout ${checkoutRoot} is locked by another active batch-land process (waited ${waitedMs} ms; holder metadata unavailable)`;
  }
  const liveness =
    holderAlive === true
      ? ', process alive'
      : holderAlive === false
        ? ', recorded pid no longer exists on this host'
        : '';
  return `checkout ${checkoutRoot} is locked by "${holder.label}" (pid ${holder.pid} on ${holder.host}, started ${holder.startedAt}${liveness}; waited ${waitedMs} ms)`;
}

/**
 * Acquire an exclusive inter-process `flock` for a canonical checkout root.
 *
 * Requires Bun at runtime because `kernelFlock()` loads `bun:ffi` lazily; importing this module
 * stays Node-neutral. Lock files are created `0o600` with `O_NOFOLLOW` inside a `0o700` lock
 * directory and are never unlinked on release so concurrent waiters always contend on the same
 * inode.
 */
export async function acquireBatchLandLock(input: {
  readonly realCheckoutRoot: string;
  readonly options?: BatchLandLockOptions;
  readonly signal?: AbortSignal;
}): Promise<AcquireBatchLandLockResult> {
  input.signal?.throwIfAborted();
  const waitMs = input.options?.waitMs ?? 0;
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) {
    throw new CodedError(
      'invalid-lock-wait',
      `batch-land lock waitMs must be a non-negative safe integer, received ${String(waitMs)}`,
    );
  }
  const lockDir = path.resolve(
    input.options?.lockDir ?? resolveDefaultBatchLandLockDir(),
  );
  const lockFile = path.join(lockDir, `${sha256Hex(input.realCheckoutRoot)}.lock`);

  try {
    const existingDir = await lstatOrNull(lockDir);
    if (
      existingDir !== null &&
      (existingDir.isSymbolicLink() || !existingDir.isDirectory())
    ) {
      return {
        ok: false,
        code: 'lock-unavailable',
        lockFile,
        holder: null,
        holderAlive: null,
        detail: `batch-land lock directory is not a real directory: ${lockDir}`,
      };
    }
    await mkdirExactMode(lockDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return {
      ok: false,
      code: 'lock-unavailable',
      lockFile,
      holder: null,
      holderAlive: null,
      detail: `failed to prepare lock directory ${lockDir}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(
      lockFile,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    const info = await handle.stat();
    if (!info.isFile()) {
      await handle.close();
      return {
        ok: false,
        code: 'lock-unavailable',
        lockFile,
        holder: null,
        holderAlive: null,
        detail: `batch-land lock path is not a regular file: ${lockFile}`,
      };
    }
    await handle.chmod(0o600);
  } catch (error) {
    // tolerates: close the opened lock descriptor when stat or chmod throws after open succeeded.
    await handle?.close().catch(() => undefined);
    return {
      ok: false,
      code: 'lock-unavailable',
      lockFile,
      holder: null,
      holderAlive: null,
      detail: `failed to open lock file ${lockFile}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const flock = await kernelFlock().catch(async (error: unknown) => {
    // tolerates: release the opened lock descriptor when kernel flock initialization fails.
    await handle.close().catch(() => undefined);
    throw error;
  });

  const startedAtMs = Date.now();
  const deadline = startedAtMs + waitMs;
  const label =
    input.options?.label !== undefined && input.options.label.trim().length > 0
      ? input.options.label.trim()
      : `devkit-land pid=${process.pid}`;

  try {
    for (;;) {
      input.signal?.throwIfAborted();
      if (flock.tryLock(handle.fd, 'exclusive')) {
        const holder: BatchLandLockHolder = {
          holder: 'kernel-flock',
          pid: process.pid,
          host: os.hostname(),
          label,
          startedAt: new Date().toISOString(),
          checkoutRoot: input.realCheckoutRoot,
        };
        await writeHolderToHandle(handle, holder);
        let released = false;
        return {
          ok: true,
          lockFile,
          holder,
          release: async () => {
            if (released) return;
            released = true;
            try {
              flock.unlock(handle.fd);
            } finally {
              await handle.close();
            }
          },
        };
      }

      const now = Date.now();
      if (now >= deadline) {
        // tolerates: lock holder metadata may be mid-write or empty while contended; contention still refuses.
        const holder = await readHolderFromHandle(handle).catch(() => null);
        const holderAlive =
          holder !== null && holder.host === os.hostname()
            ? processAlive(holder.pid)
            : null;
        await handle.close();
        return {
          ok: false,
          code: 'locked',
          lockFile,
          holder,
          holderAlive,
          detail: formatContentionDetail(
            input.realCheckoutRoot,
            holder,
            holderAlive,
            Math.max(0, now - startedAtMs),
          ),
        };
      }
      await sleepAbortable(
        Math.min(LOCK_POLL_INTERVAL_MS, Math.max(1, deadline - now)),
        input.signal,
      );
    }
  } catch (error) {
    // tolerates: close the lock descriptor cleanly if waiting is aborted or flock throws.
    await handle.close().catch(() => undefined);
    throw error;
  }
}

import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, lstatOrNull, readdirOrEmpty } from '../../../src/fs-presence.ts';
import { kernelFlock } from '../../../src/kernel-flock.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import {
  extractLogLineTimestamp,
  type HostAppsLogEntry,
} from '../host-apps/log-query.ts';
import {
  LAUNCHD_PROCESS_LOG_KEPT_BYTES,
  LAUNCHD_PROCESS_LOG_MAX_BACKUPS,
  LAUNCHD_PROCESS_LOG_MAX_BYTES,
  type LaunchdLogRotationLimits,
  type LaunchdLogRotationOutcome,
  rotateLaunchdLogFile,
  rotateLaunchdProcessLogs,
} from './launchd-log-rotation.ts';
import { forEachLaunchdLogLine } from './launchd-log-search.ts';

const DEFAULT_MANAGED_LOG_LIMITS: LaunchdLogRotationLimits = {
  maxBytes: LAUNCHD_PROCESS_LOG_MAX_BYTES,
  keptBytes: LAUNCHD_PROCESS_LOG_KEPT_BYTES,
  maxBackups: LAUNCHD_PROCESS_LOG_MAX_BACKUPS,
};

/** Outcome reported by `flushLaunchdLogFile` (inode-preserving locked truncate). */
export type LaunchdLogFlushOutcome =
  | { readonly status: 'flushed'; readonly file: string; readonly previousBytes: number }
  | { readonly status: 'absent'; readonly file: string }
  | { readonly status: 'busy'; readonly file: string }
  | {
      readonly status: 'skipped';
      readonly file: string;
      readonly reason: 'symlink' | 'not-regular-file' | 'hardlinked';
    }
  | {
      readonly status: 'failed';
      readonly file: string;
      readonly detail: string;
      readonly cause?: unknown;
    };

/**
 * Rotate every active `*.log` under BOTH `<logRoot>/process/*.log` AND
 * `<logRoot>/dev-stand/<stand>/*.log` on macOS, skipping symlinks and non-directory entries.
 */
export async function rotateAllManagedLaunchdLogs(
  logRoot: string,
  limits: LaunchdLogRotationLimits = DEFAULT_MANAGED_LOG_LIMITS,
): Promise<LaunchdLogRotationOutcome[]> {
  const outcomes: LaunchdLogRotationOutcome[] = [];
  outcomes.push(
    ...(await rotateLaunchdProcessLogs(path.join(logRoot, 'process'), limits)),
  );
  const devStandRoot = path.join(logRoot, 'dev-stand');
  const stands = (await readdirOrEmpty(devStandRoot)).sort();
  for (const stand of stands) {
    const standDir = path.join(devStandRoot, stand);
    const info = await lstatOrNull(standDir);
    if (info === null || info.isSymbolicLink() || !info.isDirectory()) continue;
    const files = (await readdirOrEmpty(standDir))
      .filter((entry) => entry.endsWith('.log'))
      .sort();
    for (const file of files) {
      outcomes.push(await rotateLaunchdLogFile(path.join(standDir, file), limits));
    }
  }
  return outcomes;
}

/**
 * Truncate one macOS LaunchAgent log file to zero bytes in place under a non-blocking advisory
 * `flock`, preserving the inode so running daemons keep appending without losing their descriptor.
 */
export async function flushLaunchdLogFile(file: string): Promise<LaunchdLogFlushOutcome> {
  let handle: FileHandle;
  try {
    handle = await open(
      file,
      constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) return { status: 'absent', file };
    if (errnoCodeOf(error) === 'ELOOP') {
      return { status: 'skipped', file, reason: 'symlink' };
    }
    return {
      status: 'failed',
      file,
      detail: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
  let flock: Awaited<ReturnType<typeof kernelFlock>> | null = null;
  let locked = false;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { status: 'skipped', file, reason: 'not-regular-file' };
    if (info.nlink > 1) return { status: 'skipped', file, reason: 'hardlinked' };
    flock = await kernelFlock();
    if (!flock.tryLock(handle.fd, 'exclusive')) {
      return { status: 'busy', file };
    }
    locked = true;
    const previousBytes = (await handle.stat()).size;
    await handle.truncate(0);
    return { status: 'flushed', file, previousBytes };
  } catch (error) {
    return {
      status: 'failed',
      file,
      detail: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  } finally {
    try {
      if (locked && flock !== null) flock.unlock(handle.fd);
    } finally {
      await handle.close();
    }
  }
}

/**
 * Scan active and rotated macOS LaunchAgent log files in chronological order without loading the
 * whole file into memory, keeping only the last `lines` entries matching `sinceMs` and `match`.
 * Matches `filterLogEntries` semantics: untimed lines follow the last timed line's window, and
 * a log with no timestamps at all is not emptied by `--since`.
 */
export async function searchLaunchdLog(
  logPath: string,
  lines: number,
  sinceMs: number | undefined,
  match: string | undefined,
): Promise<HostAppsLogEntry[]> {
  const timed: HostAppsLogEntry[] = [];
  const untimed: HostAppsLogEntry[] = [];
  const keep = (into: HostAppsLogEntry[], entry: HostAppsLogEntry) => {
    into.push(entry);
    if (into.length > lines * 2) into.splice(0, into.length - lines);
  };
  let sawTime = false;
  let lastKnownMs: number | null = null;
  await forEachLaunchdLogLine(logPath, (line) => {
    if (match !== undefined && !line.includes(match)) {
      const ts = extractLogLineTimestamp(line);
      const ms = ts === null ? Number.NaN : Date.parse(ts);
      if (Number.isFinite(ms)) {
        sawTime = true;
        lastKnownMs = ms;
      }
      return;
    }
    const entry = { ts: extractLogLineTimestamp(line), line };
    if (sinceMs === undefined) {
      keep(timed, entry);
      return;
    }
    keep(untimed, entry);
    const ms = entry.ts === null ? Number.NaN : Date.parse(entry.ts);
    if (Number.isFinite(ms)) {
      sawTime = true;
      lastKnownMs = ms;
      if (ms >= sinceMs) keep(timed, entry);
    } else if (lastKnownMs !== null && lastKnownMs >= sinceMs) {
      keep(timed, entry);
    }
  });
  return (sinceMs === undefined || sawTime ? timed : untimed).slice(-lines);
}

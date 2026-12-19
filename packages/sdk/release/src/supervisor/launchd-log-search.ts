import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { isMissing } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { LAUNCHD_PROCESS_LOG_MAX_BACKUPS } from './launchd-log-rotation.ts';
import { LaunchdAgentRefusal } from './launchd-managed-agent.ts';

const CHUNK_BYTES = 1_048_576;

/** A log file opened the way the tail reader opens it: never through a link, only a regular file. */
async function openLogFile(logPath: string): Promise<FileHandle | null> {
  let handle: FileHandle;
  try {
    handle = await open(
      logPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) return null;
    throw new LaunchdAgentRefusal(
      'launchd-command-failed',
      errnoCodeOf(error) === 'ELOOP'
        ? `log path must not be a symbolic link: ${logPath}`
        : `failed to open log file ${logPath}`,
      { cause: error },
    );
  }
  if (!(await handle.stat()).isFile()) {
    await handle.close();
    throw new LaunchdAgentRefusal(
      'launchd-command-failed',
      `log path is not a regular file: ${logPath}`,
    );
  }
  return handle;
}

/**
 * Every line of a LaunchAgent's log, its rotated copies first and oldest first, read in bounded
 * chunks. A search reads all of it: rotation bounds the log to four files of 16 MiB, and a search of
 * its last 5,000 lines found nothing older and did not say so.
 */
export async function forEachLaunchdLogLine(
  logPath: string,
  visit: (line: string) => void,
): Promise<void> {
  const files = [
    ...Array.from(
      { length: LAUNCHD_PROCESS_LOG_MAX_BACKUPS },
      (_, index) => `${logPath}.${LAUNCHD_PROCESS_LOG_MAX_BACKUPS - index}`,
    ),
    logPath,
  ];
  const buffer = new Uint8Array(CHUNK_BYTES);
  for (const file of files) {
    const handle = await openLogFile(file);
    if (handle === null) continue;
    try {
      const decoder = new TextDecoder('utf-8', { fatal: false });
      let pending = '';
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, null);
        if (bytesRead === 0) break;
        pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) visit(line);
      }
      pending += decoder.decode();
      if (pending.length > 0) visit(pending);
    } finally {
      await handle.close();
    }
  }
}

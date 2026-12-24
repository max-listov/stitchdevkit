import { stat } from 'node:fs/promises';
import { darwinToolOutput } from '../../../src/consumer-update/owner-darwin-process-state.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';

/** What `lsof -F pin` says of the program files a process runs from. */
export type ReadProgramFiles = (pid: number) => Promise<string>;

async function readProgramFiles(pid: number): Promise<string> {
  const listed = await darwinToolOutput(
    ['/usr/sbin/lsof', '-a', '-d', 'txt', '-Fin', '-p', String(pid)],
    { timeoutMs: 10_000, maxBytes: 1024 * 1024 },
  );
  return listed.stdout;
}

/**
 * Whether a process that launchd started through `launcher` runs from a file that is no longer there.
 *
 * Installing the bundle replaces it whole, and a job started before keeps the deleted file open. macOS
 * finds the program responsible for a process by that file, so for such a job, and for everything it
 * asks permission for, it finds none until the job is started again. The file is compared by its inode:
 * the path is the same before and after. An answer without a program file proves nothing.
 */
export async function runsFromReplacedLauncher(
  pid: number,
  launcher: string,
  read: ReadProgramFiles = readProgramFiles,
): Promise<boolean> {
  const inodes = [...(await read(pid)).matchAll(/^i(\d+)$/gm)].map((match) => match[1]);
  if (inodes.length === 0) return false;
  const file = await orNullWhenAbsent(() => stat(launcher, { bigint: true }));
  return file === null || !inodes.includes(String(file.ino));
}

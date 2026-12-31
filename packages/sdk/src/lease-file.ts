import { constants } from 'node:fs';
import { type FileHandle, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { orNullWhenAbsent } from './fs-presence.ts';
import { keepFileOpen } from './held-file.ts';
import { kernelFlock } from './kernel-flock.ts';

/** A lease on a file: the kernel gives it back at the moment its process ends, however that ends. */
export interface FileLease {
  readonly fd: number;
  /** Give it back and remove the file. */
  readonly release: () => Promise<void>;
}

/** Take the lease; one somebody else holds is thrown as `<busyPrefix>: <file>`. */
export async function acquireFileLease(
  file: string,
  options: { busyPrefix: string; directoryMode: number; mode: number },
): Promise<FileLease> {
  await mkdirExactMode(path.dirname(file), {
    mode: options.directoryMode,
    recursive: true,
  });
  const cloexec =
    'O_CLOEXEC' in constants && typeof constants.O_CLOEXEC === 'number'
      ? constants.O_CLOEXEC
      : 0;
  const handle: FileHandle = await open(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | cloexec,
    options.mode,
  );
  const flock = await kernelFlock();
  try {
    if (!flock.tryLock(handle.fd, 'exclusive'))
      throw new Error(`${options.busyPrefix}: ${file}`);
  } catch (error) {
    await handle.close();
    throw error;
  }
  const letGo = keepFileOpen(handle);
  let closed = false;
  return {
    fd: handle.fd,
    release: async () => {
      if (closed) return;
      closed = true;
      letGo();
      try {
        flock.unlock(handle.fd);
      } finally {
        await handle.close();
        await rm(file, { force: true });
      }
    },
  };
}

/** `released`: the file is there and nobody holds it, so its owner is gone. `absent`: it was never leased. */
export async function probeFileLease(
  file: string,
): Promise<'held' | 'released' | 'absent'> {
  const handle = await orNullWhenAbsent(() =>
    open(file, constants.O_RDONLY | constants.O_NOFOLLOW),
  );
  if (handle === null) return 'absent';
  try {
    const flock = await kernelFlock();
    if (!flock.tryLock(handle.fd, 'shared')) return 'held';
    flock.unlock(handle.fd);
    return 'released';
  } finally {
    await handle.close();
  }
}

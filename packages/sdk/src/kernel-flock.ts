import { constants } from 'node:os';
import { loadOnDemand } from './load-on-demand.ts';

/**
 * A non-blocking `flock` on a descriptor. `tryLock` answers `false` only for `EWOULDBLOCK`, a
 * lock another description holds; every other failure (`EBADF`, `ENOLCK`, …) throws
 * `kernel-file-lock-failed: <errno name>`, because a lock that could not be asked about is not
 * a lock somebody holds. `EINTR` is asked again.
 */
export interface KernelFlock {
  tryLock(fd: number, mode: 'shared' | 'exclusive'): boolean;
  unlock(fd: number): void;
}

let loaded: Promise<KernelFlock> | undefined;

function errnoName(errno: number): string {
  const name = Object.entries(constants.errno).find(([, value]) => value === errno)?.[0];
  return name ? `${name} (errno ${errno})` : `errno ${errno}`;
}

/** Node-neutral imports stay native-free; only a Bun lock holder loads its FFI provider. */
export function kernelFlock(): Promise<KernelFlock> {
  loaded ??= loadKernelFlock();
  return loaded;
}

async function loadKernelFlock(): Promise<KernelFlock> {
  if (typeof Bun === 'undefined') throw new Error('kernel-file-lock-requires-bun');
  const library =
    process.platform === 'linux'
      ? 'libc.so.6'
      : process.platform === 'darwin'
        ? 'libSystem.B.dylib'
        : null;
  if (!library) throw new Error('kernel-file-lock-unsupported-platform');
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType, read } = await loadOnDemand(() => import('bun:ffi'));
  const libc = dlopen(library, {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  const errnoAddress =
    process.platform === 'darwin'
      ? dlopen(library, { __error: { args: [], returns: FFIType.ptr } }).symbols.__error
      : dlopen(library, { __errno_location: { args: [], returns: FFIType.ptr } }).symbols
          .__errno_location;
  /* Read straight after the failing call: nothing that allocates runs between the two FFI calls. */
  const failedErrno = () => {
    const address = errnoAddress();
    if (address === null) throw new Error('kernel-file-lock-errno-unavailable');
    return read.i32(address);
  };
  return {
    tryLock(fd, mode) {
      for (;;) {
        if (libc.symbols.flock(fd, (mode === 'shared' ? 1 : 2) | 4) === 0) return true;
        const errno = failedErrno();
        if (errno === constants.errno.EINTR) continue;
        if (errno === constants.errno.EWOULDBLOCK) return false;
        throw new Error(`kernel-file-lock-failed: ${errnoName(errno)}`);
      }
    },
    unlock(fd) {
      if (libc.symbols.flock(fd, 8) !== 0)
        throw new Error('kernel-file-lock-unlock-failed');
    },
  };
}

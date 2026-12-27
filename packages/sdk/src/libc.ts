import { constants } from 'node:os';
import { loadOnDemand } from './load-on-demand.ts';

/** The C library of the systems DevKit calls natively, by the name their loader finds it under. */
export const LIBC_LIBRARY: Partial<Record<NodeJS.Platform, string>> = {
  linux: 'libc.so.6',
  darwin: 'libSystem.B.dylib',
};

export function errnoName(errno: number): string {
  const name = Object.entries(constants.errno).find(([, value]) => value === errno)?.[0];
  return name ? `${name} (errno ${errno})` : `errno ${errno}`;
}

/**
 * Reads `errno` of the call that has just failed. Ask it straight after the call: nothing that
 * allocates may run between the two.
 */
export async function loadErrno(): Promise<() => number> {
  const library = LIBC_LIBRARY[process.platform];
  if (library === undefined) throw new Error('libc-unsupported-platform');
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType, read } = await loadOnDemand(() => import('bun:ffi'));
  const address =
    process.platform === 'darwin'
      ? dlopen(library, { __error: { args: [], returns: FFIType.ptr } }).symbols.__error
      : dlopen(library, { __errno_location: { args: [], returns: FFIType.ptr } }).symbols
          .__errno_location;
  return () => {
    const at = address();
    if (at === null) throw new Error('libc-errno-unavailable');
    return read.i32(at);
  };
}

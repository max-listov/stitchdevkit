import { readFile } from 'node:fs/promises';
import { loadOnDemand } from '../../../src/load-on-demand.ts';

/** `CLOCK_UPTIME_RAW` of macOS: it stands still while the machine sleeps. */
const DARWIN_UPTIME_CLOCK = 8;

/** Seconds since the machine started, without the time a Mac slept. It begins again after a restart. */
export async function awakeSeconds(): Promise<number> {
  if (process.platform !== 'darwin')
    return Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0]);
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const system = dlopen('/usr/lib/libSystem.B.dylib', {
    clock_gettime_nsec_np: { args: [FFIType.i32], returns: FFIType.u64 },
  });
  try {
    return Number(system.symbols.clock_gettime_nsec_np(DARWIN_UPTIME_CLOCK)) / 1e9;
  } finally {
    system.close();
  }
}

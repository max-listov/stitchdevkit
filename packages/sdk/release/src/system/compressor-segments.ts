import { LIBC_LIBRARY } from '../../../src/libc.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { isUnknownSysctlName } from '../foreign-text/sysctl.ts';
import { askSystem } from './system-command.ts';

/*
 * How much of the room macOS has for compressed memory is taken.
 *
 * macOS compresses memory before it writes it to swap, and it keeps what it compressed in segments whose number has a
 * limit. At the limit the kernel stops the whole machine (`100% of segments limit (BAD)`), while free memory and
 * swap still look ordinary. So this share is the one figure that says how near that is.
 */

const TOTAL = 'vm.compressor.segment.total';
const LIMIT = 'vm.compressor.segment.limit';

/** A number the kernel wrote into `bytes`: it says itself whether it took four of them or eight. */
export function sysctlNumber(bytes: Uint8Array, length: number): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (length === 4) return view.getUint32(0, true);
  return length === 8 ? Number(view.getBigUint64(0, true)) : null;
}

type ReadNumber = (name: string) => number | null;

/** Reads a number of the kernel in this process; `null` on another system and under a runtime without `bun:ffi`. */
async function loadDarwinSysctl(): Promise<ReadNumber | null> {
  const library = LIBC_LIBRARY[process.platform];
  if (
    process.platform !== 'darwin' ||
    typeof Bun === 'undefined' ||
    library === undefined
  )
    return null;
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const { i32, ptr, u64 } = FFIType;
  const { symbols: libc } = dlopen(library, {
    sysctlbyname: { args: [ptr, ptr, ptr, ptr, u64], returns: i32 },
  });
  return (name) => {
    const value = new Uint8Array(8);
    const length = new BigUint64Array([BigInt(value.length)]);
    const asked = new TextEncoder().encode(`${name}\0`);
    return libc.sysctlbyname(asked, value, length, null, 0) === 0
      ? sysctlNumber(value, Number(length[0]))
      : null;
  };
}

/** The share the two numbers say, or `null` when they say none. */
const shareOf = (total: number | null, limit: number | null): number | null =>
  total === null || limit === null || limit <= 0 ? null : total / limit;

/** What `sysctl -n` of the two names says, a number on each line. */
export function shareFromSysctl(text: string): number | null {
  const [, total, limit] = /^(\d+)\n(\d+)\n?$/.exec(text) ?? [];
  return total === undefined || limit === undefined
    ? null
    : shareOf(Number(total), Number(limit));
}

let native: ReturnType<typeof loadDarwinSysctl> | undefined;

/**
 * The share of the segments that are taken, from 0 to 1, or `null` on a machine that has no such figure: Linux, and
 * a Mac whose kernel does not name it. A Mac that has it and does not answer is an error, never 0.
 *
 * Every run asks once a second, so the kernel is asked in this process. When it does not answer there, `sysctl` says
 * why.
 */
export async function measureCompressorShare(
  input: { platform?: NodeJS.Platform; ask?: typeof askSystem } = {},
): Promise<number | null> {
  if ((input.platform ?? process.platform) !== 'darwin') return null;
  if (input.ask === undefined) {
    native ??= loadDarwinSysctl();
    const read = await native;
    const share = read === null ? null : shareOf(read(TOTAL), read(LIMIT));
    if (share !== null) return share;
  }
  const said = await (input.ask ?? askSystem)(['/usr/sbin/sysctl', '-n', TOTAL, LIMIT]);
  if (isUnknownSysctlName(said.stderr)) return null;
  const share = said.exitCode === 0 ? shareFromSysctl(said.stdout) : null;
  if (share === null)
    throw new Error(
      `compressed-memory-unreadable: sysctl exited ${said.exitCode} and did not say how many segments are taken`,
    );
  return share;
}

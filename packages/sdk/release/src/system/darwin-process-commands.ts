import { LIBC_LIBRARY } from '../../../src/libc.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';

/** `CTL_KERN` and `KERN_PROCARGS2` of `<sys/sysctl.h>`. */
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
/** `ARG_MAX`: no command line of macOS is longer. */
const ARGUMENTS_BYTES = 1_048_576;
const COUNT_BYTES = 4;

const decoder = new TextDecoder();

/**
 * The command line in an answer of `KERN_PROCARGS2`: how many arguments there are, the path of the program,
 * zeros up to the next word, and the arguments, each ended by a zero. The environment that follows is not read.
 */
export function decodeProcessCommand(bytes: Uint8Array): string | null {
  if (bytes.length <= COUNT_BYTES) return null;
  const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getInt32(
    0,
    true,
  );
  let at = bytes.indexOf(0, COUNT_BYTES);
  if (count <= 0 || at < 0) return null;
  while (bytes[at] === 0) at += 1;
  const words: string[] = [];
  while (words.length < count && at < bytes.length) {
    const end = bytes.indexOf(0, at);
    words.push(decoder.decode(bytes.subarray(at, end < 0 ? bytes.length : end)));
    if (end < 0) break;
    at = end + 1;
  }
  return words.join(' ').trim() || null;
}

/**
 * Reads the command line of one process of this Mac; `null` for one that ended and for one of another account,
 * which macOS shows to root alone. The loader answers `null` on another system and without `bun:ffi`.
 */
export async function loadDarwinProcessCommand(): Promise<
  ((pid: number) => string | null) | null
> {
  const library = LIBC_LIBRARY[process.platform];
  if (
    process.platform !== 'darwin' ||
    typeof Bun === 'undefined' ||
    library === undefined
  )
    return null;
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const { i32, ptr, u32, u64 } = FFIType;
  const { symbols: libc } = dlopen(library, {
    sysctl: { args: [ptr, u32, ptr, ptr, ptr, u64], returns: i32 },
  });
  const answer = new Uint8Array(ARGUMENTS_BYTES);
  const size = new BigUint64Array(1);
  const name = new Int32Array([CTL_KERN, KERN_PROCARGS2, 0]);
  return (pid) => {
    name[2] = pid;
    size[0] = BigInt(ARGUMENTS_BYTES);
    if (libc.sysctl(name, name.length, answer, size, null, 0) !== 0) return null;
    return decodeProcessCommand(answer.subarray(0, Number(size[0])));
  };
}

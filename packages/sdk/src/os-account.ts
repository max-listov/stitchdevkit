import { loadOnDemand } from './load-on-demand.ts';

/** What the account database records for one numeric user id. */
interface OsAccount {
  readonly home: string;
  readonly gid: number;
}

export type OsAccountLookup = (uid: number) => Promise<OsAccount>;

/**
 * `struct passwd` on the two LP64 platforms DevKit supports. Linux keeps the shell after the
 * home; Darwin inserts `pw_change` and `pw_class` before `pw_gecos`, which moves the home.
 */
const PASSWD_LAYOUT: Record<
  'linux' | 'darwin',
  { library: string; size: number; gid: number; home: number }
> = {
  linux: { library: 'libc.so.6', size: 48, gid: 20, home: 32 },
  darwin: { library: 'libSystem.B.dylib', size: 72, gid: 20, home: 48 },
};
const STRING_BUFFER_BYTES = 16_384;

let lookup: Promise<OsAccountLookup> | undefined;

/**
 * The account database's answer for `uid` (`getpwuid_r`), never `$HOME`: a release gate, a
 * service manager and `sudo -u` each start a process of the same account with another HOME, and
 * every one of them must name the same account directory.
 */
export async function osAccountOf(uid: number): Promise<OsAccount> {
  lookup ??= loadPasswdLookup();
  return (await lookup)(uid);
}

async function loadPasswdLookup(): Promise<OsAccountLookup> {
  if (typeof Bun === 'undefined') throw new Error('os-account-requires-bun');
  const layout =
    process.platform === 'linux' || process.platform === 'darwin'
      ? PASSWD_LAYOUT[process.platform]
      : null;
  if (!layout) throw new Error(`os-account-unsupported-platform: ${process.platform}`);
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType, CString, ptr, read } = await loadOnDemand(
    () => import('bun:ffi'),
  );
  const libc = dlopen(layout.library, {
    getpwuid_r: {
      args: [FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  return async (uid) => {
    const entry = new Uint8Array(layout.size);
    const strings = new Uint8Array(STRING_BUFFER_BYTES);
    const found = new BigUint64Array(1);
    const error = libc.symbols.getpwuid_r(uid, entry, strings, strings.byteLength, found);
    if (error !== 0)
      throw new Error(`os-account-lookup-failed: uid ${uid}, errno ${error}`);
    if (found[0] === 0n) throw new Error(`os-account-unknown: no account has uid ${uid}`);
    const base = ptr(entry);
    const homeAddress = read.ptr(base, layout.home);
    const home = homeAddress === 0 ? '' : new CString(homeAddress).toString();
    if (!home.startsWith('/'))
      throw new Error(`os-account-without-home: the account of uid ${uid} names no home`);
    return { home, gid: read.u32(base, layout.gid) };
  };
}

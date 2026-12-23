import { readFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { loadOnDemand } from '../../../../src/load-on-demand.ts';

export const NODE_READ_SOCKET_GROUP = 'stitchdevkit-read';

export interface UnixPeerCredentials {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
}

const SOL_SOCKET_LINUX = 1;
const SO_PEERCRED_LINUX = 17;

type GetsockoptSymbol = (
  fd: number,
  level: number,
  optname: number,
  optval: Uint8Array,
  optlen: Uint8Array,
) => number;

let cachedGetsockopt: GetsockoptSymbol | null | undefined;
let loadingGetsockopt: Promise<GetsockoptSymbol | null> | null = null;

async function loadLinuxGetsockopt(): Promise<GetsockoptSymbol | null> {
  if (cachedGetsockopt !== undefined) return cachedGetsockopt;
  if (process.platform !== 'linux') {
    cachedGetsockopt = null;
    return null;
  }
  if (loadingGetsockopt !== null) return loadingGetsockopt;
  loadingGetsockopt = (async () => {
    try {
      // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
      const ffi = await loadOnDemand(() => import('bun:ffi'));
      const lib = ffi.dlopen('libc.so.6', {
        getsockopt: {
          args: ['i32', 'i32', 'i32', 'ptr', 'ptr'],
          returns: 'i32',
        },
      });
      cachedGetsockopt = (fd, level, optname, optval, optlen) =>
        lib.symbols.getsockopt(fd, level, optname, ffi.ptr(optval), ffi.ptr(optlen));
      return cachedGetsockopt;
    } catch {
      // tolerates: non-Bun runtimes or environments without libc FFI simply report null peer credentials.
      cachedGetsockopt = null;
      return null;
    } finally {
      loadingGetsockopt = null;
    }
  })();
  return loadingGetsockopt;
}

function socketFileDescriptor(socket: Socket): number | null {
  const candidate: unknown = '_handle' in socket ? socket._handle : null;
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    'fd' in candidate &&
    typeof candidate.fd === 'number' &&
    Number.isInteger(candidate.fd) &&
    candidate.fd >= 0
  ) {
    return candidate.fd;
  }
  return null;
}

/**
 * Reads kernel-verified `SO_PEERCRED` (`pid`, `uid`, `gid`) for a connected Linux Unix domain
 * socket via `getsockopt(fd, SOL_SOCKET, SO_PEERCRED)`. Returns `null` when unavailable (for
 * example on macOS, non-Bun runtimes, or closed sockets).
 */
export async function readUnixPeerCredentials(
  socket: Socket,
): Promise<UnixPeerCredentials | null> {
  if (process.platform !== 'linux') return null;
  const fd = socketFileDescriptor(socket);
  if (fd === null) return null;
  const getsockopt = await loadLinuxGetsockopt();
  if (getsockopt === null) return null;
  try {
    const ucred = new Uint8Array(12);
    const optlen = new Uint8Array(4);
    const lenView = new DataView(optlen.buffer);
    lenView.setUint32(0, 12, true);
    const rc = getsockopt(fd, SOL_SOCKET_LINUX, SO_PEERCRED_LINUX, ucred, optlen);
    if (rc !== 0) return null;
    const returnedLen = lenView.getUint32(0, true);
    if (returnedLen < 12) return null;
    const view = new DataView(ucred.buffer);
    const pid = view.getInt32(0, true);
    const uid = view.getUint32(4, true);
    const gid = view.getUint32(8, true);
    if (pid < 0) return null;
    return { pid, uid, gid };
  } catch {
    // tolerates: closed fd or unsupported socket option returns null without affecting the read request.
    return null;
  }
}

/**
 * Looks up a POSIX group's numeric GID from `/etc/group` (Linux), returning `null` when absent
 * or on platforms without `/etc/group`.
 */
export async function resolveSystemGroupId(
  groupName: string,
  groupFile = '/etc/group',
): Promise<number | null> {
  if (process.platform !== 'linux' && groupFile === '/etc/group') return null;
  try {
    const raw = await readFile(groupFile, 'utf8');
    for (const line of raw.split('\n')) {
      if (line.length === 0 || line.startsWith('#')) continue;
      const parts = line.split(':');
      if (parts[0] === groupName && parts[2] !== undefined && /^\d+$/.test(parts[2])) {
        const gid = Number(parts[2]);
        if (Number.isSafeInteger(gid) && gid >= 0) return gid;
      }
    }
    return null;
  } catch {
    // tolerates: unreadable or missing group database returns null so the socket falls back to process group.
    return null;
  }
}

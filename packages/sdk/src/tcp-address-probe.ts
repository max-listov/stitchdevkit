import { constants, networkInterfaces } from 'node:os';
import { errnoName, LIBC_LIBRARY, loadErrno } from './libc.ts';
import { loadOnDemand } from './load-on-demand.ts';

/** An address of this computer a listener can stand on. */
interface LocalAddress {
  family: 4 | 6;
  address: string;
  /** The interface a link-local IPv6 address belongs to. */
  scopeId: number;
}

/** `<errno>` of the bind, `null` when the address was free and is free again. */
type BindOnce = (at: LocalAddress, port: number) => number | null;

/** Numbers of `<sys/socket.h>` that differ between the two systems. */
const SOCKET_NUMBERS = {
  linux: { inet6: 10, socketLevel: 1, reuseAddress: 2 },
  darwin: { inet6: 30, socketLevel: 0xff_ff, reuseAddress: 4 },
} as const;
const AF_INET = 2;
const SOCK_STREAM = 1;

let loaded: Promise<BindOnce> | undefined;

async function loadBindOnce(): Promise<BindOnce> {
  if (typeof Bun === 'undefined') throw new Error('tcp-address-probe-requires-bun');
  const { platform } = process;
  const library = LIBC_LIBRARY[platform];
  if (library === undefined || (platform !== 'linux' && platform !== 'darwin'))
    throw new Error(`tcp-address-probe-unsupported-platform: ${platform}`);
  const numbers = SOCKET_NUMBERS[platform];
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const { i32, u32, ptr } = FFIType;
  const { symbols: libc } = dlopen(library, {
    socket: { args: [i32, i32, i32], returns: i32 },
    setsockopt: { args: [i32, i32, i32, ptr, u32], returns: i32 },
    inet_pton: { args: [i32, ptr, ptr], returns: i32 },
    bind: { args: [i32, ptr, u32], returns: i32 },
    close: { args: [i32], returns: i32 },
  });
  const errno = await loadErrno();
  const on = new Int32Array([1]);
  return ({ family, address, scopeId }, port) => {
    const domain = family === 4 ? AF_INET : numbers.inet6;
    const socketAddress = new Uint8Array(family === 4 ? 16 : 28);
    const view = new DataView(socketAddress.buffer);
    if (platform === 'darwin') {
      view.setUint8(0, socketAddress.byteLength);
      view.setUint8(1, domain);
    } else view.setUint16(0, domain, true);
    view.setUint16(2, port);
    const host = new Uint8Array(family === 4 ? 4 : 16);
    if (libc.inet_pton(domain, Buffer.from(`${address}\0`), host) !== 1)
      throw new Error(`tcp-address-unreadable: ${address}`);
    socketAddress.set(host, family === 4 ? 4 : 8);
    if (family === 6) view.setUint32(24, scopeId, true);
    const socket = libc.socket(domain, SOCK_STREAM, 0);
    if (socket < 0) return errno();
    try {
      if (libc.setsockopt(socket, numbers.socketLevel, numbers.reuseAddress, on, 4) !== 0)
        return errno();
      return libc.bind(socket, socketAddress, socketAddress.byteLength) === 0
        ? null
        : errno();
    } finally {
      libc.close(socket);
    }
  };
}

function localAddresses(): LocalAddress[] {
  const own = Object.values(networkInterfaces()).flatMap((entries) =>
    (entries ?? []).map(
      (entry): LocalAddress => ({
        family: entry.family === 'IPv6' ? 6 : 4,
        address: entry.address.replace(/%.*$/u, ''),
        scopeId: entry.family === 'IPv6' ? entry.scopeid : 0,
      }),
    ),
  );
  return [
    { family: 4, address: '0.0.0.0', scopeId: 0 },
    { family: 6, address: '::', scopeId: 0 },
    ...own,
  ];
}

/** The address left while it was asked about, or the system has no such family: nobody listens there. */
const NO_SUCH_ADDRESS: ReadonlySet<number> = new Set([
  constants.errno.EADDRNOTAVAIL,
  constants.errno.EAFNOSUPPORT,
]);

/**
 * Whether anyone listens on a TCP port of this computer, whoever they are, asked by taking the port.
 *
 * The kernel refuses an address somebody listens on and does not say whose it is, so listeners of every
 * account are seen without root. With `SO_REUSEADDR` an address counts as taken by a listener on that
 * very address and not by a connection that has just closed; a listener stands on one address or on
 * all of them, so each address of the computer is asked, and both that mean all. The socket is bound and never
 * listens: nobody can connect to it, and it is gone in the same moment.
 *
 * An address that could not be asked about raises, unless another one is known to be taken: «not
 * asked» is not «free».
 */
export async function tcpPortIsTaken(port: number): Promise<boolean> {
  loaded ??= loadBindOnce();
  const bindOnce = await loaded;
  const failures: string[] = [];
  for (const at of localAddresses()) {
    const errno = bindOnce(at, port);
    if (errno === constants.errno.EADDRINUSE) return true;
    if (errno !== null && !NO_SUCH_ADDRESS.has(errno))
      failures.push(`${at.address}: ${errnoName(errno)}`);
  }
  if (failures.length > 0)
    throw new Error(`port ${port} could not be asked about: ${failures.join('; ')}`);
  return false;
}

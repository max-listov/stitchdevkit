/**
 * The readiness message a process under a `Type=notify` unit sends to systemd (`READY=1`).
 *
 * systemd names a socket in `NOTIFY_SOCKET` (a path such as `/run/systemd/notify` for a system
 * unit, or `@name` for an abstract socket) and reads datagrams from it. Neither Node nor Bun can send a unix
 * datagram: Node has no datagram unix socket, and Bun's `udpSocket` is UDP. `systemd-notify`
 * works only with `NotifyAccess=all` and is a second process per message. So the message goes
 * through the C library the process already has, by `bun:ffi`: `socket(AF_UNIX, SOCK_DGRAM)` and
 * one `sendto`. Measured on systemd 259 under an account without root: the unit went active on the
 * message, from a script and from a compiled binary (`bun build --compile`) alike.
 *
 * `bun:ffi` is loaded only when a socket is named, so the module loads in Node and outside systemd
 * and answers there without touching the C library.
 */

import { loadOnDemand } from '../../../src/load-on-demand.ts';

export type SystemdNotifyOutcome =
  /** systemd read the message. */
  | { status: 'sent' }
  /** No `NOTIFY_SOCKET`: nothing waits for the message (local run, a `Type=simple` unit). */
  | { status: 'not-supervised' }
  /** A socket is named, and the message could not be sent; `reason` says why. */
  | { status: 'failed'; reason: string };

type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

const AF_UNIX = 1;
const SOCK_DGRAM = 2;
const SOCK_CLOEXEC = 0o2000000;
const MSG_NOSIGNAL = 0x4000;
/** `sizeof(struct sockaddr_un)` on Linux: a 2-byte family and a 108-byte path. */
const SOCKADDR_UN_BYTES = 110;
const SUN_PATH_BYTES = 108;

interface NotifyLibrary {
  socket(domain: number, type: number, protocol: number): number;
  sendto(
    fd: number,
    message: Uint8Array,
    length: number,
    flags: number,
    address: Uint8Array,
    addressLength: number,
  ): number;
  close(fd: number): number;
  /** The calling thread's `errno`, read right after a call that failed. */
  errno(): number;
}

let library: Promise<NotifyLibrary> | null = null;

/**
 * The three libc calls, loaded once. A dynamic import, because `bun:ffi` exists only in Bun and
 * this module is loaded by every application that binds its release, under Node too.
 */
function notifyLibrary(): Promise<NotifyLibrary> {
  library ??= (async () => {
    // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
    const { dlopen, FFIType, ptr, read } = await loadOnDemand(() => import('bun:ffi'));
    /* glibc's soname; a C library of another name (musl) fails here, and the failure names it. */
    const { symbols } = dlopen('libc.so.6', {
      socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      sendto: {
        args: [
          FFIType.i32,
          FFIType.ptr,
          FFIType.u64,
          FFIType.i32,
          FFIType.ptr,
          FFIType.u32,
        ],
        returns: FFIType.i64,
      },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
      __errno_location: { args: [], returns: FFIType.ptr },
    });
    return {
      socket: (domain, type, protocol) => symbols.socket(domain, type, protocol),
      sendto: (fd, message, length, flags, address, addressLength) =>
        Number(
          symbols.sendto(fd, ptr(message), length, flags, ptr(address), addressLength),
        ),
      close: (fd) => symbols.close(fd),
      errno: () => {
        const location = symbols.__errno_location();
        return location === null ? -1 : read.i32(location, 0);
      },
    };
  })();
  return library;
}

/** `struct sockaddr_un` for the socket systemd named, and how many of its bytes count. */
function socketAddress(target: string): { address: Uint8Array; length: number } | string {
  const abstract = target.startsWith('@');
  if (!abstract && !target.startsWith('/'))
    return `NOTIFY_SOCKET is neither a path nor an abstract name: ${target}`;
  const name = new TextEncoder().encode(abstract ? target.slice(1) : target);
  /* An abstract name starts with a NUL byte and has no terminator; a path has a terminator. */
  const pathBytes = name.length + 1;
  if (pathBytes > SUN_PATH_BYTES)
    return 'NOTIFY_SOCKET is longer than a unix socket path';
  const address = new Uint8Array(SOCKADDR_UN_BYTES);
  new DataView(address.buffer).setUint16(0, AF_UNIX, true);
  address.set(name, abstract ? 3 : 2);
  return { address, length: 2 + pathBytes };
}

/**
 * The process's environment: `Bun.env` under Bun, and under Node the one Node keeps, so that a
 * socket systemd named there is refused by name rather than read as no socket at all.
 */
function processEnvironment(): RuntimeEnvironment {
  if (typeof Bun !== 'undefined') return Bun.env;
  // biome-ignore lint/style/noProcessEnv: Node has no Bun.env, and this branch exists for Node.
  return process.env;
}

/**
 * Sends `state` (`READY=1`, `STATUS=…`, one assignment per line) to the socket systemd named.
 *
 * Never throws: a process that cannot tell systemd it is ready is failed by systemd when its start
 * budget runs out, with a reason, and the caller decides whether its own start fails sooner.
 */
export async function notifySystemd(
  state: string,
  environment?: RuntimeEnvironment,
): Promise<SystemdNotifyOutcome> {
  const target = environment?.NOTIFY_SOCKET ?? processEnvironment().NOTIFY_SOCKET;
  if (!target) return { status: 'not-supervised' };
  if (typeof Bun === 'undefined')
    return {
      status: 'failed',
      reason:
        'Node is not supported: the systemd handshake is sent through bun:ffi, so run the application under Bun',
    };
  const address = socketAddress(target);
  if (typeof address === 'string') return { status: 'failed', reason: address };
  let calls: NotifyLibrary;
  try {
    calls = await notifyLibrary();
  } catch (error) {
    library = null;
    return {
      status: 'failed',
      reason: `the C library (libc.so.6, glibc) could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const message = new TextEncoder().encode(state);
  const fd = calls.socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return {
      status: 'failed',
      reason: `socket(AF_UNIX, SOCK_DGRAM) failed: errno ${calls.errno()}`,
    };
  try {
    const sent = calls.sendto(
      fd,
      message,
      message.length,
      MSG_NOSIGNAL,
      address.address,
      address.length,
    );
    if (sent === message.length) return { status: 'sent' };
    return {
      status: 'failed',
      reason:
        sent < 0
          ? `sendto ${target} failed: errno ${calls.errno()}`
          : `sendto ${target} sent ${sent} of ${message.length} bytes`,
    };
  } finally {
    calls.close(fd);
  }
}

/** Tells systemd the process is ready (`READY=1`); see `notifySystemd`. */
export function notifySystemdReady(
  environment?: RuntimeEnvironment,
): Promise<SystemdNotifyOutcome> {
  return notifySystemd('READY=1', environment);
}

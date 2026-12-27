import { createConnection } from 'node:net';
import path from 'node:path';
import { isMissing, lstatOrNull } from '../../../../src/fs-presence.ts';

export type WireSocketState = {
  socket: 'listening' | 'absent' | 'stale' | 'not-private' | 'unavailable';
  socketReason?: string;
  /**
   * A socket wider than `0600` in a directory only its owner reaches: nobody else can connect to it
   * there, and a service that narrows its mode right after `listen` has not done so yet.
   */
  narrowing?: true;
};

function unavailable(error: unknown): WireSocketState {
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : 'io-failed';
  return { socket: 'unavailable', socketReason: code };
}

/** What one bounded, payload-free connection to a socket finds. */
export function probeUnixSocket(socketPath: string): Promise<WireSocketState> {
  return new Promise((resolve) => {
    let settled = false;
    const connection = createConnection(socketPath);
    const finish = (answer: WireSocketState) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      connection.destroy();
      resolve(answer);
    };
    const deadline = setTimeout(
      () => finish({ socket: 'unavailable', socketReason: 'timeout' }),
      500,
    );
    connection.once('connect', () => finish({ socket: 'listening' }));
    connection.once('error', (error: NodeJS.ErrnoException) =>
      finish(
        isMissing(error)
          ? { socket: 'absent' }
          : error.code === 'ECONNREFUSED'
            ? { socket: 'stale' }
            : unavailable(error),
      ),
    );
  });
}

/** A private socket is listening only when the probe connects. */
export async function wireSocketState(socketPath: string): Promise<WireSocketState> {
  try {
    const socket = await lstatOrNull(socketPath);
    if (socket === null) return { socket: 'absent' };
    const directory = await lstatOrNull(path.dirname(socketPath));
    if (
      !socket.isSocket() ||
      !directory?.isDirectory() ||
      directory.isSymbolicLink() ||
      directory.uid !== socket.uid ||
      (directory.mode & 0o077) !== 0
    )
      return { socket: 'not-private' };
    if ((socket.mode & 0o077) !== 0)
      return {
        socket: 'not-private',
        narrowing: true,
        socketReason: `mode ${(socket.mode & 0o777).toString(8)}`,
      };
  } catch (error) {
    return unavailable(error);
  }
  return probeUnixSocket(socketPath);
}

/** The service's socket did not become one a declaration may bind: absent too long, unsafe, stale or unreadable. */
export class WireServiceSocketRefusal extends Error {}

/**
 * Wait for a service's socket to listen. An absent socket can still appear, and one still narrowing
 * its mode in its owner's private directory can still become private, so both are waited for until
 * the deadline: the narrowing one is then refused `not-private` with the mode it kept. An unsafe
 * directory, a stale or an unreadable socket require explicit repair and are refused at once.
 */
export async function waitForWireSocket(
  socketPath: string,
  waitMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (true) {
    const state = await wireSocketState(socketPath);
    if (state.socket === 'listening') return;
    const refusal = () =>
      new WireServiceSocketRefusal(
        `wire-service-socket-${state.socket}: ${socketPath}${state.socketReason ? `: ${state.socketReason}` : ''}`,
      );
    if (state.socket !== 'absent' && state.narrowing !== true) throw refusal();
    if (Date.now() >= deadline)
      throw state.narrowing
        ? refusal()
        : new WireServiceSocketRefusal(`wire-service-socket-timeout: ${socketPath}`);
    await Bun.sleep(Math.min(50, Math.max(0, deadline - Date.now())));
  }
}

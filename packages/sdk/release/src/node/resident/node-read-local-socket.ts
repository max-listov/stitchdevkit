import { createServer, type Server, type Socket } from 'node:net';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import {
  type createResidentNodeReadProcessor,
  errorResponse,
} from './node-read-processor.ts';
import { MAX_RESIDENT_NODE_READ_REQUEST_BYTES } from './node-read-request.ts';
import {
  NODE_READ_SOCKET_GROUP,
  readUnixPeerCredentials,
  resolveSystemGroupId,
} from './peer-credentials.ts';
import { endSocketSafely, reportPeerSocketError } from './peer-socket-error.ts';
import { listenResidentSocket } from './socket-listen.ts';
import type { createResidentSocketOwnership } from './socket-ownership.ts';

/**
 * The resident's local socket: one request line in, one response line out.
 *
 * When running as root on Linux and the `stitchdevkit-read` group exists, the read socket is
 * atomically chowned to `root:stitchdevkit-read` (`0660`) and its parent directory to `0750`
 * `root:stitchdevkit-read`, while mutating sockets in the same directory remain `root:root`.
 * Peer UID/GID/PID are captured via `SO_PEERCRED` when available for read audit attribution.
 */
export async function listenLocalReadSocket(input: {
  socketPath: string;
  ownership: ReturnType<typeof createResidentSocketOwnership>;
  processRequest: ReturnType<typeof createResidentNodeReadProcessor>;
  socketGid?: number | null;
}): Promise<{ server: Server; inFlight: () => number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const answering = new Set<Promise<void>>();
  const server = createServer((socket: Socket) => {
    sockets.add(socket);
    socket.on('error', (error: unknown) =>
      reportPeerSocketError('resident-local-socket', error),
    );
    socket.once('close', () => sockets.delete(socket));
    const peerCredentialsPromise = readUnixPeerCredentials(socket);
    socket.setEncoding('utf8');
    let received = '';
    let handled = false;
    socket.on('data', (chunk: string) => {
      if (handled) return;
      received += chunk;
      if (Buffer.byteLength(received) > MAX_RESIDENT_NODE_READ_REQUEST_BYTES) {
        handled = true;
        const requestId = '00000000-0000-4000-8000-000000000000';
        endSocketSafely(
          'resident-local-socket',
          socket,
          `${JSON.stringify(errorResponse(requestId, 'refused', 'request-oversized'))}\n`,
        );
        return;
      }
      const newline = received.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      const raw = parseJsonOrNull(received.slice(0, newline));
      /* The local socket carries no ingress envelope, so `caller` stays null; peer UID is audited via SO_PEERCRED. */
      const answer = peerCredentialsPromise
        .then((peerCredentials) =>
          input.processRequest(null, raw, 'unix', { peerCredentials }),
        )
        .then((response) => {
          endSocketSafely(
            'resident-local-socket',
            socket,
            `${JSON.stringify(response)}\n`,
          );
        })
        .catch((error: unknown) => {
          reportPeerSocketError('resident-local-socket', error);
          if (!socket.destroyed) socket.destroy();
        });
      answering.add(answer);
      void answer.finally(() => answering.delete(answer));
    });
  });

  const resolvedGid =
    input.socketGid !== undefined
      ? input.socketGid
      : process.getuid?.() === 0
        ? await resolveSystemGroupId(NODE_READ_SOCKET_GROUP)
        : null;

  server.once('listening', () => {
    server.on('error', (error: unknown) =>
      reportPeerSocketError('resident-local-server', error),
    );
  });

  await listenResidentSocket({
    server,
    file: input.socketPath,
    label: 'resident-node-read',
    ownership: input.ownership,
    ...(resolvedGid !== null ? { socketGid: resolvedGid, parentGid: resolvedGid } : {}),
  });
  return {
    server,
    inFlight: () => answering.size,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        const forced = setTimeout(() => {
          for (const socket of sockets) socket.destroy();
        }, 250);
        server.close((error) => {
          clearTimeout(forced);
          if (error && !('code' in error && error.code === 'ERR_SERVER_NOT_RUNNING'))
            reject(error);
          else resolve();
        });
      });
      await Promise.allSettled(answering);
      await input.ownership.remove(input.socketPath);
    },
  };
}

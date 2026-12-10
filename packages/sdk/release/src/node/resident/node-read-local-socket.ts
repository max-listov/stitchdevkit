import { createServer, type Server, type Socket } from 'node:net';
import { parseJsonOrNull } from '../../../../src/index.ts';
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
        socket.end(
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
          socket.end(`${JSON.stringify(response)}\n`);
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
          if (error) reject(error);
          else resolve();
        });
      });
      await Promise.allSettled(answering);
      await input.ownership.remove(input.socketPath);
    },
  };
}

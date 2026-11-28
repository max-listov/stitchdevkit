import { createServer, type Server, type Socket } from 'node:net';
import { parseJsonOrNull } from '../../../../src/index.ts';
import {
  type createResidentNodeReadProcessor,
  errorResponse,
} from './node-read-processor.ts';
import { MAX_RESIDENT_NODE_READ_REQUEST_BYTES } from './node-read-request.ts';
import { listenResidentSocket } from './socket-listen.ts';
import type { createResidentSocketOwnership } from './socket-ownership.ts';

/**
 * The resident's local socket: one request line in, one response line out.
 *
 * Shutdown waits for the answers still being computed the way the HTTP ingress waits
 * for its handlers: `stopped` is written only after the last audit append of this
 * life, not while one is still open.
 */
export async function listenLocalReadSocket(input: {
  socketPath: string;
  ownership: ReturnType<typeof createResidentSocketOwnership>;
  processRequest: ReturnType<typeof createResidentNodeReadProcessor>;
}): Promise<{ server: Server; inFlight: () => number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const answering = new Set<Promise<void>>();
  const server = createServer((socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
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
      /* The local socket carries no ingress envelope, so nobody is named. */
      const answer = input.processRequest(null, raw).then((response) => {
        socket.end(`${JSON.stringify(response)}\n`);
      });
      answering.add(answer);
      void answer.finally(() => answering.delete(answer));
    });
  });
  await listenResidentSocket({
    server,
    file: input.socketPath,
    label: 'resident-node-read',
    ownership: input.ownership,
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

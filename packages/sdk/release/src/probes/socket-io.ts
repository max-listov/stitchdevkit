import { z } from 'zod';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { RequestHeadersSchema } from '../contract/http-headers.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';
import {
  type ReleaseProbeFailure,
  semanticProbeFailure,
  transientTransportFailure,
} from '../release/probe-failure.ts';

// With lib.dom present, Bun's ambient types select the browser constructor and hide
// its native headers option. This declaration describes the actual Bun constructor.
declare const WebSocket: {
  new (url: string, options?: Bun.WebSocketOptions): globalThis.WebSocket;
};

/*
 * Engine.IO frames the handshake as packet type `0` (OPEN) followed by a JSON
 * payload, and the server sends it first, before it is asked anything, so `0{`
 * as the first frame is the server saying it accepted the connection.
 * https://socket.io/docs/v4/engine-io-protocol/
 */
const ENGINE_IO_OPEN_PREFIX = '0{';
const HANDSHAKE_TIMEOUT_MS = 10_000;

export function createSocketIoProbe(input: {
  id: string;
  dependsOn?: string[];
  url: string;
  requestHeaders?: Record<string, string>;
  phase: ReleaseProbe['phase'];
}): ReleaseProbe {
  const config = z
    .strictObject({
      id: z.string().min(1),
      dependsOn: z.array(z.string().min(1)).default([]),
      url: z.url(),
      requestHeaders: RequestHeadersSchema.optional(),
      phase: ReleaseProbePhaseSchema,
    })
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    retry: { maxAttempts: 3, backoffMs: [250, 750], budgetMs: 3_000 },
    verify: () =>
      new Promise<undefined>((resolve, reject) => {
        const socket =
          config.requestHeaders === undefined
            ? new WebSocket(config.url)
            : new WebSocket(config.url, { headers: config.requestHeaders });
        const timer = setTimeout(() => {
          socket.close();
          reject(
            transientTransportFailure({
              message: 'Socket.IO Engine.IO handshake timed out',
            }),
          );
        }, HANDSHAKE_TIMEOUT_MS);
        const fail = (failure: ReleaseProbeFailure) => {
          clearTimeout(timer);
          reject(failure);
        };
        socket.onmessage = (event) => {
          if (
            typeof event.data === 'string' &&
            event.data.startsWith(ENGINE_IO_OPEN_PREFIX)
          ) {
            clearTimeout(timer);
            socket.close();
            resolve(undefined);
            return;
          }
          /* Not retried: an endpoint whose first frame is not OPEN is not an Engine.IO server. */
          socket.close();
          fail(
            semanticProbeFailure({
              message:
                'Socket.IO endpoint answered with something other than the Engine.IO OPEN packet',
            }),
          );
        };
        socket.onerror = () =>
          fail(
            transientTransportFailure({
              message: 'Socket.IO Engine.IO handshake failed',
            }),
          );
        socket.onclose = () =>
          fail(
            transientTransportFailure({
              message:
                'Socket.IO endpoint closed the connection before the Engine.IO OPEN packet',
            }),
          );
      }),
  };
}

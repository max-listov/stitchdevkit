import { createConnection } from 'node:net';
import { isMissing } from '../../../../src/fs-presence.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { fittingSocketPath } from '../../system/unix-socket-path.ts';
import {
  type NodeReadDeliveryFailureCode,
  NodeReadDeliveryFailureError,
} from '../read/read-only-client.ts';
import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from './node-read-limits.ts';

export class ResidentNodeReadUnavailableError extends NodeReadDeliveryFailureError {
  constructor(message: string, code: NodeReadDeliveryFailureCode = 'source-unavailable') {
    super({ category: 'transport', code, message });
    this.name = 'ResidentNodeReadUnavailableError';
  }
}

/** How long a read of the resident socket waits for its answer when the caller names no bound. */
export const RESIDENT_SOCKET_READ_TIMEOUT_MS = 2_000;

export async function readResidentSocketFrame(
  request: object,
  input: {
    socketPath?: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<unknown> {
  const socketPath = input.socketPath ?? hostAppsPlatformPaths({}).residentReadSocket;
  const timeoutMs = input.timeoutMs ?? RESIDENT_SOCKET_READ_TIMEOUT_MS;
  const maxResponseBytes =
    input.maxResponseBytes ?? MAX_RESIDENT_NODE_READ_RESPONSE_BYTES;
  if (timeoutMs <= 0) throw new Error('resident-node-read-timeout-invalid');
  if (maxResponseBytes <= 0) throw new Error('resident-node-read-response-limit-invalid');
  if (maxResponseBytes > MAX_RESIDENT_NODE_READ_RESPONSE_BYTES) {
    throw new Error('resident-node-read-response-limit-exceeds-owner');
  }
  if (input.signal?.aborted) {
    throw new ResidentNodeReadUnavailableError('resident read cancelled', 'cancelled');
  }
  const reach = await fittingSocketPath(socketPath, 'resident-node-read').catch(
    (cause: unknown) => {
      throw new ResidentNodeReadUnavailableError(
        cause instanceof Error ? cause.message : String(cause),
        'source-unavailable',
      );
    },
  );
  /* The kernel resolves the short link at connect; the link is not needed after that. */
  return new Promise((resolve, reject) => {
    const socket = createConnection(reach.path);
    const released = () => void reach.release();
    socket.once('connect', released);
    socket.once('close', released);
    let settled = false;
    let received = '';
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      input.signal?.removeEventListener('abort', cancel);
      socket.destroy();
      action();
    };
    const deadline = setTimeout(() => {
      finish(() =>
        reject(
          new ResidentNodeReadUnavailableError('resident read timed out', 'timeout'),
        ),
      );
    }, timeoutMs);
    const cancel = () =>
      finish(() =>
        reject(
          new ResidentNodeReadUnavailableError('resident read cancelled', 'cancelled'),
        ),
      );
    input.signal?.addEventListener('abort', cancel, { once: true });
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (Buffer.byteLength(received) > maxResponseBytes) {
        finish(() =>
          reject(
            new NodeReadDeliveryFailureError({
              category: 'limit',
              code: 'response-oversized',
              message: 'resident-node-read-response-oversized',
            }),
          ),
        );
        return;
      }
      const newline = received.indexOf('\n');
      if (newline < 0) return;
      const trailing = received.slice(newline + 1);
      if (trailing.trim().length > 0) {
        finish(() =>
          reject(
            new NodeReadDeliveryFailureError({
              category: 'framing',
              code: 'response-trailing-frame',
              message: 'resident-node-read-response-trailing-frame',
            }),
          ),
        );
        return;
      }
      finish(() => {
        try {
          resolve(JSON.parse(received.slice(0, newline)));
        } catch (error) {
          reject(
            error instanceof SyntaxError
              ? new NodeReadDeliveryFailureError({
                  category: 'framing',
                  code: 'response-invalid-json',
                  message: 'resident-node-read-response-invalid-json',
                })
              : error,
          );
        }
      });
    });
    socket.once('error', (error: NodeJS.ErrnoException) =>
      finish(() =>
        reject(
          isMissing(error)
            ? new ResidentNodeReadUnavailableError(
                'resident read socket is absent',
                'source-absent',
              )
            : ['ECONNREFUSED', 'ECONNRESET'].includes(error.code ?? '')
              ? new ResidentNodeReadUnavailableError(
                  'resident read socket is unavailable',
                  'source-unavailable',
                )
              : error,
        ),
      ),
    );
    socket.once('end', () => {
      if (!settled) {
        finish(() =>
          reject(
            new ResidentNodeReadUnavailableError(
              'resident read ended without reply',
              'source-unavailable',
            ),
          ),
        );
      }
    });
  });
}

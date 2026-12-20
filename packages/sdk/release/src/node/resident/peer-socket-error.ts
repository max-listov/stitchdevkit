import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import { writeFdSyncSafely } from './lifecycle-line.ts';

const PEER_DISCONNECT_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNABORTED',
  'ABORT_ERR',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'HPE_INVALID_EOF_STATE',
]);

/** Whether a socket or HTTP stream error is an expected client disconnect. */
function isPeerDisconnectError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  const code = errnoCodeOf(error);
  return code !== undefined && PEER_DISCONNECT_CODES.has(code);
}

/**
 * Absorb expected client disconnect errors quietly and log unexpected socket errors to stderr
 * without letting an unhandled EventEmitter `'error'` taint the resident's exit status.
 */
export function reportPeerSocketError(label: string, error: unknown): void {
  if (isPeerDisconnectError(error)) return;
  writeFdSyncSafely(2, `${label}: ${describeFailure(error)}\n`);
}

/** End a Unix peer socket only while it is still open and writable. */
export function endSocketSafely(label: string, socket: Socket, payload?: string): void {
  if (socket.destroyed || !socket.writable || socket.writableEnded) return;
  try {
    if (payload === undefined) socket.end();
    else socket.end(payload);
  } catch (error) {
    reportPeerSocketError(label, error);
  }
}

/** Finish an HTTP response only while the connection is still open and unended. */
export function endResponseSafely(
  label: string,
  response: ServerResponse,
  options?: {
    statusCode?: number;
    headers?: Record<string, string>;
    body?: Buffer;
  },
): void {
  if (response.destroyed || response.writableEnded) return;
  try {
    if (!response.headersSent && options?.statusCode !== undefined) {
      if (options.headers) response.writeHead(options.statusCode, options.headers);
      else response.writeHead(options.statusCode);
    }
    if (options?.body !== undefined) response.end(options.body);
    else response.end();
  } catch (error) {
    reportPeerSocketError(label, error);
  }
}

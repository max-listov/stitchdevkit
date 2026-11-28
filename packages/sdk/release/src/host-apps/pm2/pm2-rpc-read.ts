/// <reference path="./pm2-rpc-libraries.d.ts" />
import { lstat, realpath } from 'node:fs/promises';
import { Socket } from 'node:net';
import path from 'node:path';
import axonModule from 'pm2-axon';
import rpcModule from 'pm2-axon-rpc';
import { z } from 'zod';

/** Why a PM2 read failed; `cause` keeps the transport's own error when there is one. */
type Pm2ReadErrorCode =
  | 'pm2-read-package-unavailable'
  | 'pm2-read-package-unverified'
  | 'pm2-read-scope-invalid'
  | 'pm2-read-scope-symlink'
  | 'pm2-read-scope-owner-mismatch'
  | 'pm2-read-socket-owner-mismatch'
  | 'pm2-read-socket-drift'
  | 'pm2-read-transport-unrecognised'
  | 'pm2-read-existing-daemon-unavailable'
  | 'pm2-read-cancelled'
  | 'pm2-read-timeout'
  | 'pm2-read-disconnected'
  | 'pm2-read-output-budget';

export class Pm2ReadError extends Error {
  constructor(
    readonly code: Pm2ReadErrorCode,
    options?: { cause: unknown },
  ) {
    super(code, options);
    this.name = 'Pm2ReadError';
  }
}

interface NativeSocket {
  /** The axon socket's connected transports; the read accepts exactly one. */
  readonly socks: unknown;
  once(event: string, listener: (...values: unknown[]) => void): unknown;
  set(key: string, value: number): unknown;
  connect(address: { path: string }): unknown;
  close(): unknown;
}
interface NativeRpc {
  call(
    method: string,
    parameters: object,
    callback: (error: unknown, result: unknown) => void,
  ): unknown;
}
const SocketSchema = z.custom<NativeSocket>(
  (value) =>
    value !== null &&
    typeof value === 'object' &&
    ['once', 'set', 'connect', 'close'].every(
      (key) => typeof Reflect.get(value, key) === 'function',
    ),
);
const NativeSocketsSchema = z.array(z.instanceof(Socket)).max(1);
const RpcSchema = z.custom<NativeRpc>(
  (value) =>
    value !== null &&
    typeof value === 'object' &&
    typeof Reflect.get(value, 'call') === 'function',
);
const AxonSchema = z.object({
  socket: z.custom<(kind: string) => unknown>((value) => typeof value === 'function'),
});
const RpcLibrarySchema = z.object({
  Client: z.custom<new (socket: NativeSocket) => unknown>(
    (value) => typeof value === 'function',
  ),
});

/** Verify the declared PM2 installation; its internal modules are never executed. */
export async function resolvePm2RpcPackage(executable = 'pm2'): Promise<string> {
  const resolved = path.isAbsolute(executable)
    ? executable
    : Bun.which(executable, { PATH: '/usr/local/bin:/usr/bin:/bin' });
  if (!resolved) throw new Pm2ReadError('pm2-read-package-unavailable');
  const entry = await realpath(resolved);
  const root = path.dirname(path.dirname(entry));
  if (path.basename(entry) !== 'pm2' || path.basename(path.dirname(entry)) !== 'bin')
    throw new Pm2ReadError('pm2-read-package-unverified');
  return root;
}

interface Pm2MonitorReadInput {
  managerScope: string;
  osUid: number;
  executable?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

/**
 * The daemon's own list, as it answers it, before any row is judged: a reader that keeps the
 * rows it cannot parse beside the ones it can (the host inventory) judges them itself.
 */
export function readPm2MonitorRows(input: Pm2MonitorReadInput): Promise<unknown> {
  return readPm2Rpc(input, 'getMonitorData');
}

/** The existing exact daemon's advertised version; this cannot bootstrap or update it. */
export async function readPm2DaemonVersion(input: Pm2MonitorReadInput): Promise<string> {
  return z
    .string()
    .min(1)
    .parse(await readPm2Rpc(input, 'getVersion'));
}

async function readPm2Rpc(
  input: Pm2MonitorReadInput,
  method: 'getMonitorData' | 'getVersion',
): Promise<unknown> {
  const timeoutMs = input.timeoutMs ?? 10000;
  const maxBytes = input.maxBytes ?? 4 * 1024 * 1024;
  if (
    !path.isAbsolute(input.managerScope) ||
    path.resolve(input.managerScope) !== input.managerScope ||
    !Number.isSafeInteger(input.osUid) ||
    input.osUid < 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 60000 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    maxBytes > 16 * 1024 * 1024
  )
    throw new Pm2ReadError('pm2-read-scope-invalid');
  input.signal?.throwIfAborted();
  if ((await realpath(input.managerScope)) !== input.managerScope)
    throw new Pm2ReadError('pm2-read-scope-symlink');
  const directory = await lstat(input.managerScope);
  if (
    !directory.isDirectory() ||
    directory.uid !== input.osUid ||
    directory.mode & 0o0022
  )
    throw new Pm2ReadError('pm2-read-scope-owner-mismatch');
  const file = path.join(input.managerScope, 'rpc.sock');
  const before = await lstat(file);
  if (!before.isSocket() || before.uid !== input.osUid || before.mode & 0o0002)
    throw new Pm2ReadError('pm2-read-socket-owner-mismatch');
  // Refuses an unverifiable PM2 installation; the transport itself is the bundled one,
  // so the resolved package root is not needed here.
  await resolvePm2RpcPackage(input.executable);
  const axon = AxonSchema.parse(axonModule);
  const rpc = RpcLibrarySchema.parse(rpcModule);
  const socket = SocketSchema.parse(axon.socket('req'));
  socket.set('retry timeout', 0);
  socket.set('retry max timeout', 0);
  const client = RpcSchema.parse(new rpc.Client(socket));
  const raw: unknown = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (failure: Pm2ReadError | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', abort);
      socket.close();
      if (failure) reject(failure);
      else resolve(value);
    };
    const daemonUnavailable = (cause: unknown) =>
      cause instanceof Pm2ReadError
        ? cause
        : new Pm2ReadError('pm2-read-existing-daemon-unavailable', { cause });
    const abort = () => finish(new Pm2ReadError('pm2-read-cancelled'));
    const timer = setTimeout(
      () => finish(new Pm2ReadError('pm2-read-timeout')),
      timeoutMs,
    );
    input.signal?.addEventListener('abort', abort, { once: true });
    socket.once('error', (cause) => finish(daemonUnavailable(cause)));
    // axon reports a refused connection only as 'socket error', then closes without retrying.
    let transportError: unknown;
    let connected = false;
    socket.once('socket error', (cause) => {
      transportError = cause;
    });
    socket.once('close', () =>
      finish(
        new Pm2ReadError(
          connected ? 'pm2-read-disconnected' : 'pm2-read-existing-daemon-unavailable',
          transportError === undefined ? undefined : { cause: transportError },
        ),
      ),
    );
    socket.once('connect', () => {
      connected = true;
      void (async () => {
        let received = 0;
        const nativeSockets = NativeSocketsSchema.safeParse(socket.socks);
        if (!nativeSockets.success)
          throw new Pm2ReadError('pm2-read-transport-unrecognised', {
            cause: nativeSockets.error,
          });
        for (const native of nativeSockets.data)
          native.prependListener('data', (data: Buffer) => {
            received += data.byteLength;
            if (received > maxBytes) finish(new Pm2ReadError('pm2-read-output-budget'));
          });
        const current = await lstat(file);
        if (
          current.dev !== before.dev ||
          current.ino !== before.ino ||
          current.uid !== before.uid ||
          !current.isSocket()
        )
          throw new Pm2ReadError('pm2-read-socket-drift');
        client.call(method, {}, (cause, value) =>
          cause ? finish(daemonUnavailable(cause)) : finish(null, value),
        );
      })().catch((cause: unknown) => finish(daemonUnavailable(cause)));
    });
    try {
      if (input.signal?.aborted) abort();
      // Axon passes options objects to net.Socket.connect unchanged. A string takes its
      // URL parser branch, which both deprecates url.parse and changes Unix path bytes.
      else socket.connect({ path: file });
    } catch (cause) {
      finish(daemonUnavailable(cause));
    }
  });
  if (Buffer.byteLength(JSON.stringify(raw)) > maxBytes)
    throw new Pm2ReadError('pm2-read-output-budget');
  return raw;
}

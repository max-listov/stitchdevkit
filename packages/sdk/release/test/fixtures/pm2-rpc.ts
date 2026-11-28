import { chmod, chown, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { resolvePm2RpcPackage } from '../../src/host-apps/pm2/pm2-rpc-read.ts';

interface NativeFixtureSocket {
  bind(file: string): unknown;
  once(event: string, listener: () => void): unknown;
  close(): unknown;
}
interface NativeFixtureServer {
  expose(
    name: string,
    callback: (
      parameters: unknown,
      reply: (error: unknown, rows?: unknown) => void,
    ) => void,
  ): unknown;
}
const SocketSchema = z.custom<NativeFixtureSocket>(
  (value) =>
    value !== null &&
    typeof value === 'object' &&
    ['bind', 'close', 'once'].every(
      (key) => typeof Reflect.get(value, key) === 'function',
    ),
);
const LibrarySchema = z.object({
  socket: z.custom<(kind: string) => unknown>((value) => typeof value === 'function'),
});
const RpcSchema = z.object({
  Server: z.custom<new (socket: NativeFixtureSocket) => NativeFixtureServer>(
    (value) => typeof value === 'function',
  ),
});

/** Actual primary PM2 RPC transport without constructing or launching a PM2 daemon. */
export async function nativePm2RpcFixture(input: {
  managerScope: string;
  osUid: number;
  readRows: () => Promise<unknown>;
}) {
  const root = await resolvePm2RpcPackage();
  const require = createRequire(import.meta.url);
  const axon = LibrarySchema.parse(require(path.join(root, 'modules/pm2-axon')));
  const rpc = RpcSchema.parse(require(path.join(root, 'modules/pm2-axon-rpc')));
  const socket = SocketSchema.parse(axon.socket('rep'));
  const server = new rpc.Server(socket);
  let calls = 0;
  server.expose('getMonitorData', (_, reply) => {
    calls++;
    void input.readRows().then(
      (rows) => reply(null, rows),
      (error: unknown) => reply(error),
    );
  });
  await mkdir(input.managerScope, { recursive: true });
  await chmod(input.managerScope, 0o700);
  const file = path.join(input.managerScope, 'rpc.sock');
  await new Promise<void>((resolve) => {
    socket.once('bind', resolve);
    socket.bind(file);
  });
  await chmod(file, 0o600);
  if (process.getuid?.() === 0) {
    await chown(input.managerScope, input.osUid, input.osUid);
    await chown(file, input.osUid, input.osUid);
  }
  return {
    executable: path.join(root, 'bin/pm2'),
    calls: () => calls,
    close: () => socket.close(),
  };
}

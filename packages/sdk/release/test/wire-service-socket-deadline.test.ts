import { expect, mock, test } from 'bun:test';
import { chmod } from 'node:fs/promises';
import net, { Socket } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { wireSocketState } from '../src/node/service/socket-state.ts';

const tempRoot = temporaryRoots();

test('an OS connection that never settles has a deadline and its socket is destroyed', async () => {
  const root = await tempRoot.shortRoot('wsd-');
  await chmod(root, 0o700);
  const file = path.join(root, 's');
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(file, resolve));
  await chmod(file, 0o600);
  const sockets: Socket[] = [];
  mock.module('node:net', () => ({
    ...net,
    createConnection: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    },
  }));
  const started = Date.now();
  try {
    expect(await wireSocketState(file)).toEqual({
      socket: 'unavailable',
      socketReason: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(sockets).toHaveLength(1);
    expect(sockets.every((socket) => socket.destroyed)).toBe(true);
  } finally {
    mock.module('node:net', () => net);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

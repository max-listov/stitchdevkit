import { afterEach, expect, test } from 'bun:test';
import { lstat, rename, unlink } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createResidentSocketOwnership } from '../src/node/resident/socket-ownership.ts';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
});
const tempRoot = temporaryRoots();
async function bind(socket: string) {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return server;
}

test('a lost required endpoint is detected and cleanup does not remove its replacement', async () => {
  const root = await tempRoot('socket-owner-');
  const socket = path.join(root, 'resident.sock');
  await bind(socket);
  const owner = createResidentSocketOwnership();
  await owner.remember(socket);
  const lost = owner.watch(10);
  await rename(socket, `${socket}.old`);
  await bind(socket);
  // sleeps: the bound of a race that reports a lost socket the owner never noticed.
  expect(await Promise.race([lost, Bun.sleep(500).then(() => 'timeout')])).toBe(
    'resident-required-socket-lost',
  );
  await owner.remove(socket);
  expect((await lstat(socket)).isSocket()).toBe(true);
  owner.stop();
});

test('ownership cleanup only removes its own bound socket and detects unlink', async () => {
  const root = await tempRoot('socket-owner-');
  const socket = path.join(root, 'resident.sock');
  await bind(socket);
  const owner = createResidentSocketOwnership();
  await owner.remember(socket);
  const lost = owner.watch(10);
  await unlink(socket);
  // sleeps: the bound of a race that reports a lost socket the owner never noticed.
  expect(await Promise.race([lost, Bun.sleep(500).then(() => 'timeout')])).toBe(
    'resident-required-socket-lost',
  );
  await owner.remove(socket);
  owner.stop();
});

test('closing an old real server cannot unlink the socket of its successor', async () => {
  const root = await tempRoot('socket-close-');
  const socket = path.join(root, 'resident.sock');
  const old = createServer();
  const owner = createResidentSocketOwnership();
  await owner.bind(old, socket);
  await unlink(socket);
  await bind(socket);
  await new Promise<void>((resolve) => old.close(() => resolve()));
  await owner.remove(socket);
  expect((await lstat(socket)).isSocket()).toBe(true);
});

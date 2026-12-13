import { expect, test } from 'bun:test';
import { chmod } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { waitForWireSocket } from '../src/node/service/socket-state.ts';

const tempRoot = temporaryRoots();

/** A listener on `file`, born with the rights the umask gives (`0755` under `022`). */
async function listening(file: string): Promise<Server> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(file, resolve));
  return server;
}

function closed(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/*
 * A service that narrows its socket with `chmod` right after `listen` leaves it wider for a moment.
 * In a directory only its owner reaches nobody else can connect to it meanwhile, so activation
 * waits for it within the same deadline instead of failing a release that would have succeeded;
 * a socket that stays wider is refused when the deadline comes, with the mode it kept, and one in a
 * directory others reach is refused at once.
 */
test('a socket still narrowing its mode in a private directory is waited for, and one that stays wide is refused', async () => {
  const root = await tempRoot.shortRoot('wsn-');
  await chmod(root, 0o700);
  const narrowing = path.join(root, 'n');
  const server = await listening(narrowing);
  try {
    const waited = waitForWireSocket(narrowing, 10_000);
    // sleeps: the moment between `listen` and the service's own `chmod`, which the wait outlasts.
    await Bun.sleep(100);
    await chmod(narrowing, 0o600);
    await waited;
  } finally {
    await closed(server);
  }

  const wide = path.join(root, 'w');
  const stays = await listening(wide);
  /* The mode the socket keeps is this test's, not the umask of whoever runs it. */
  await chmod(wide, 0o755);
  try {
    await expect(waitForWireSocket(wide, 300)).rejects.toThrow(
      `wire-service-socket-not-private: ${wide}: mode 755`,
    );
  } finally {
    await closed(stays);
  }

  const shared = await tempRoot.shortRoot('wss-');
  await chmod(shared, 0o755);
  const exposed = path.join(shared, 's');
  const reachable = await listening(exposed);
  try {
    await chmod(exposed, 0o600);
    const refusal = await waitForWireSocket(exposed, 60_000).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    expect(String(refusal)).toEndWith(`wire-service-socket-not-private: ${exposed}`);
  } finally {
    await closed(reachable);
  }
});

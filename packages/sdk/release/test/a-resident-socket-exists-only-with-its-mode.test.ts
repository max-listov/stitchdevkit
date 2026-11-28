import { expect, test } from 'bun:test';
import { lstat } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { watchFirstSeenModes } from '../../../../test/fixtures/first-seen-modes.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createResidentSocketOwnership } from '../src/node/resident/socket-ownership.ts';

const tempRoot = temporaryRoots();

/*
 * A resident's socket admits the node's socket group and nobody else. `bind` takes a socket's
 * rights from the umask, so a socket narrowed by `chmod` after `listen` stands on disk with the
 * umask's rights until it runs, and a process watching the directory meets it so. The socket is
 * born with its mode, and so is the public name linked to it: a watcher in another process sees no
 * socket of the resident with any other rights, at any moment.
 */
test('a resident socket exists only with its mode, from its birth', async () => {
  const watched = await tempRoot('resident-socket-mode-');
  const watch = await watchFirstSeenModes({
    watched,
    control: await tempRoot('resident-socket-watch-'),
    kind: 'socket',
  });
  const servers: Server[] = [];
  const ownership = createResidentSocketOwnership();
  try {
    for (let index = 0; index < 20; index++) {
      const server = createServer();
      servers.push(server);
      await ownership.bind(server, path.join(watched, `resident-${index}.sock`));
    }
    const first = await lstat(path.join(watched, 'resident-0.sock'));
    expect(first.isSocket()).toBeTrue();
    expect(first.mode & 0o777).toBe(0o660);
    const seen = await watch.stop();
    /* Each bind leaves its private name and the public link to it; both were watched. */
    expect(Object.keys(seen)).toHaveLength(40);
    expect(new Set(Object.values(seen))).toEqual(new Set([0o660]));
  } finally {
    ownership.stop();
    await Promise.all(
      servers.map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
  }
});

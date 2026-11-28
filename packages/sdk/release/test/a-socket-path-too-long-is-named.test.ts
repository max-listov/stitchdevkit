import { expect, test } from 'bun:test';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readResidentSocketFrame } from '../src/node/resident/socket-frame.ts';
import {
  fittingSocketPath,
  unixSocketPathRefusal,
} from '../src/system/unix-socket-path.ts';

const tempRoot = temporaryRoots();

test('the portable limit counts UTF-8 bytes', () => {
  const longest = `/${'é'.repeat(51)}`;
  expect(unixSocketPathRefusal(longest, 'x')).toBeNull();
  expect(unixSocketPathRefusal(`${longest}b`, 'x')).toBe(
    `x-socket-path-too-long: ${longest}b is 104 bytes and the portable Unix socket limit is 103 bytes. Give the node a shorter root.`,
  );
});

test('an absent resident socket under a deep node root still reports source-absent', async () => {
  const directory = path.join(await tempRoot('resident-depth-'), 'x'.repeat(108));
  await mkdir(directory);
  const file = path.join(directory, 'node-read.sock');
  expect(Buffer.byteLength(file)).toBeGreaterThan(107);
  await expect(readResidentSocketFrame({}, { socketPath: file })).rejects.toMatchObject({
    code: 'source-absent',
  });
});

test('a socket deeper than sun_path is bound and reached through a short link, and the link goes', async () => {
  const root = await tempRoot('socket-depth-');
  /* Short, as the product's own link base is: under the run's scratch root a link would not fit. */
  const links = await tempRoot.shortRoot('sl-');
  const directory = path.join(
    root,
    'Library/Application Support/StitchDevKit/apps/run',
    'x'.repeat(40),
  );
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'node-observation.sock');
  expect(Buffer.byteLength(file)).toBeGreaterThan(103);
  const options = { temporaryRoot: links };

  const bound = await fittingSocketPath(file, 'resident', options);
  expect(Buffer.byteLength(bound.path)).toBeLessThanOrEqual(103);
  const server = createServer((socket) => socket.end('answered'));
  await new Promise<void>((resolve) => server.listen(bound.path, resolve));
  try {
    /* The socket is where the long path names it. */
    expect((await stat(file)).isSocket()).toBeTrue();
    const reach = await fittingSocketPath(file, 'resident-node-read', options);
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(reach.path);
      let text = '';
      socket.on('data', (chunk) => {
        text += chunk;
      });
      socket.once('end', () => resolve(text));
      socket.once('error', reject);
    });
    await reach.release();
    expect(answer).toBe('answered');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await bound.release();
  }
  expect(await readdir(links)).toEqual([]);

  /* A path that fits is used as it is; a name that cannot fit even alone is refused by name. */
  const short = await fittingSocketPath('/tmp/s.sock', 'x', options);
  expect(short.path).toBe('/tmp/s.sock');
  await expect(
    fittingSocketPath(path.join(directory, `${'n'.repeat(120)}.sock`), 'x', options),
  ).rejects.toThrow('x-socket-path-too-long');
  expect(await readdir(links)).toEqual([]);
});

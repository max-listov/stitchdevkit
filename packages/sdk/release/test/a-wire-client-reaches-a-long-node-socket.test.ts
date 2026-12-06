import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createWireClient } from '@stitchwire/client';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createFittingWireClient } from '../src/node/service/wire-client-socket.ts';
import {
  fittingSocketPath,
  unixSocketPathRefusal,
} from '../src/system/unix-socket-path.ts';

const tempRoot = temporaryRoots();

test('a Wire client connects to a node socket deeper than sun_path and lets its link go', async () => {
  const root = await tempRoot('wire-socket-depth-');
  const links = await tempRoot.shortRoot('wl-');
  const directory = path.join(root, 'x'.repeat(108), 'run');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const socket = path.join(directory, 'wire.sock');
  expect(unixSocketPathRefusal(socket, 'wire')).not.toBeNull();
  const listening = await tempRoot.shortRoot('wk-');
  const bound = await fittingSocketPath(socket, 'wire-listen', {
    temporaryRoot: listening,
  });
  try {
    let calls = 0;
    const server = Bun.serve({
      unix: bound.path,
      fetch() {
        calls += 1;
        /* Close each response so the post-chmod call performs a fresh dial under StitchKit's keep-alive pool. */
        return Response.json({}, { status: 503, headers: { connection: 'close' } });
      },
    });
    try {
      const client = await createFittingWireClient(
        { socketPath: socket },
        'wire',
        createWireClient,
        {
          temporaryRoot: links,
        },
      );
      try {
        await expect(client.status()).rejects.toMatchObject({
          code: 'http',
          metadata: { status: 503 },
        });
        expect(await readdir(links)).toHaveLength(1);
        await chmod(directory, 0o722);
        await expect(client.status()).rejects.toMatchObject({
          code: 'permission',
          delivery: 'not-sent',
        });
        expect(calls).toBe(1);
      } finally {
        client.close();
      }
      await until(async () => (await readdir(links)).length === 0);
    } finally {
      await server.stop(true);
    }
  } finally {
    await bound.release();
  }
});

test('a path that fits is opened as it is, with nothing to release', async () => {
  const links = await tempRoot.shortRoot('wl-');
  const opened: string[] = [];
  const client = await createFittingWireClient(
    { socketPath: '/run/stitchdevkit/wire.sock', timeoutMs: 1_000 },
    'wire',
    (options) => {
      opened.push(options.socketPath);
      return { close: () => {} };
    },
    { temporaryRoot: links },
  );
  expect(opened).toEqual(['/run/stitchdevkit/wire.sock']);
  client.close();
  expect(await readdir(links)).toEqual([]);
});

import { expect, test } from 'bun:test';
import { createServer } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';

const tempRoot = temporaryRoots();

/*
 * `followNodeEvents` asks the node to hold each page until an event arrives, up to `waitMs`. The
 * local socket read gave every request two seconds and the client its own bound, so a follower
 * asking for twenty seconds was answered `timeout` on its first quiet page and stopped. The node
 * here answers after the bound and within the wait: a long poll reaches that answer, a plain read
 * still expires at its bound.
 */
test('a long poll waits as long as it asked the node to hold it, and a plain read does not', async () => {
  const root = await tempRoot('devkit-long-poll-');
  const socketPath = path.join(root, 'events.sock');
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => {
      // sleeps: the node holding a quiet long poll, longer than the read bound and shorter than the wait.
      setTimeout(() => socket.end('{}\n'), 300);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  const client = createNodeReadOnlyClient({
    delivery: createLocalResidentNodeReadDelivery({ socketPath, timeoutMs: 100 }),
    timeoutMs: 100,
  });

  const held = await client.call(
    nodeReadRequest({ operation: 'node-events-read', after: null, waitMs: 2_000 }),
  );
  expect(held).toMatchObject({ status: 'malformed' });
  expect(JSON.stringify(held)).not.toContain('"timeout"');

  const plain = await client.call(
    nodeReadRequest({ operation: 'node-events-read', after: null }),
  );
  expect(plain).toMatchObject({
    status: 'malformed',
    failure: { category: 'transport', code: 'timeout' },
  });

  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

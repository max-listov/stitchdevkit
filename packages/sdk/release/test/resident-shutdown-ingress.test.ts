import { afterEach, expect, test } from 'bun:test';
import { type IncomingMessage, request } from 'node:http';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { NodeObservationAuditRecordSchema } from '../src/node/observation/audit.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_MAX_INGRESS_BYTES,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
  NODE_OBSERVATION_TIMEOUT_MS,
} from '../src/node/observation/policy.ts';
import {
  appendResidentReadAudit,
  createDeclaredHttpServer,
} from '../src/node/resident/node-read-ingress.ts';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
/* Declared after the closers above, so the root outlives everything that still uses it. */
const tempRoot = temporaryRoots();

async function ingress(
  ownerHandler: (request: Request) => Response | Promise<Response>,
  operation = 'worktree-observe',
) {
  const root = await tempRoot('resident-drain-');
  const owner = createDeclaredHttpServer({
    ingress: {
      path: NODE_OBSERVATION_INGRESS_PATH,
      maxBytes: NODE_OBSERVATION_MAX_INGRESS_BYTES,
      timeoutMs: NODE_OBSERVATION_TIMEOUT_MS,
      descriptor: NODE_OBSERVATION_DESCRIPTOR,
      audit: (outcome) =>
        appendResidentReadAudit(
          path.join(root, 'audit.jsonl'),
          NodeObservationAuditRecordSchema.parse({
            schema: 'node-observation-audit/v1',
            ...outcome,
            recordedAt: new Date().toISOString(),
          }),
        ),
    },
    ownerHandler,
  });
  const socketPath = path.join(root, 'http.sock');
  await new Promise<void>((resolve) => owner.server.listen(socketPath, resolve));
  cleanup.push(owner.close);
  const client = request({
    socketPath,
    path: NODE_OBSERVATION_INGRESS_PATH,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  client.on('error', () => {});
  cleanup.push(async () => client.destroy());
  client.end(
    JSON.stringify({
      v: 1,
      id: crypto.randomUUID(),
      caller: 'fixture-reader',
      service: NODE_OBSERVATION_SERVICE,
      revision: NODE_OBSERVATION_REVISION,
      operation,
      payload: JSON.stringify({ requestId: crypto.randomUUID() }),
    }),
  );
  return { owner, client };
}

test('shutdown cancels a backpressured SSE reader and waits for its cleanup', async () => {
  let pulled = 0;
  let cancelled = false;
  const { owner, client } = await ingress(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(65_536));
          },
          async cancel() {
            // sleeps: a cancel that finishes later than the shutdown asked for it.
            await Bun.sleep(40);
            cancelled = true;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  const response = await new Promise<IncomingMessage>((resolve) =>
    client.once('response', resolve),
  );
  response.pause();
  expect(response.statusCode).toBe(200);
  /* The socket buffers fill first, sooner or later by the machine; then nothing is pulled at all. */
  let seen = pulled;
  let since = performance.now();
  await until(
    () => {
      if (pulled !== seen) {
        seen = pulled;
        since = performance.now();
      }
      return seen > 1 && performance.now() - since >= 100;
    },
    5_000,
    'a paused response stops pulling from the stream',
  );
  const started = performance.now();
  await owner.close();
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(cancelled).toBe(true);
  expect(owner.server.listening).toBe(false);
}, 10_000);

test('shutdown drains a cancelled unary handler before claiming completion', async () => {
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finished = false;
  const { owner } = await ingress(async (req) => {
    entered();
    await new Promise<void>((resolve) =>
      req.signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    // sleeps: a handler that finishes later than the abort it was told about.
    await Bun.sleep(40);
    finished = true;
    return Response.json({});
  }, 'host-apps-snapshot');
  await started;
  const closing = owner.close();
  expect(finished).toBe(false);
  await closing;
  expect(finished).toBe(true);
  expect(owner.close()).toBe(closing);
  expect(owner.server.listening).toBe(false);
}, 5_000);

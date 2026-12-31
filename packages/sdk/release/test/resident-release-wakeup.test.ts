import { afterEach, expect, test } from 'bun:test';
import path from 'node:path';
import { z } from 'zod';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { readLifecycleDelivery } from '../src/node/release/lifecycle-publisher-state.ts';
import { readReleaseWakeupAck } from '../src/node/release/wakeup-state.ts';
import {
  callResidentNodeRead,
  residentNodeReadRequest,
} from '../src/node/resident/node-read-client.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { wakeupFixture } from './release-wakeup-fixture.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const tempRoot = temporaryRoots();
const PublishSchema = z.object({
  topic: z.string(),
  bootId: z.uuid(),
  seq: z.number(),
  cursor: z.string(),
  data: z.string(),
});

test('resident delivers the last append from a killed writer after transport recovery without a read or reconnect', async () => {
  const f = await wakeupFixture(tempRoot);
  await f.register();
  let mode: 'refused' | 'unknown' | 'available' = 'refused';
  const received: z.infer<typeof PublishSchema>[] = [];
  const broker = Bun.serve({
    unix: path.join(f.root, 'wire.sock'),
    fetch: async (request) => {
      const event = PublishSchema.parse(await request.json());
      if (mode === 'refused')
        return Response.json({
          ok: false,
          failure: 'denied',
          refusal: 'policy',
          retryAfterMs: null,
          transportCause: null,
          detail: 'Denied by test policy',
        });
      if (mode === 'unknown')
        return new Response('not an acknowledgement', { status: 503 });
      received.push(event);
      return Response.json({
        ok: true,
        failure: 'none',
        refusal: 'none',
        retryAfterMs: null,
        transportCause: null,
        detail: '',
      });
    },
  });
  cleanups.push(async () => broker.stop(true));
  const socketPath = path.join(f.root, 'resident.sock');
  const service = await startResidentNodeReadService({
    profileFile: f.profileFile,
    socketPath,
  });
  cleanups.push(service.close);
  const modulePath = path.resolve(
    import.meta.dir,
    '../src/node/observation/observation-journal.ts',
  );
  const writer = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `import { appendObservationEvent } from ${JSON.stringify(modulePath)};
await appendObservationEvent(${JSON.stringify(f.runtimeRoot)}, ${JSON.stringify(f.lifecycle(1))});
process.stdout.write('appended');
setInterval(() => {}, 1_000);`,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const reader = writer.stdout.getReader();
  try {
    const marker = await reader.read();
    expect(new TextDecoder().decode(marker.value)).toBe('appended');
  } finally {
    writer.kill('SIGKILL');
    await writer.exited;
    await stopProcessGroup(writer);
    reader.releaseLock();
  }
  await until(
    async () => (await readLifecycleDelivery(f.profile.stateRoot))?.status === 'refused',
  );
  expect(received).toHaveLength(0);
  expect(await readReleaseWakeupAck(f.stateRoot)).toBeNull();
  mode = 'unknown';
  await until(
    async () => (await readLifecycleDelivery(f.profile.stateRoot))?.status === 'unknown',
  );
  expect(await readReleaseWakeupAck(f.stateRoot)).toBeNull();
  mode = 'available';
  await until(() => received.length > 0, 7000);
  await until(async () => (await readReleaseWakeupAck(f.stateRoot)) !== null);
  const change = received.find(({ cursor }) => cursor.startsWith('nro1_'));
  expect(change?.seq).toBeGreaterThan(1);
  /* The release itself comes on the same topic, and it was not lost with the broker either. */
  await until(() => received.some(({ cursor }) => cursor.startsWith('rhm1_')));
  const news = received.filter(({ cursor }) => cursor.startsWith('rhm1_'));
  expect(news.map(({ data }) => JSON.parse(data))).toMatchObject([
    {
      schema: 'node-release-news/v1',
      node: 'fixture',
      releases: [{ kind: 'deployment', outcome: 'running' }],
    },
  ]);
  expect((await readLifecycleDelivery(f.profile.stateRoot))?.status).toBe('delivered');
  const reply = await callResidentNodeRead(
    residentNodeReadRequest({
      operation: 'node-release-observation-read',
      after: null,
      limit: 100,
    }),
    { socketPath },
  );
  if (
    reply.status !== 'ok' ||
    reply.operation !== 'node-release-observation-read' ||
    reply.result.status !== 'ok'
  )
    throw new Error('resident journal read failed');
  expect(reply.result.records).toHaveLength(1);
}, 15000);

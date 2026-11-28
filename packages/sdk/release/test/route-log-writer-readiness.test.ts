import { expect, test } from 'bun:test';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { OwnedLogSourceSchema } from '../src/contract/owned-log.ts';
import { RouteLogWriterReceiptSchema } from '../src/contract/route-logging.ts';
import {
  inspectRouteLogWriters,
  prepareRouteLogSources,
} from '../src/node/route/route-log-writer.ts';
import { waitForRouteLogWriters } from '../src/node/route/route-log-writer-readiness.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('route-writer-readiness-');
  const source = OwnedLogSourceSchema.parse({
    sourceId: 'delayed-route-writer',
    kind: 'runtime-combined',
    scope: 'project',
    owner: 'node-owned',
    writerId: 'fixture-writer',
    file: path.join(root, 'access.log'),
    format: 'native-timestamp',
    semanticRevision: 'runtime-v1',
    resetCapability: 'preserve-inode',
    retentionSeconds: 86400,
    maxGenerations: 8,
    maxBytes: 1048576,
    mode: 0o640,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  });
  await prepareRouteLogSources([source], { logRoot: root });
  const input = {
    sources: [source],
    inventorySha256: 'a'.repeat(64),
    capturedAt: '2026-01-01T00:00:00.000Z',
    writerPids: [process.pid],
    timeoutMs: 1000,
  };
  const unresolved = RouteLogWriterReceiptSchema.parse({
    schema: 'route-log-writer-receipt/v1',
    inventorySha256: input.inventorySha256,
    capturedAt: input.capturedAt,
    sources: [],
    status: 'unresolved',
    reasons: [`writer-not-open:${source.sourceId}`],
  });
  return { input, unresolved, source };
}

test('a one-shot snapshot remains unresolved while route admission waits for the actual fd', async () => {
  const { input, source } = await fixture();
  expect((await inspectRouteLogWriters(input)).status).toBe('unresolved');
  const opened = delay(150).then(() =>
    open(source.file, constants.O_WRONLY | constants.O_APPEND),
  );
  try {
    const proof = await waitForRouteLogWriters(input);
    expect(proof.status).toBe('verified');
    expect(proof.sources[0]?.reopenVerified).toBe(true);
  } finally {
    await (await opened).close();
  }
  expect((await inspectRouteLogWriters(input)).status).toBe('unresolved');
});

test('a writer that never opens expires with its exact missing source', async () => {
  const { input, unresolved } = await fixture();
  let calls = 0;
  const started = performance.now();
  await expect(
    waitForRouteLogWriters({ ...input, timeoutMs: 150 }, async (one) => {
      calls += 1;
      expect(one.timeoutMs).toBeGreaterThan(0);
      expect(one.timeoutMs).toBeLessThanOrEqual(150);
      return unresolved;
    }),
  ).rejects.toThrow(`writer-readiness-deadline-exceeded: ${unresolved.reasons[0]}`);
  expect(calls).toBeGreaterThan(1);
  expect(performance.now() - started).toBeLessThan(1000);
});

test('an inspection that ignores cancellation cannot hold the admission beyond its deadline', async () => {
  const { input } = await fixture();
  const started = performance.now();
  await expect(
    waitForRouteLogWriters({ ...input, timeoutMs: 30 }, () => new Promise(() => {})),
  ).rejects.toThrow('writer-readiness-deadline-exceeded');
  expect(performance.now() - started).toBeLessThan(1000);
});

test.each([
  { reasons: ['writer-permission-mismatch:delayed-route-writer'] },
  { reasons: ['writer-not-open:another-source'] },
  { reasons: ['writer-not-open:delayed-route-writer', 'retired-generation-still-open'] },
  { reasons: [] },
])(
  'permanent or unrelated reasons are returned from the first snapshot: %j',
  async ({ reasons }) => {
    const { input, unresolved } = await fixture();
    let calls = 0;
    const refused = { ...unresolved, reasons: [...reasons] };
    const result = await waitForRouteLogWriters(input, async () => {
      calls += 1;
      return refused;
    });
    expect(result).toBe(refused);
    expect(calls).toBe(1);
  },
);

test('permission/identity inspection errors propagate without a retry', async () => {
  const { input } = await fixture();
  let calls = 0;
  await expect(
    waitForRouteLogWriters(input, async () => {
      calls += 1;
      throw new Error('writer-inspection-permission-denied');
    }),
  ).rejects.toThrow('writer-inspection-permission-denied');
  expect(calls).toBe(1);
});

test('caller cancellation interrupts both an outstanding snapshot and the readiness delay', async () => {
  const { input, unresolved } = await fixture();
  for (const pending of [true, false]) {
    const controller = new AbortController();
    const result = waitForRouteLogWriters({ ...input, signal: controller.signal }, () =>
      pending ? new Promise(() => {}) : Promise.resolve(unresolved),
    );
    // sleeps: controlled caller cancellation must interrupt an outstanding admission.
    const timer = setTimeout(() => controller.abort(new Error('caller-cancelled')), 10);
    try {
      await expect(result).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }
    expect(controller.signal.reason.message).toBe('caller-cancelled');
  }
});

test.each([0, -1, Number.NaN, 60_001])(
  'invalid readiness budget %s fails before inspection',
  async (timeoutMs) => {
    const { input } = await fixture();
    let calls = 0;
    await expect(
      waitForRouteLogWriters({ ...input, timeoutMs }, async () => {
        calls += 1;
        throw new Error('inspection must not run');
      }),
    ).rejects.toThrow('invalid writer readiness deadline');
    expect(calls).toBe(0);
  },
);

import { expect, test } from 'bun:test';
import { createApplication } from 'stitchkit/application';
import { ApplicationRuntimeSnapshotSchema } from '../src/contract/application-snapshot-protocol.ts';
import { createRuntimeSnapshotDelivery } from '../src/runtime/snapshot-delivery.ts';
import { PublishedV1ApplicationSnapshotSchema } from './fixtures/application-snapshot-v1.ts';

const snapshot = () =>
  ApplicationRuntimeSnapshotSchema.parse(
    createApplication({ id: 'protocol-app' }).getSnapshot(),
  );

test('the published v1 reader accepts the new writer without losing restarting evidence', () => {
  const oldWriter = PublishedV1ApplicationSnapshotSchema.parse({
    ...snapshot(),
    restarting: ['database', 'worker'],
  });
  const newWriter = ApplicationRuntimeSnapshotSchema.parse(oldWriter);
  expect(PublishedV1ApplicationSnapshotSchema.parse(newWriter)).toEqual(oldWriter);
  expect(ApplicationRuntimeSnapshotSchema.parse(oldWriter)).toEqual(newWriter);
  const { restarting: _restarting, ...missing } = newWriter;
  expect(PublishedV1ApplicationSnapshotSchema.safeParse(missing).success).toBe(false);
  expect(ApplicationRuntimeSnapshotSchema.safeParse(missing).success).toBe(false);
});

test('v1 accepts the framework-independent payload and refuses broken required fields', () => {
  const original = snapshot();
  const old = {
    ...original,
    admission: { ...original.admission, futureCounter: 5 },
    resources: [
      {
        id: 'resource',
        required: true,
        dependsOn: [],
        state: 'ready',
        health: 'healthy',
        ready: true,
        futureOwnerField: 'accepted',
      },
    ],
  };
  expect(ApplicationRuntimeSnapshotSchema.safeParse(old).success).toBe(true);
  expect(ApplicationRuntimeSnapshotSchema.parse(old).resources).toHaveLength(1);
  expect(
    ApplicationRuntimeSnapshotSchema.safeParse({
      ...old,
      resources: [{ ...old.resources[0], required: 'invalid' }],
    }).success,
  ).toBe(false);
  expect(
    ApplicationRuntimeSnapshotSchema.safeParse({ ...old, revision: -1 }).success,
  ).toBe(false);
  expect(
    ApplicationRuntimeSnapshotSchema.safeParse({ ...old, admission: { accepted: 0 } })
      .success,
  ).toBe(false);
});

test('close is bounded while the first write is stuck and start rejects promptly', async () => {
  let release: (() => void) | undefined;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const initial = snapshot();
  const publisher = createRuntimeSnapshotDelivery({
    application: {
      id: initial.id,
      getSnapshot: () => initial,
      subscribe: () => () => {},
    },
    heartbeatIntervalMs: 10,
    closeTimeoutMs: 10_000,
    write: () => stalled,
  });
  const started = publisher.start();
  const failure = started.then(
    () => new Error('unexpected start success'),
    (error) => error,
  );
  const began = performance.now();
  const closed = await publisher.close({ timeoutMs: 20 });
  expect(performance.now() - began).toBeLessThan(1000);
  expect(closed.inFlight).toBe(true);
  expect((await failure).message).toContain('closed-before-start');
  const signal = AbortSignal.abort();
  const aborted = await publisher.close({ timeoutMs: 10_000, signal });
  expect(aborted.inFlight).toBe(true);
  release?.();
  expect((await publisher.close({ timeoutMs: 1000 })).inFlight).toBe(false);
});

test('events and unchanged heartbeats share one writer and final publication uses the latest revision', async () => {
  let current = snapshot();
  let listener: (() => void) | undefined;
  const written: number[] = [];
  let active = 0;
  let max = 0;
  const publisher = createRuntimeSnapshotDelivery({
    application: {
      id: current.id,
      getSnapshot: () => current,
      subscribe: (callback) => {
        listener = () => callback(current);
        return () => {
          listener = undefined;
        };
      },
    },
    heartbeatIntervalMs: 5,
    closeTimeoutMs: 1000,
    async write(value) {
      active++;
      max = Math.max(max, active);
      // sleeps: an asynchronous writer exposes overlapping event/heartbeat delivery if two queues exist.
      await Bun.sleep(1);
      written.push(value.revision);
      active--;
    },
  });
  await publisher.start();
  for (let revision = 1; revision <= 30; revision++) {
    current = { ...current, revision };
    listener?.();
  }
  // sleeps: unchanged heartbeat delivery, rather than a framework state change, is the control.
  await Bun.sleep(20);
  const result = await publisher.close();
  expect(max).toBe(1);
  expect(written.at(-1)).toBe(30);
  expect(result.lastDeliveredSnapshotRevision).toBe(30);
  expect(result.lastDeliveredPublication).toBeGreaterThan(30);
  expect(written.filter((value) => value === 30).length).toBeGreaterThan(1);
  expect(result.pending).toBe(false);
  expect(result.inFlight).toBe(false);
});

test('an invalid initial protocol cannot subscribe or write', async () => {
  let calls = 0;
  const publisher = createRuntimeSnapshotDelivery({
    application: {
      id: 'wrong',
      getSnapshot: snapshot,
      subscribe: () => {
        calls++;
        return () => {};
      },
    },
    heartbeatIntervalMs: 5,
    closeTimeoutMs: 20,
    async write() {
      calls++;
    },
  });
  await expect(publisher.start()).rejects.toThrow('id-mismatch');
  expect(calls).toBe(0);
  await publisher.close();
});

test('epoch and backwards revisions refuse publication and a failed write does not count as delivered', async () => {
  let current = snapshot();
  let listener: (() => void) | undefined;
  const errors: unknown[] = [];
  const delivered: number[] = [];
  const publisher = createRuntimeSnapshotDelivery({
    application: {
      id: current.id,
      getSnapshot: () => current,
      subscribe: (callback) => {
        listener = () => callback(current);
        return () => {
          listener = undefined;
        };
      },
    },
    heartbeatIntervalMs: 60_000,
    closeTimeoutMs: 1000,
    async write(value) {
      if (value.revision === 1) throw new Error('fixture-write-refused');
      delivered.push(value.revision);
    },
    onError: ({ error }) => {
      errors.push(error);
    },
  });
  await publisher.start();
  current = { ...current, revision: 1 };
  listener?.();
  // sleeps: owner queue settles a deliberately failed async write before status is observed.
  await Bun.sleep(10);
  expect(publisher.getStatus().lastDeliveredSnapshotRevision).toBe(0);
  expect(publisher.getStatus().lastAcceptedSnapshotRevision).toBe(1);
  current = { ...current, revision: 0 };
  listener?.();
  current = { ...current, epoch: crypto.randomUUID(), revision: 2 };
  listener?.();
  await publisher.close();
  expect(delivered).toEqual([0]);
  expect(
    errors.some(
      (error) => error instanceof Error && error.message === 'fixture-write-refused',
    ),
  ).toBe(true);
  expect(
    errors.some(
      (error) =>
        error instanceof Error && error.message === 'application-snapshot-order-mismatch',
    ),
  ).toBe(true);
});

test('broken unsubscribe is reported while close rejects retained event callbacks', async () => {
  let current = snapshot();
  let listener: (() => void) | undefined;
  const written: number[] = [];
  const errors: unknown[] = [];
  const publisher = createRuntimeSnapshotDelivery({
    application: {
      id: current.id,
      getSnapshot: () => current,
      subscribe: (callback) => {
        listener = () => callback(current);
        return () => {
          throw new Error('fixture-unsubscribe-failed');
        };
      },
    },
    heartbeatIntervalMs: 60_000,
    closeTimeoutMs: 1000,
    async write(value) {
      written.push(value.revision);
    },
    onError: ({ error }) => {
      errors.push(error);
    },
  });
  await publisher.start();
  expect((await publisher.close()).accepting).toBe(false);
  current = { ...current, revision: 1 };
  listener?.();
  expect((await publisher.close()).lastAcceptedSnapshotRevision).toBe(0);
  expect(written).not.toContain(1);
  expect(
    errors.some(
      (error) => error instanceof Error && error.message === 'fixture-unsubscribe-failed',
    ),
  ).toBe(true);
});

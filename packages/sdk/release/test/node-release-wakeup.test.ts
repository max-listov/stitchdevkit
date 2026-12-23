import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { readState, writeState } from '../src/node/observation/release-state.ts';
import { createReleaseJournalWatch } from '../src/node/release/journal-watch.ts';
import { startNodeReleaseWakeup } from '../src/node/release/wakeup.ts';
import {
  readReleaseWakeupAck,
  readReleaseWakeupHead,
} from '../src/node/release/wakeup-state.ts';
import { nodeStateLockFile, withNodeStateLock } from '../src/node/state-lock.ts';
import {
  kernelFileLockIsAvailable,
  withKernelFileLock,
} from '../src/system/kernel-file-lock.ts';
import { wakeupFixture } from './release-wakeup-fixture.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const tempRoot = temporaryRoots();
const fixture = () => wakeupFixture(tempRoot);

test('shutdown between reading the head and publishing leaves it for restart', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  // This case needs the live ESM export for its scoped spy.
  const wakeupState = await loadOnDemand(
    () => import('../src/node/release/wakeup-state.ts'),
  );
  const originalAck = wakeupState.readReleaseWakeupAck;
  const ack = spyOn(wakeupState, 'readReleaseWakeupAck').mockImplementation(
    async (root) => {
      const value = await originalAck(root);
      if (root === f.stateRoot) {
        reading.resolve();
        await resume.promise;
      }
      return value;
    },
  );
  let delivered = 0;
  const errors: unknown[] = [];
  const options = {
    profile: f.profile,
    notify: async () => {
      delivered += 1;
    },
    onError: (error: unknown) => {
      errors.push(error);
    },
  };
  const worker = await startNodeReleaseWakeup(options);
  cleanups.push(worker.close);
  try {
    await reading.promise;
    const closed = worker.close();
    resume.resolve();
    await closed;
    expect(delivered).toBe(0);
    expect(errors).toEqual([]);
    expect(await originalAck(f.stateRoot)).toBeNull();
  } finally {
    resume.resolve();
    ack.mockRestore();
  }
  const restarted = await startNodeReleaseWakeup(options);
  cleanups.push(restarted.close);
  await until(async () => (await originalAck(f.stateRoot))?.sequence === 1);
  expect(delivered).toBe(1);
});

test('shutdown cancels the publisher queue without an error and restart delivers its head', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  const lock = nodeStateLockFile(f.profile.stateRoot, 'release-lifecycle-publisher');
  const otherWriter = Promise.withResolvers<void>();
  const writerHolds = Promise.withResolvers<void>();
  const otherWriterDone = withNodeStateLock(
    { stateRoot: f.profile.stateRoot, name: 'release-lifecycle-publisher' },
    async () => {
      writerHolds.resolve();
      await otherWriter.promise;
    },
  );
  await writerHolds.promise;
  let deliveries = 0;
  const broker = Bun.serve({
    unix: path.join(f.root, 'wire.sock'),
    fetch: () => {
      deliveries += 1;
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
  const errors: unknown[] = [];
  const options = {
    profile: f.profile,
    onError: (error: unknown) => {
      errors.push(error);
    },
  };
  const worker = await startNodeReleaseWakeup(options);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await until(async () => (await readReleaseWakeupHead(f.stateRoot)) !== null);
    // sleeps: lets the worker reach its idle wait before it is closed.
    await Bun.sleep(50);
    await Promise.race([
      worker.close(),
      new Promise<never>((_resolve, reject) => {
        // sleeps: the bound that fails the test when the publisher shutdown stays blocked.
        timer = setTimeout(
          () => reject(new Error('publisher shutdown remains blocked')),
          1000,
        );
      }),
    ]);
    expect(deliveries).toBe(0);
    expect(errors).toEqual([]);
    expect(await readReleaseWakeupAck(f.stateRoot)).toBeNull();
    expect(await kernelFileLockIsAvailable(lock)).toBe(false);
  } finally {
    clearTimeout(timer);
    otherWriter.resolve();
    await otherWriterDone;
    await worker.close();
  }
  const restarted = await startNodeReleaseWakeup(options);
  cleanups.push(restarted.close);
  await until(async () => (await readReleaseWakeupAck(f.stateRoot)) !== null);
  expect(deliveries).toBe(1);
});

for (const boundary of ['catalog', 'index']) {
  linuxTest(
    `shutdown cancels a real ${boundary} lock waiter and restart delivers the unacknowledged head`,
    async () => {
      const f = await fixture();
      await f.register();
      await f.append(1);
      const lock =
        boundary === 'catalog'
          ? path.join(f.profile.stateRoot, 'catalog.json.lock')
          : path.join(f.stateRoot, '.index.lock');
      let worker: Awaited<ReturnType<typeof startNodeReleaseWakeup>> | undefined;
      let closing: Promise<void> | undefined;
      let delivered = 0;
      const errors: unknown[] = [];
      const options = {
        profile: f.profile,
        notify: async () => {
          delivered += 1;
        },
        onError: (error: unknown) => {
          errors.push(error);
        },
      };
      try {
        await withKernelFileLock(lock, async () => {
          worker = await startNodeReleaseWakeup(options);
          // Two open descriptions prove the worker actually reached this lock;
          // sleeping before close could otherwise test an idle worker by accident.
          await until(async () => {
            const links = await Promise.all(
              (await readdir('/proc/self/fd')).map(async (fd) =>
                readlink(`/proc/self/fd/${fd}`).catch(() => ''),
              ),
            );
            return links.filter((target) => target === lock).length >= 2;
          });
          closing = worker.close();
          let deadline: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              closing,
              new Promise<never>((_resolve, reject) => {
                // sleeps: the bound that fails the test when shutdown waits for the installer lock.
                deadline = setTimeout(
                  () => reject(new Error('shutdown waits for installer lock')),
                  1000,
                );
              }),
            ]);
          } finally {
            clearTimeout(deadline);
          }
          expect(delivered).toBe(0);
          expect(await kernelFileLockIsAvailable(lock)).toBe(false);
          expect(await readReleaseWakeupAck(f.stateRoot)).toBeNull();
        });
      } finally {
        // The fixture releases its lock even on the old-code failure, then drains.
        await (closing ?? worker?.close());
      }
      expect(errors).toEqual([]);
      const restarted = await startNodeReleaseWakeup(options);
      cleanups.push(restarted.close);
      await until(async () => (await readReleaseWakeupAck(f.stateRoot)) !== null);
      expect(delivered).toBe(1);
    },
  );
}

test('last append survives writer exit and failed dispatch, with bounded pending retry and no idle journal polling', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  let available = false;
  let calls = 0;
  let delivered = 0;
  const errors: unknown[] = [];
  const unavailableError = new Error('offline');
  const worker = await startNodeReleaseWakeup({
    profile: f.profile,
    retryMs: 30,
    maxRetryMs: 100,
    onError: (error) => {
      errors.push(error);
    },
    notify: async () => {
      calls++;
      if (!available) throw unavailableError;
      delivered++;
    },
  });
  cleanups.push(worker.close);
  await until(() => calls >= 2);
  expect(delivered).toBe(0);
  expect(await readReleaseWakeupAck(f.stateRoot)).toBeNull();
  available = true;
  await until(() => delivered === 1);
  await until(async () => (await readReleaseWakeupAck(f.stateRoot)) !== null);
  // sleeps: a quiet window: an acknowledged head must not be delivered again.
  await Bun.sleep(150);
  const lock = path.join(f.stateRoot, '.index.lock');
  const idle = await stat(lock);
  const settledCalls = calls;
  // sleeps: a quiet window: an idle worker must make no further calls and leave the lock untouched.
  await Bun.sleep(350);
  expect(calls).toBe(settledCalls);
  expect((await stat(lock)).mtimeMs).toBe(idle.mtimeMs);
  expect(errors.every((error) => error === unavailableError)).toBe(true);
  const page = await f.exporter.read();
  expect(page.status).toBe('ok');
  if (page.status === 'ok') expect(page.records).toHaveLength(1);
});

test('startup catches a durable append without dispatch and restart retries only unacknowledged head', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  await f.exporter.reconcile();
  let attempts = 0;
  const first = await startNodeReleaseWakeup({
    profile: f.profile,
    notify: async () => {
      attempts++;
      throw new Error('unknown outcome');
    },
    onError: () => {},
    retryMs: 1000,
  });
  await until(() => attempts === 1);
  await first.close();
  expect(await readReleaseWakeupAck(f.stateRoot)).toBeNull();
  let delivered = 0;
  const options = {
    profile: f.profile,
    notify: async () => {
      delivered++;
    },
  };
  const second = await startNodeReleaseWakeup(options);
  await until(async () => (await readReleaseWakeupAck(f.stateRoot)) !== null);
  await second.close();
  expect(delivered).toBe(1);
  const third = await startNodeReleaseWakeup(options);
  cleanups.push(third.close);
  // sleeps: a quiet window: a restart after an acknowledgement must not deliver the head again.
  await Bun.sleep(200);
  expect(delivered).toBe(1);
});

test('all journal records wake, new registrations and directories are watched, duplicates do not republish', async () => {
  const f = await fixture();
  let delivered = 0;
  const worker = await startNodeReleaseWakeup({
    profile: f.profile,
    notify: async () => {
      delivered++;
    },
  });
  cleanups.push(worker.close);
  // sleeps: a quiet window: the delivery count must not change within it.
  await Bun.sleep(70);
  expect(delivered).toBe(0);
  // Register before the journal directory exists.
  await f.register();
  await f.append(1);
  await until(() => delivered >= 1);
  // sleeps: a quiet window: the delivery count must not change within it.
  await Bun.sleep(70);
  const first = delivered;
  await f.verified();
  await until(() => delivered > first);
  // sleeps: a quiet window: the delivery count must not change within it.
  await Bun.sleep(70);
  const second = delivered;
  await f.append(1);
  // sleeps: a quiet window: an event outside the watched source must not wake the worker.
  await Bun.sleep(120);
  expect(delivered).toBe(second);
  await f.stopReady();
  await until(() => delivered > second);
  // sleeps: a quiet window: the delivery count must not change within it.
  await Bun.sleep(70);
  const third = delivered;
  // An invalid source event becomes a control in the public node journal.
  const entry = path.join(
    f.runtimeRoot,
    'state/runtime/observation/entries/v1-00000000000000000004.json',
  );
  await writeFile(entry, '{broken');
  await until(() => delivered > third);
  const page = await f.exporter.read();
  if (page.status !== 'ok') throw new Error('journal unavailable');
  expect(page.records).toHaveLength(3);
  const { state } = await readState(f.stateRoot);
  expect(state.records).toHaveLength(4);
  expect(state.records.at(-1)?.kind).toBe('control');
});

test('an append during publication is not acknowledged by the older publication', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  let calls = 0;
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker = await startNodeReleaseWakeup({
    profile: f.profile,
    notify: async () => {
      calls++;
      if (calls === 1) await hold;
    },
  });
  cleanups.push(worker.close);
  await until(() => calls === 1);
  await f.append(2);
  release();
  await until(() => calls === 2);
  await until(
    async () =>
      (await readReleaseWakeupAck(f.stateRoot))?.revision ===
      (await readReleaseWakeupHead(f.stateRoot))?.revision,
  );
});

test('directory replacement and same-cursor control recovery are observable', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  let calls = 0;
  const worker = await startNodeReleaseWakeup({
    profile: f.profile,
    notify: async () => {
      calls++;
    },
  });
  cleanups.push(worker.close);
  await until(() => calls > 0);
  // sleeps: a quiet window: the call count must not change within it.
  await Bun.sleep(80);
  const old = calls;
  const journal = path.join(f.runtimeRoot, 'state/runtime/observation');
  await rename(journal, `${journal}.old`);
  await rename(`${journal}.old`, journal);
  await f.append(2);
  await until(() => calls > old);
  // sleeps: a quiet window: the call count must not change within it.
  await Bun.sleep(80);
  const beforeRewrite = calls;
  const { state } = await readState(f.stateRoot);
  const first = state.records[0];
  if (first?.kind !== 'event') throw new Error('missing first record');
  first.event.event.occurredAt = new Date().toISOString();
  await writeState(f.stateRoot, state);
  await until(() => calls > beforeRewrite);
  expect(
    JSON.parse(await readFile(path.join(f.stateRoot, 'index.json'), 'utf8')).sequence,
  ).toBe(2);
});

test('a burst coalesces into one pending head and publication stays single-flight', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  let calls = 0;
  let concurrent = 0;
  let maximum = 0;
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker = await startNodeReleaseWakeup({
    profile: f.profile,
    notify: async () => {
      calls++;
      concurrent++;
      maximum = Math.max(maximum, concurrent);
      if (calls === 1) await hold;
      concurrent--;
    },
  });
  cleanups.push(worker.close);
  await until(() => calls === 1);
  try {
    for (let i = 2; i <= 20; i++) await f.append(i);
    expect(calls).toBe(1);
  } finally {
    release();
  }
  await until(async () => (await readReleaseWakeupAck(f.stateRoot))?.sequence === 20);
  // sleeps: a quiet window: two overlapping wake-ups must still run one at a time.
  await Bun.sleep(100);
  expect(maximum).toBe(1);
  expect(calls).toBe(2);
});

test('default diagnostics count repeated schema failures and recover only after publication is acknowledged', async () => {
  const f = await fixture();
  await f.register();
  await f.append(1);
  await f.exporter.reconcile();
  const file = path.join(f.stateRoot, 'index.json');
  const original = await readFile(file, 'utf8');
  await writeFile(file, JSON.stringify({ ...JSON.parse(original), sequence: 'invalid' }));
  const output: string[] = [];
  const logger = spyOn(console, 'error').mockImplementation((line) =>
    output.push(String(line)),
  );
  let published = 0;
  const worker = await startNodeReleaseWakeup({
    profile: f.profile,
    retryMs: 5,
    maxRetryMs: 10,
    notify: async () => {
      published += 1;
    },
  });
  try {
    await until(() => output.length >= 2);
    expect(output.map((line) => JSON.parse(line).event)).toEqual(
      output.map(() => 'node-release-wakeup-pending'),
    );
    expect(JSON.parse(output[1] ?? '{}').attempts).toBeGreaterThanOrEqual(2);
    await writeFile(file, original);
    await until(async () => (await readReleaseWakeupAck(f.stateRoot)) !== null);
    await worker.close();
    expect(published).toBe(1);
    expect(
      output
        .map((line) => JSON.parse(line))
        .filter((event) => event.event === 'node-release-wakeup-recovered'),
    ).toHaveLength(1);
  } finally {
    await worker.close();
    logger.mockRestore();
  }
});

test('a directory created while the watch is being armed is seen, whichever moment it appears at', async () => {
  const missed: number[] = [];
  for (let turn = 0; turn < 24; turn += 1) {
    const root = await tempRoot('journal-watch-');
    const entries = path.join(root, 'state/runtime/observation/entries');
    let changes = 0;
    const watcher = createReleaseJournalWatch(() => {
      changes += 1;
    });
    cleanups.push(async () => watcher.close());
    const armed = watcher.update([{ path: entries, directory: true }]);
    for (let step = 0; step < turn; step += 1) await setImmediate();
    await mkdir(entries, { recursive: true });
    await armed;
    await writeFile(path.join(entries, 'first.json'), '{}');
    // Either the directory was armed and the file is seen, or its creation was.
    await until(() => changes > 0, 2_000).catch(() => missed.push(turn));
  }
  expect(missed).toEqual([]);
}, 120_000);

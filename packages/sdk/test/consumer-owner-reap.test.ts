import { expect, test } from 'bun:test';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  CRASH_RECORDS_MAX,
  LAUNCH_VALIDITY_MS,
  LEASE_INVENTORY_MAX,
  REAP_SCAN_MAX,
} from '../src/consumer-update/budgets.ts';
import type { ConsumerUpdateLease } from '../src/consumer-update/owner-contract.ts';
import {
  CRASH_RECORD_DIRECTORY,
  recordConsumerUpdateCrash,
} from '../src/consumer-update/owner-crash-record.ts';
import { consumerProcessInstance } from '../src/consumer-update/owner-native.ts';
import { reapDeadConsumerUpdateLaunches } from '../src/consumer-update/owner-reap.ts';
import {
  launchRecord,
  leaseRecord,
  listConsumerUpdateLeases,
} from '../src/consumer-update/owner-state.ts';
import { mkdirExactMode } from '../src/exact-mode-directory.ts';
import {
  deadWorker,
  launchIntent,
  leaseFor,
  writeOrphan,
} from './fixtures/consumer-owner-records.ts';

const tempRoot = temporaryRoots();
async function stateRoot() {
  const root = await tempRoot('consumer-owner-reap-');
  const stateRoot = path.join(root, 'owner');
  await mkdirExactMode(stateRoot, { mode: 0o700, recursive: false });
  return stateRoot;
}
const HOUR_MS = 60 * 60_000;

test('orphaned leases past the inventory ceiling break enumeration until they are reaped', async () => {
  const state = await stateRoot();
  const worker = await deadWorker();
  const long = Date.now() - HOUR_MS;
  for (let index = 0; index <= LEASE_INVENTORY_MAX; index += 1) {
    const intent = launchIntent(
      { consumerRoot: '/srv/consumer', createdAt: long },
      worker,
    );
    await writeOrphan(state, leaseFor(intent, worker, long));
  }
  const context = { stateRoot: state };
  await expect(listConsumerUpdateLeases(context)).rejects.toThrow('inventory budget');

  const outcome = await reapDeadConsumerUpdateLaunches(context);

  expect(outcome.reaped).toHaveLength(LEASE_INVENTORY_MAX + 1);
  expect(outcome.reaped.every((entry) => entry.reason === 'worker-gone')).toBe(true);
  expect(outcome.unverifiable).toEqual([]);
  expect(await listConsumerUpdateLeases(context)).toEqual([]);
  expect(await readdir(state)).toEqual([]);
});

test('only a launch that can no longer settle is released', async () => {
  const state = await stateRoot();
  const context = { stateRoot: state };
  const dead = await deadWorker();
  const live = await consumerProcessInstance(process.pid);
  const now = Date.now();
  const old = now - HOUR_MS;
  const entries = {
    deadAndStale: leaseFor(
      launchIntent({ consumerRoot: '/srv/a', createdAt: old }, dead),
      dead,
      old,
      'applying',
    ),
    // A terminal lease is the owning controller's to read; it is not raced for one launch validity.
    deadButRecent: leaseFor(
      launchIntent({ consumerRoot: '/srv/b', createdAt: now }, dead),
      dead,
      now,
      'completed',
    ),
    aliveAndStale: leaseFor(
      launchIntent({ consumerRoot: '/srv/c', createdAt: old }, live),
      live,
      old,
    ),
  };
  for (const lease of Object.values(entries)) await writeOrphan(state, lease);
  // Launches that have no lease: waiting for a worker, and a controller that died before one started.
  const waiting = launchIntent({ consumerRoot: '/srv/d', createdAt: now }, live);
  await writeFile(
    path.join(state, launchRecord(waiting.launchId)),
    JSON.stringify(waiting),
  );
  const expired = launchIntent({ consumerRoot: '/srv/e', createdAt: old }, live);
  await writeFile(
    path.join(state, launchRecord(expired.launchId)),
    JSON.stringify(expired),
  );
  await mkdir(path.join(state, `${expired.launchId}.runtime/package`), {
    recursive: true,
  });
  const corrupt = leaseFor(
    launchIntent({ consumerRoot: '/srv/f', createdAt: old }, dead),
    dead,
    old,
  );
  await writeFile(path.join(state, leaseRecord(corrupt.launch.launchId)), '{not json');

  const outcome = await reapDeadConsumerUpdateLaunches(context, now);

  expect(
    outcome.reaped.map((entry) => [entry.launchId, entry.reason, entry.phase]).sort(),
  ).toEqual(
    [
      [entries.deadAndStale.launch.launchId, 'worker-gone', 'applying'],
      [expired.launchId, 'launch-expired', null],
    ].sort(),
  );
  expect(outcome.unverifiable.map((entry) => entry.launchId)).toEqual([
    corrupt.launch.launchId,
  ]);
  const remaining = (await readdir(state)).sort();
  expect(remaining).toEqual(
    [
      leaseRecord(entries.deadButRecent.launch.launchId),
      launchRecord(entries.deadButRecent.launch.launchId),
      leaseRecord(entries.aliveAndStale.launch.launchId),
      launchRecord(entries.aliveAndStale.launch.launchId),
      launchRecord(waiting.launchId),
      leaseRecord(corrupt.launch.launchId),
    ].sort(),
  );
  // The recent terminal lease becomes reapable once a launch validity has passed.
  const later = await reapDeadConsumerUpdateLaunches(context, now + LAUNCH_VALIDITY_MS);
  expect(later.reaped.map((entry) => entry.launchId)).toContain(
    entries.deadButRecent.launch.launchId,
  );
});

test('runtime debris with no launch record is released only after a launch validity', async () => {
  const state = await stateRoot();
  const orphanId = crypto.randomUUID();
  const runtime = path.join(state, `${orphanId}.runtime`);
  await mkdir(runtime);
  const now = Date.now();
  expect(
    (await reapDeadConsumerUpdateLaunches({ stateRoot: state }, now)).reaped,
  ).toEqual([]);
  const aged = new Date(now - LAUNCH_VALIDITY_MS - 1000);
  await utimes(runtime, aged, aged);
  const outcome = await reapDeadConsumerUpdateLaunches({ stateRoot: state }, now);
  expect(outcome.reaped).toEqual([
    { launchId: orphanId, reason: 'launch-expired', phase: null, crashRecord: null },
  ]);
  expect(await readdir(state)).toEqual([]);
});

test('one pass is bounded and the rest drains on the next', async () => {
  const state = await stateRoot();
  const worker = await deadWorker();
  const long = Date.now() - HOUR_MS;
  const surplus = 3;
  for (let index = 0; index < REAP_SCAN_MAX + surplus; index += 1) {
    const intent = launchIntent(
      { consumerRoot: '/srv/consumer', createdAt: long },
      worker,
    );
    // Intent-only entries keep the fixture to one small file per launch.
    await writeFile(
      path.join(state, launchRecord(intent.launchId)),
      JSON.stringify(intent),
    );
  }
  const first = await reapDeadConsumerUpdateLaunches({ stateRoot: state });
  expect(first.reaped).toHaveLength(REAP_SCAN_MAX);
  const second = await reapDeadConsumerUpdateLaunches({ stateRoot: state });
  expect(second.reaped).toHaveLength(surplus);
  expect(await readdir(state)).toEqual([]);
}, 120_000);

test('a state directory that does not exist yet has nothing to reap', async () => {
  const state = path.join(await stateRoot(), 'missing');
  expect(await reapDeadConsumerUpdateLaunches({ stateRoot: state })).toEqual({
    reaped: [],
    unverifiable: [],
  });
});

test('a worker that died while changing the tree leaves its lease in the consumer before it is released', async () => {
  const state = await stateRoot();
  const consumerRoot = await tempRoot('consumer-crash-root-');
  const dead = await deadWorker();
  const old = Date.now() - HOUR_MS;
  const phases: ConsumerUpdateLease['phase'][] = [
    'applying',
    'settling',
    'awaiting-admission',
  ];
  const leases = phases.map((phase) =>
    leaseFor(launchIntent({ consumerRoot, createdAt: old }, dead), dead, old, phase),
  );
  for (const lease of leases) await writeOrphan(state, lease);

  const outcome = await reapDeadConsumerUpdateLaunches({ stateRoot: state });

  const directory = path.join(consumerRoot, CRASH_RECORD_DIRECTORY);
  const retained = await readdir(directory);
  expect(retained).toHaveLength(2);
  const byLaunch = new Map(outcome.reaped.map((entry) => [entry.launchId, entry]));
  for (const lease of leases) {
    const reaped = byLaunch.get(lease.launch.launchId);
    const partial = lease.phase !== 'awaiting-admission';
    expect(reaped?.crashRecord !== null).toBe(partial);
    if (!reaped?.crashRecord) continue;
    const record = JSON.parse(await Bun.file(reaped.crashRecord).text());
    expect(record.lease.launch.launchId).toBe(lease.launch.launchId);
    expect(record.lease.phase).toBe(lease.phase);
  }
  expect(await readdir(state)).toEqual([]);
});

test('a crash record that cannot be written keeps the launch and its lease', async () => {
  const state = await stateRoot();
  const consumerRoot = await tempRoot('consumer-crash-root-');
  await Bun.write(
    path.join(consumerRoot, '.devkit'),
    'a file where the directory belongs',
  );
  const dead = await deadWorker();
  const old = Date.now() - HOUR_MS;
  const lease = leaseFor(
    launchIntent({ consumerRoot, createdAt: old }, dead),
    dead,
    old,
    'applying',
  );
  await writeOrphan(state, lease);

  const outcome = await reapDeadConsumerUpdateLaunches({ stateRoot: state });

  expect(outcome.reaped).toEqual([]);
  expect(outcome.unverifiable.map((entry) => entry.launchId)).toEqual([
    lease.launch.launchId,
  ]);
  expect(await readdir(state)).toContain(leaseRecord(lease.launch.launchId));
});

test('a consumer keeps only the newest crash records', async () => {
  const consumerRoot = await tempRoot('consumer-crash-root-');
  const dead = await deadWorker();
  const base = Date.now() - HOUR_MS;
  const launches: string[] = [];
  for (let index = 0; index < CRASH_RECORDS_MAX + 2; index += 1) {
    const lease = leaseFor(
      launchIntent({ consumerRoot, createdAt: base }, dead),
      dead,
      base,
      'applying',
    );
    launches.push(lease.launch.launchId);
    await recordConsumerUpdateCrash(lease, base + index);
  }
  const kept = await readdir(path.join(consumerRoot, CRASH_RECORD_DIRECTORY));
  expect(kept).toHaveLength(CRASH_RECORDS_MAX);
  for (const launchId of launches.slice(-CRASH_RECORDS_MAX))
    expect(kept.some((name) => name.endsWith(`-${launchId}.json`))).toBe(true);
});

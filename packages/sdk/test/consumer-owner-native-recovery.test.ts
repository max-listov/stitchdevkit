import { expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { until } from '../../../test/fixtures/until.ts';
import {
  LAUNCH_VALIDITY_MS,
  LEASE_INVENTORY_MAX,
} from '../src/consumer-update/budgets.ts';
import { deliverConsumerUpdateAdmission } from '../src/consumer-update/owner-admission.ts';
import { ConsumerUpdateAdmissionResponseSchema } from '../src/consumer-update/owner-contract.ts';
import { CRASH_RECORD_DIRECTORY } from '../src/consumer-update/owner-crash-record.ts';
import { reapDeadConsumerUpdateLaunches } from '../src/consumer-update/owner-reap.ts';
import {
  listConsumerUpdateLeases,
  readConsumerUpdateLease,
} from '../src/consumer-update/owner-state.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';
import {
  deadWorker,
  launchIntent,
  leaseFor,
  writeOrphan,
} from './fixtures/consumer-owner-records.ts';

const { prepared, launch, parkInstallation, alive } = nativeOwnerHarness();

test('a worker killed with SIGKILL while applying leaves no authority residue, and the next launch applies', async () => {
  const consumer = await prepared();
  await parkInstallation(consumer.consumerRoot);
  const first = await launch(consumer);
  const failure = first.finish('admit').then(
    () => null,
    (error: unknown) => error,
  );
  const pids = z.array(z.number());
  const parkedPath = path.join(consumer.consumerRoot, 'install-pids');
  await until(() => Bun.file(parkedPath).exists(), 60_000, 'the install parked its pids');
  const parked = pids.parse(JSON.parse(await readFile(parkedPath, 'utf8')));
  // Mid-apply: the worker holds the lock and has published its lease, but no receipt file exists anywhere.
  expect(
    await Bun.file(
      path.join(consumer.consumerRoot, '.devkit/update-authority.json'),
    ).exists(),
  ).toBe(false);
  expect(
    (await readConsumerUpdateLease(first.ready.launchId, consumer.context))?.phase,
  ).toBe('applying');

  for (const pid of [first.ready.lease.worker.pid, ...parked])
    process.kill(pid, 'SIGKILL');
  expect(await failure).toBeInstanceOf(Error);
  await until(
    () => ![first.ready.lease.worker.pid, ...parked].some(alive),
    10_000,
    'the killed worker and its parked children left the process table',
  );
  expect(
    await Bun.file(
      path.join(consumer.consumerRoot, '.devkit/update-authority.json'),
    ).exists(),
  ).toBe(false);

  await writeFile(path.join(consumer.consumerRoot, 'install-release'), 'yes');
  const second = await launch(consumer);
  const completed = await second.finish('admit');
  expect(completed.code, completed.stderr).toBe(0);
  expect(JSON.parse(completed.stdout).result.mode).toBe('applied');
  expect(
    (
      await Bun.file(
        path.join(consumer.consumerRoot, 'node_modules/stitchdevkit/package.json'),
      ).json()
    ).version,
  ).toBe('9.0.1');

  // The dead launch is still recorded until a launch validity has passed; then a pass releases it.
  expect(
    await readConsumerUpdateLease(first.ready.launchId, consumer.context),
  ).not.toBeNull();
  const reaped = await reapDeadConsumerUpdateLaunches(
    consumer.context,
    Date.now() + LAUNCH_VALIDITY_MS,
  );
  const crashDirectory = path.join(consumer.consumerRoot, CRASH_RECORD_DIRECTORY);
  const [crashName] = await readdir(crashDirectory);
  const crashRecord = path.join(crashDirectory, crashName ?? '');
  expect(crashName).toEndWith(`-${first.ready.launchId}.json`);
  expect(reaped.reaped).toEqual([
    {
      launchId: first.ready.launchId,
      reason: 'worker-gone',
      phase: 'applying',
      crashRecord,
    },
  ]);
  const retained = JSON.parse(await readFile(crashRecord, 'utf8'));
  expect(retained.lease.phase).toBe('applying');
  expect(retained.lease.launch.launchId).toBe(first.ready.launchId);
  expect(
    await readConsumerUpdateLease(first.ready.launchId, consumer.context),
  ).toBeNull();
}, 240_000);

test('a backlog of orphaned leases beyond the inventory ceiling is reaped by the next launch, which is then admitted', async () => {
  const consumer = await prepared();
  const dead = await deadWorker();
  const long = Date.now() - 2 * LAUNCH_VALIDITY_MS;
  for (let index = 0; index <= LEASE_INVENTORY_MAX; index += 1) {
    const intent = launchIntent(
      { consumerRoot: consumer.consumerRoot, createdAt: long },
      dead,
    );
    await writeOrphan(consumer.stateRoot, leaseFor(intent, dead, long));
  }
  await expect(listConsumerUpdateLeases(consumer.context)).rejects.toThrow(
    'inventory budget',
  );

  const input = await launch(consumer);
  const completed = await input.finish('admit');

  expect(completed.code, completed.stderr).toBe(0);
  expect(completed.terminalPhase).toBe('completed');
  expect(await listConsumerUpdateLeases(consumer.context)).toEqual([]);
}, 240_000);

test('a delivered admission cannot be replayed after its launch completes, nor into a later launch', async () => {
  const consumer = await prepared();
  const first = await launch(consumer);
  const completed = await first.finish('admit');
  expect(completed.code, completed.stderr).toBe(0);
  const response = ConsumerUpdateAdmissionResponseSchema.parse(
    await Bun.file(path.join(consumer.root, 'delivered.json')).json(),
  );
  const used = response.exactProof.lease;

  // The completed launch has no lease left to admit into.
  await expect(
    deliverConsumerUpdateAdmission(
      {
        leaseId: used.leaseId,
        generation: used.generation,
        nonce: used.nonce,
        receipt: response.receipt,
        exactProof: response.exactProof,
      },
      consumer.context,
    ),
  ).rejects.toThrow('live lease generation or nonce refused');

  // A later launch is awaiting admission with its own identity; the old receipt is bound to the old one.
  const second = await launch(consumer);
  await expect(
    deliverConsumerUpdateAdmission(
      {
        leaseId: second.ready.lease.leaseId,
        generation: second.ready.lease.generation,
        nonce: second.ready.lease.nonce,
        receipt: response.receipt,
        exactProof: response.exactProof,
      },
      consumer.context,
    ),
  ).rejects.toThrow('exact proof lease, generation or nonce refused');
  expect((await second.finish('cancel')).code).toBe(1);
}, 240_000);

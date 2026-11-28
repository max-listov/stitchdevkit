import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LAUNCH_VALIDITY_MS } from '../src/consumer-update/budgets.ts';
import { listConsumerUpdateLeases } from '../src/consumer-update/owner-state.ts';
import { verifyInstalledRelease } from '../src/installed-release.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';
import {
  deadWorker,
  launchIntent,
  leaseFor,
  writeOrphan,
} from './fixtures/consumer-owner-records.ts';

const { prepared, launch } = nativeOwnerHarness();

test('a first adoption goes through the same owning path, with the controller-supplied declaration', async () => {
  const consumer = await prepared({ firstAdoption: 'declared' });
  expect(
    await Bun.file(
      path.join(consumer.consumerRoot, '.devkit/dependencies.json'),
    ).exists(),
  ).toBe(false);
  const completed = await (await launch(consumer)).finish('admit');
  expect(completed.code, completed.stderr).toBe(0);
  expect(JSON.parse(completed.stdout).result.mode).toBe('applied');
  expect(completed.terminalPhase).toBe('completed');
  const installed = await verifyInstalledRelease({
    root: consumer.consumerRoot,
    publicKeyPem: consumer.publicKeyPem,
  });
  expect(installed.version).toBe('9.0.1');
}, 240_000);

test('a first adoption without a declaration refuses before touching the consumer', async () => {
  const consumer = await prepared({ firstAdoption: 'undeclared' });
  const before = await readFile(path.join(consumer.consumerRoot, 'package.json'), 'utf8');
  /* The launch itself refuses, before a worker exists, naming the adoption. */
  await expect(launch(consumer)).rejects.toThrow('consumer-update-not-adopted:');
  expect(await readFile(path.join(consumer.consumerRoot, 'package.json'), 'utf8')).toBe(
    before,
  );
  expect(
    await Bun.file(
      path.join(consumer.consumerRoot, '.devkit/dependencies.json'),
    ).exists(),
  ).toBe(false);
}, 240_000);

test('state an older updater left, a v1 receipt in the consumer root and a v1 admission record of a dead launch, blocks nothing and is never trusted', async () => {
  const consumer = await prepared();
  /* The shape of `consumer-update-authority/v1`: it carried `soleMutatorRevision`, which v2 removed. */
  const stale = `${JSON.stringify({
    schema: 'consumer-update-authority/v1',
    consumerRoot: consumer.consumerRoot,
    updaterDigest: 'a'.repeat(64),
    protocol: 'owner-file/v1',
    issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
    expiresAt: new Date(Date.now() - 3_000_000).toISOString(),
    quiescenceEvidenceRef: `sha256:${'b'.repeat(64)}`,
    soleMutatorRevision: 'a'.repeat(64),
    signature: 'c2lnbmF0dXJl',
  })}\n`;
  const receiptFile = path.join(consumer.consumerRoot, '.devkit/update-authority.json');
  await mkdir(path.dirname(receiptFile), { recursive: true });
  await writeFile(receiptFile, stale);
  const dead = await deadWorker();
  const long = Date.now() - 2 * LAUNCH_VALIDITY_MS;
  const intent = launchIntent(
    { consumerRoot: consumer.consumerRoot, createdAt: long },
    dead,
  );
  await writeOrphan(consumer.stateRoot, leaseFor(intent, dead, long));
  const admission = path.join(consumer.stateRoot, `${intent.launchId}.admission.json`);
  await writeFile(admission, stale);

  const completed = await (await launch(consumer)).finish('admit');

  expect(completed.code, completed.stderr).toBe(0);
  expect(completed.terminalPhase).toBe('completed');
  expect(await readFile(receiptFile, 'utf8')).toBe(stale);
  expect(await Bun.file(admission).exists()).toBe(false);
  expect(await listConsumerUpdateLeases(consumer.context)).toEqual([]);
}, 240_000);

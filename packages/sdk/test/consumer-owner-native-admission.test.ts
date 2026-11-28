import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../test/fixtures/until.ts';
import { assertConsumerHeldLock } from '../src/consumer-update/owner-native.ts';
import { readConsumerUpdateLease } from '../src/consumer-update/owner-state.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';

const { running } = nativeOwnerHarness();

for (const mode of ['expired', 'wrong-nonce', 'cancel']) {
  test(`native owner ${mode} admission refuses before consumer mutation`, async () => {
    const input = await running();
    const before = await readFile(path.join(input.consumerRoot, 'package.json'), 'utf8');
    const completed = await input.finish(mode);
    expect(completed.code).toBe(1);
    expect(await readFile(path.join(input.consumerRoot, 'package.json'), 'utf8')).toBe(
      before,
    );
    expect(completed.terminalPhase).toBe('refused');
    expect(await readConsumerUpdateLease(input.ready.launchId, input.context)).toBeNull();
    if (mode !== 'cancel') {
      const refusal = await Bun.file(path.join(input.root, 'refusal.json')).json();
      expect(refusal.reason).toContain(mode === 'expired' ? 'validity' : 'nonce');
    }
  }, 120_000);
}

test('missing admission expires in the actual held owner scope without applying consumer bytes', async () => {
  const input = await running({ admissionWaitMs: 1000 });
  const before = await readFile(path.join(input.consumerRoot, 'package.json'), 'utf8');
  await until(
    async () =>
      (await readConsumerUpdateLease(input.ready.launchId, input.context))?.phase ===
      'refused',
    3_000,
    'the unadmitted launch was refused',
  );
  expect(
    (await readConsumerUpdateLease(input.ready.launchId, input.context))?.phase,
  ).toBe('refused');
  const completed = await input.finish('observe');
  expect(completed.code).toBe(1);
  expect(completed.stderr).toContain('admission missing or expired before mutation');
  expect(await readFile(path.join(input.consumerRoot, 'package.json'), 'utf8')).toBe(
    before,
  );
}, 120_000);

test('native FD proof refuses a process that does not actually hold the worker lock', async () => {
  const input = await running();
  await expect(
    assertConsumerHeldLock({
      ...input.ready.lease,
      worker: { ...input.ready.lease.worker, pid: process.pid },
    }),
  ).rejects.toThrow('descriptor is not held');
  expect((await input.finish('cancel')).code).toBe(1);
}, 120_000);

import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import { readConsumerUpdateLease } from '../src/consumer-update/owner-state.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';

const { running, parkInstallation } = nativeOwnerHarness();

test('fixture cancellation settles its pending native worker before scratch is removed', async () => {
  const input = await running();
  const before = await readFile(path.join(input.consumerRoot, 'package.json'));
  input.parent.kill('SIGTERM');
  expect(await input.parent.exited).toBe(0);
  expect(await readConsumerUpdateLease(input.ready.launchId, input.context)).toBeNull();
  expect(
    await Bun.file(path.join(input.consumerRoot, '.devkit/update.lock')).exists(),
  ).toBe(false);
  expect(await readFile(path.join(input.consumerRoot, 'package.json'))).toEqual(before);
}, 120_000);

test('SIGTERM during actual installation preserves the held lock through complete settlement', async () => {
  const input = await running();
  const installation = await parkInstallation(input.consumerRoot);
  const settling = input.finish('admit');
  try {
    if (!(await installation.wait(input.parent))) {
      const completed = await settling;
      throw new Error(`Worker exited before install barrier: ${completed.stderr}`);
    }
    process.kill(input.ready.lease.worker.pid, 'SIGTERM');
    let overlapped = false;
    await expect(
      withExclusiveLock(
        path.join(input.consumerRoot, '.devkit/update.lock'),
        () => {
          overlapped = true;
        },
        { timeoutMs: 20, ownerlessGraceMs: null },
      ),
    ).rejects.toThrow('held');
    expect(overlapped).toBe(false);
  } finally {
    await installation.release();
    await settling;
  }
  const completed = await settling;
  expect(completed.code, completed.stderr).toBe(0);
  expect(completed.terminalPhase).toBe('completed');
  expect(JSON.parse(completed.stdout).result.next.version).toBe('9.0.1');
  expect(
    await Bun.file(path.join(input.consumerRoot, '.devkit/update.lock')).exists(),
  ).toBe(false);
}, 120_000);

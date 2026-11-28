import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import { until } from '../../../test/fixtures/until.ts';
import { readConsumerUpdateLease } from '../src/consumer-update/owner-state.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';

const { running } = nativeOwnerHarness();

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
  const packagePath = path.join(input.consumerRoot, 'package.json');
  const metadata = JSON.parse(await readFile(packagePath, 'utf8'));
  await writeFile(
    path.join(input.consumerRoot, 'install-wait.ts'),
    'await Bun.write("install-started","yes");const deadline=Date.now()+60_000;while(!(await Bun.file("install-release").exists())){if(Date.now()>=deadline)throw new Error("fixture install barrier timed out");await Bun.sleep(20);}\n',
  );
  metadata.scripts.postinstall = 'bun ./install-wait.ts';
  await writeFile(packagePath, JSON.stringify(metadata));
  const settling = input.finish('admit');
  try {
    await until(
      async () =>
        (await Bun.file(path.join(input.consumerRoot, 'install-started'))
          .text()
          .catch(() => null)) === 'yes' || input.parent.exitCode !== null,
      60_000,
      'the install started, or the parent ended',
    );
    const marker = await Bun.file(path.join(input.consumerRoot, 'install-started'))
      .text()
      .catch(() => null);
    if (marker !== 'yes') {
      if (input.parent.exitCode !== null) {
        const completed = await settling;
        throw new Error(`Worker exited before install barrier: ${completed.stderr}`);
      }
      throw new Error('Native fixture did not reach the install barrier');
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
    await writeFile(path.join(input.consumerRoot, 'install-release'), 'yes');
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

import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { NodeStateLockTimeoutError, withNodeStateLock } from '../src/node/state-lock.ts';
import { NodeUpdateCancelled } from '../src/node/update/cancellation.ts';
import { NodeUpdateResultSchema } from '../src/node/update/contract.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

/**
 * An installer that is still running when the deadline passes, in two endings: it finishes its
 * switch (the switch ignores cancellation), or it honours the cancellation before the switch.
 * Either way the run waits for it with the lock held and reports what the installer did.
 */
async function deadlineDuringLiveInstall(ending: 'switched' | 'cancelled-before-switch') {
  const node = await configured();
  const release = path.join(node.root, 'installer-may-finish');
  let installer: ReturnType<typeof spawnUnderTest> | null = null;
  let cancellationAsked!: () => void;
  const asked = new Promise<void>((resolve) => {
    cancellationAsked = resolve;
  });
  const pending = runNodeUpdate({
    request: { mode: 'apply' },
    platform: 'linux',
    targetRoot: node.targetRoot,
    homeDirectory: node.root,
    euid: 0,
    deadlineMs: 1_500,
    abortGraceMs: 100,
    previousWriters: { processTable: async () => [] },
    verify: verified,
    apply: async (input) => {
      input.onStage?.('install', 'started');
      input.signal?.addEventListener('abort', () => cancellationAsked(), { once: true });
      installer = spawnUnderTest(
        ['/bin/sh', '-c', 'while [ ! -e "$1" ]; do sleep 0.05; done', 'sh', release],
        {
          cwd: input.scratchRoot,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          timeout: 20_000,
        },
      );
      await installer.exited;
      input.onStage?.('install', 'completed');
      if (ending === 'cancelled-before-switch') throw new NodeUpdateCancelled();
      await mkdir(path.join(node.libraryRoot, input.version), { recursive: true });
      await rm(path.join(node.libraryRoot, 'current'));
      await symlink(
        path.join(node.libraryRoot, input.version),
        path.join(node.libraryRoot, 'current'),
      );
      return { ok: true, detail: 'installer finished its switch' };
    },
  });
  let settled = false;
  void pending.finally(() => {
    settled = true;
  });
  /* The deadline reached the operation inside install and asked the installer to cancel. */
  await asked;
  // sleeps: a window twenty times the abort grace in which the run must not abandon a live installer.
  await Bun.sleep(2_000);
  expect(settled).toBe(false);
  if (installer === null) throw new Error('Expected the installer to have started');
  const live: ReturnType<typeof spawnUnderTest> = installer;
  expect(live.exitCode).toBeNull();
  expect(() => process.kill(live.pid, 0)).not.toThrow();
  await expect(
    withNodeStateLock(
      { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
      async () => 'unreachable',
    ),
  ).rejects.toBeInstanceOf(NodeStateLockTimeoutError);
  await writeFile(release, 'finish');
  const result = await pending;
  expect(live.exitCode).toBe(0);
  expect(
    await withNodeStateLock(
      { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
      async () => 'free',
    ),
  ).toBe('free');
  return { node, result };
}

test('a deadline during a live install waits for the installer, holds the lock, and reports its switch', async () => {
  const { result } = await deadlineDuringLiveInstall('switched');
  expect(result).toMatchObject({
    status: 'updated',
    observedVersion: '2.0.0',
    selfVerification: 'verified',
  });
}, 20_000);

test('an installer that honours the deadline before its switch ends the run as operation-timeout at install', async () => {
  const { node, result } = await deadlineDuringLiveInstall('cancelled-before-switch');
  expect(result).toMatchObject({
    status: 'failed',
    stage: 'install',
    detail: 'node-update-operation-timeout',
    observedVersion: '1.0.0',
  });
  expect(
    NodeUpdateResultSchema.parse(
      JSON.parse(await readFile(path.join(node.stateRoot, 'node-update.json'), 'utf8')),
    ).detail,
  ).toBe('node-update-operation-timeout');
}, 20_000);

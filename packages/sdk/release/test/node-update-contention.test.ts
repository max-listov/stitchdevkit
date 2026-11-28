import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NodeStateLockTimeoutError, withNodeStateLock } from '../src/node/state-lock.ts';
import { nodeUpdateExitCode } from '../src/node/update/contract.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import {
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../src/system/kernel-file-lock.ts';

const tempRoot = temporaryRoots();

test('a typed timeout from inside the protected action is a failure, not updater contention', async () => {
  const root = await tempRoot('node-nested-timeout-');
  const cause = new NodeStateLockTimeoutError(
    'node-update',
    new KernelFileLockTimeoutError('/nested/lock', 0),
  );
  const errors: unknown[] = [];
  const result = await runNodeUpdate({
    request: { mode: 'apply' },
    platform: 'linux',
    targetRoot: root,
    homeDirectory: root,
    euid: 0,
    onEvent: () => {
      throw cause;
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  expect(result.status).toBe('failed');
  expect(result.detail).not.toBe('node-update-busy');
  expect(errors).toContain(cause);
});

test('only an outer lock acquisition timeout is classified as contention', async () => {
  const root = await tempRoot('node-contention-');
  const nested = new KernelFileLockTimeoutError('/another/lock', 0);
  await expect(
    withNodeStateLock({ stateRoot: root, name: 'node-update', waitMs: 0 }, async () => {
      throw nested;
    }),
  ).rejects.toBe(nested);
  let release: () => void = () => {
    throw new Error('holder not started');
  };
  let acquired: () => void = () => {
    throw new Error('barrier not ready');
  };
  const entered = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const holding = withNodeStateLock(
    { stateRoot: root, name: 'node-update' },
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        acquired();
      }),
  );
  await entered;
  try {
    await expect(
      withNodeStateLock(
        { stateRoot: root, name: 'node-update', waitMs: 0 },
        async () => 'unreachable',
      ),
    ).rejects.toBeInstanceOf(NodeStateLockTimeoutError);
  } finally {
    release();
    await holding;
  }
});

test('a node busy with its scheduled update returns a named refusal without replacing the writer receipt', async () => {
  const root = await tempRoot('node-update-busy-');
  const paths = hostAppsPlatformPaths({
    platform: 'linux',
    homeDirectory: root,
    targetRoot: root,
  });
  let release: () => void = () => {
    throw new Error('holder not started');
  };
  let acquired: () => void = () => {
    throw new Error('barrier not ready');
  };
  const entered = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const holding = withNodeStateLock(
    { stateRoot: paths.stateRoot, name: 'node-update' },
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        acquired();
      }),
  );
  await entered;
  try {
    const result = await runNodeUpdate({
      request: { mode: 'apply' },
      platform: 'linux',
      targetRoot: root,
      homeDirectory: root,
      euid: 0,
    });
    expect(result.status).toBe('busy');
    expect(result.detail).toBe('node-update-busy');
    expect(result.stage).toBe('preflight');
    expect(result.proof).toBeNull();
    expect(result.busyHolder?.pid).toBe(process.pid);
    expect(Number.isNaN(Date.parse(result.busyHolder?.acquiredAt ?? ''))).toBe(false);
    expect(nodeUpdateExitCode(result)).toBe(4);
    await expect(
      readFile(path.join(paths.stateRoot, 'node-update.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readdir(path.join(paths.stateRoot, NODE_UPDATE_FAILURES_DIRECTORY)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    release();
    await holding;
  }
}, 20_000);

test.each([
  ['empty', ''],
  ['corrupt json', '{not-json'],
  [
    'legacy holder',
    JSON.stringify({
      holder: 'token',
      pid: 42,
      acquiredAt: '2026-11-24T00:00:00.000Z',
    }),
  ],
  [
    'invalid pid',
    JSON.stringify({
      holder: 'kernel-flock',
      pid: -1,
      acquiredAt: '2026-11-24T00:00:00.000Z',
    }),
  ],
  [
    'oversized trace',
    JSON.stringify({
      holder: 'kernel-flock',
      pid: 42,
      acquiredAt: '2026-11-24T00:00:00.000Z',
      pad: 'x'.repeat(5_000),
    }),
  ],
])(
  'lock contention fails open to null holder when lock trace is %s',
  async (_label, contents) => {
    const root = await tempRoot('node-lock-trace-fail-open-');
    const lockFile = path.join(root, 'locks', 'node-update.lock');
    await mkdir(path.dirname(lockFile), { recursive: true });
    await writeFile(lockFile, contents);
    let release!: () => void;
    let acquired!: () => void;
    const entered = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const holding = withKernelFileLock(
      lockFile,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          acquired();
        }),
      undefined,
      1_000,
      { trace: false },
    );
    await entered;
    try {
      let caught: unknown;
      try {
        await withNodeStateLock(
          { stateRoot: root, name: 'node-update', waitMs: 0 },
          async () => 'unreachable',
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(NodeStateLockTimeoutError);
      if (!(caught instanceof NodeStateLockTimeoutError))
        throw new Error('Expected NodeStateLockTimeoutError');
      expect(caught.holder).toBeNull();
    } finally {
      release();
      await holding;
    }
  },
);

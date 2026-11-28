import { expect, test } from 'bun:test';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { acquireRunScratch, withRunScratch } from '../src/run-scratch.ts';
import {
  measureScratchCleanup,
  type RunScratchCleanupOperation,
} from '../src/run-scratch-cleanup-timing.ts';
import { terminateRootedIn } from '../src/run-scratch-processes.ts';

const tempRoot = temporaryRoots();

test('cleanup measures lookup, termination and confirmed removal on a red action', async () => {
  const base = await tempRoot('cleanup-timing-');
  const operations: RunScratchCleanupOperation[] = [];
  let root = '';
  const failure = new Error('original gate failed');
  await expect(
    withRunScratch(
      {
        prefix: 'gate',
        base,
        onCleanupOperation: (operation) => operations.push(operation),
      },
      async (scratch) => {
        root = scratch.root;
        await writeFile(path.join(root, 'bytes'), 'gate output');
        throw failure;
      },
    ),
  ).rejects.toBe(failure);
  expect(await stat(root).catch(() => null)).toBeNull();
  expect(operations.map((operation) => [operation.id, operation.status])).toEqual([
    ['process-lookup', 'succeeded'],
    ['process-termination', 'succeeded'],
    ['filesystem-removal', 'succeeded'],
  ]);
  for (const operation of operations) {
    expect(operation.durationMs).toBe(
      Date.parse(operation.finishedAt) - Date.parse(operation.startedAt),
    );
  }
});

test('cleanup failure preserves the original gate error and its own failure', async () => {
  const base = await tempRoot('cleanup-timing-');
  const gateFailure = new Error('original gate failed');
  const cleanupFailure = new Error('cleanup failed');
  const result = await withRunScratch({ prefix: 'gate', base }, async (scratch) => {
    const release = scratch.release.bind(scratch);
    scratch.release = async () => {
      await release();
      throw cleanupFailure;
    };
    throw gateFailure;
  }).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  if (!(result instanceof AggregateError)) throw new Error('expected both failures');
  expect(result.errors).toEqual([gateFailure, cleanupFailure]);
});

test('a failed cleanup operation emits failed timing and keeps its cause', async () => {
  const operations: RunScratchCleanupOperation[] = [];
  const failure = new Error('removal refused');
  await expect(
    measureScratchCleanup(
      'filesystem-removal',
      (operation) => operations.push(operation),
      async () => {
        throw failure;
      },
      () => ({ status: 'succeeded', detail: null }),
    ),
  ).rejects.toBe(failure);
  expect(operations[0]?.status).toBe('failed');
  expect(operations[0]?.detail).toBe('removal refused');
});

test('release remains idempotent with measured operations', async () => {
  const operations: RunScratchCleanupOperation[] = [];
  const scratch = await acquireRunScratch({
    prefix: 'idempotent',
    base: await tempRoot('cleanup-timing-'),
    onCleanupOperation: (operation) => operations.push(operation),
  });
  await scratch.release();
  await scratch.release();
  const removals = operations.filter(
    (operation) => operation.id === 'filesystem-removal',
  );
  expect(removals).toHaveLength(2);
  expect(removals.every((operation) => operation.status === 'succeeded')).toBe(true);
  /* A host process this account may not inspect makes the lookup honestly unknown, never a failure. */
  for (const operation of operations.filter((each) => each.id !== 'filesystem-removal'))
    expect(
      operation.status === 'succeeded' ||
        (operation.status === 'unknown' && operation.detail !== null),
    ).toBe(true);
});

test('unavailable lookup is measured as unknown and never as an empty successful stop', async () => {
  const operations: RunScratchCleanupOperation[] = [];
  const result = await terminateRootedIn(
    '/controlled-scratch',
    () => {
      throw new Error('no process was identified, so none may be signalled');
    },
    (operation) => operations.push(operation),
    { platform: 'darwin', lsof: null },
  );
  expect(result.stopped).toBe(0);
  expect(result.unknown).toContain('no lsof');
  expect(operations.map((operation) => operation.status)).toEqual(['unknown', 'unknown']);
});

for (const response of [
  { code: 2, stdout: '' },
  {
    code: 1,
    stdout: 'p424242\nn/controlled/root/file\n',
    stderr: 'lsof: Permission denied',
  },
]) {
  test(`incomplete lsof output is unknown (${response.code}, ${response.stderr ?? 'no diagnostic'})`, async () => {
    const operations: RunScratchCleanupOperation[] = [];
    let signals = 0;
    const result = await terminateRootedIn(
      '/controlled/root',
      () => {
        signals += 1;
        return true;
      },
      (operation) => operations.push(operation),
      { platform: 'darwin', lsof: '/controlled/lsof', run: async () => response },
    );
    expect(result.stopped).toBe(0);
    expect(result.unknown).toContain('could not completely inspect');
    expect(signals).toBe(0);
    expect(operations.map((operation) => operation.status)).toEqual([
      'unknown',
      'unknown',
    ]);
  });
}

test('signal refusal stays distinct from unavailable lookup and a stopped process', async () => {
  const operations: RunScratchCleanupOperation[] = [];
  const result = await terminateRootedIn(
    '/controlled-scratch',
    () => {
      throw Object.assign(new Error('not allowed'), { code: 'EPERM' });
    },
    (operation) => operations.push(operation),
    {
      platform: 'darwin',
      lsof: '/controlled/lsof',
      run: async () => ({ code: 0, stdout: 'p424242\nn/controlled-scratch/inside\n' }),
    },
  );
  expect(result.stopped).toBe(0);
  expect(result.refused).toBe(1);
  expect(operations.map((operation) => operation.status)).toEqual([
    'succeeded',
    'refused',
  ]);
  expect(operations[1]?.detail).toContain('refused SIGKILL');
});

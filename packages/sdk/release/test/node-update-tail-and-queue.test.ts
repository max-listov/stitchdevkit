import { expect, jest, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { withNodeStateLock } from '../src/node/state-lock.ts';
import {
  NODE_UPDATE_FAILURES_DIRECTORY,
  type NodeUpdateFailure,
} from '../src/node/update/failure-records.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { configured } from './fixtures/node-update-node.ts';

/** The failure records a node keeps, or none when it never filed one. */
async function failureRecords(stateRoot: string): Promise<string[]> {
  return readdir(path.join(stateRoot, NODE_UPDATE_FAILURES_DIRECTORY)).catch(
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    },
  );
}

test('an apply cancelled while it waits for a busy lock is cancelled and files no failure', async () => {
  const node = await configured();
  const before = await failureRecords(node.stateRoot);
  let release!: () => void;
  let acquired!: () => void;
  const entered = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const holding = withNodeStateLock(
    { stateRoot: node.stateRoot, name: 'node-update' },
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        acquired();
      }),
  );
  await entered;
  try {
    const controller = new AbortController();
    let applied = false;
    const pending = runNodeUpdate({
      request: { mode: 'apply' },
      platform: 'linux',
      targetRoot: node.targetRoot,
      homeDirectory: node.root,
      euid: 0,
      signal: controller.signal,
      apply: async () => {
        applied = true;
        return { ok: true, detail: 'unreachable' };
      },
    });
    controller.abort(new Error('operator cancelled node update'));
    const result = await pending;
    expect(applied).toBe(false);
    expect(result).toMatchObject({
      status: 'cancelled',
      mode: 'apply',
      stage: 'preflight',
      selfVerification: 'not-run',
    });
    expect(await failureRecords(node.stateRoot)).toEqual(before);
  } finally {
    release();
    await holding;
  }
});

test('a failure record that never finishes is bounded, and the run still answers and frees the lock', async () => {
  const node = await configured();
  const compile = Promise.withResolvers<AbortSignal | undefined>();
  const finishCompile = Promise.withResolvers<{ ok: boolean; detail: string }>();
  const recording = Promise.withResolvers<NodeUpdateFailure>();
  const finishRecord = Promise.withResolvers<string>();
  const errors: string[] = [];
  const deadlineMs = 300;
  const abortGraceMs = 50;
  const tailStepMs = 200;

  // The signed delivery and replication run for real while the test clock stays still.
  jest.useFakeTimers();
  try {
    const pending = runNodeUpdate({
      request: { mode: 'apply' },
      platform: 'linux',
      targetRoot: node.targetRoot,
      homeDirectory: node.root,
      euid: 0,
      deadlineMs,
      abortGraceMs,
      tailStepMs,
      previousWriters: { processTable: async () => [] },
      apply: (input) => {
        input.onStage?.('compile', 'started');
        compile.resolve(input.signal);
        return finishCompile.promise;
      },
      recordFailure: (_stateRoot, failure) => {
        recording.resolve(failure);
        return finishRecord.promise;
      },
      onError: (error) => {
        if (error instanceof Error) errors.push(error.message);
      },
    });
    const endedEarly = pending.then((result) => {
      throw new Error(`Update returned early at ${result.stage}: ${result.detail}`);
    });
    const signal = await Promise.race([compile.promise, endedEarly]);
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(deadlineMs + abortGraceMs);
    expect(signal?.aborted).toBe(true);

    const failure = await Promise.race([recording.promise, endedEarly]);
    expect(failure.stage).toBe('compile');
    jest.advanceTimersByTime(tailStepMs);
    expect(await pending).toMatchObject({
      status: 'failed',
      stage: 'compile',
      detail: 'node-update-operation-timeout',
    });
    expect(errors).toContain(
      `node-update-tail-step-timeout: failure-record did not finish within ${tailStepMs} ms`,
    );
    expect(
      await withNodeStateLock(
        { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
        async () => 'free',
      ),
    ).toBe('free');
  } finally {
    finishCompile.resolve({ ok: false, detail: 'controlled compile released' });
    finishRecord.resolve('controlled failure record released');
    jest.useRealTimers();
  }
}, 10_000);

test('a deadline reached during replication stops before compile and files a replication failure', async () => {
  const node = await configured();
  let applied = false;
  const deadlineMs = 300;
  const abortGraceMs = 50;

  jest.useFakeTimers();
  try {
    const result = await runNodeUpdate({
      request: { mode: 'apply' },
      platform: 'linux',
      targetRoot: node.targetRoot,
      homeDirectory: node.root,
      euid: 0,
      deadlineMs,
      abortGraceMs,
      onEvent: (event) => {
        if (event.stage === 'replication' && event.state === 'started') {
          queueMicrotask(() => jest.advanceTimersByTime(deadlineMs + abortGraceMs));
        }
      },
      apply: async () => {
        applied = true;
        return { ok: true, detail: 'unreachable' };
      },
    });
    expect(result).toMatchObject({
      status: 'failed',
      stage: 'replication',
      detail: 'node-update-operation-timeout',
    });
    expect(applied).toBe(false);
    expect(await failureRecords(node.stateRoot)).toEqual([
      expect.stringContaining('.replication.'),
    ]);
  } finally {
    jest.useRealTimers();
  }
}, 10_000);

import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { RunWorkloadExitSchema } from '../src/run/workload/contract.ts';
import { runNodeWorkloadGuard } from '../src/run/workload/guard-cli.ts';
import {
  guardExitCode,
  settleRunWorkloadOutcome,
} from '../src/run/workload/guard-outcome.ts';

const tempRoot = temporaryRoots();

test('a rejected monitor preserves the payload exit and native cause in the terminal outcome', async () => {
  const monitorFailure = new Error('run-scratch-measurement-unavailable', {
    cause: Object.assign(new Error('filesystem refused'), { code: 'EIO' }),
  });
  let finished = false;
  const outcome = await settleRunWorkloadOutcome(
    async () => ({ exitCode: 7, signal: null }),
    Promise.reject(monitorFailure),
    () => {
      finished = true;
    },
  );
  expect(finished).toBe(true);
  expect(RunWorkloadExitSchema.parse(outcome)).toMatchObject({
    exitCode: 7,
    signal: null,
    reason: 'run-scratch-measurement-unavailable',
    failures: [{ source: 'monitor', message: 'run-scratch-measurement-unavailable' }],
  });
  expect(outcome.failures?.[0]?.detail).toContain('filesystem refused [EIO]');
});

test('primary payload failure survives a subsequent monitor failure instead of being replaced by finally', async () => {
  const outcome = await settleRunWorkloadOutcome(
    async () => {
      throw new Error('primary payload failed');
    },
    Promise.reject(new Error('monitor cleanup failed')),
    () => {},
  );
  expect(outcome.reason).toBe('primary payload failed');
  expect(outcome.failures?.map((item) => [item.source, item.message])).toEqual([
    ['payload', 'primary payload failed'],
    ['monitor', 'monitor cleanup failed'],
  ]);
});

test('a monitor settled after payload completion is joined before success can be returned', async () => {
  let settle!: (error: Error) => void;
  const monitor = new Promise<void>((_resolve, reject) => {
    settle = reject;
  });
  const outcome = await settleRunWorkloadOutcome(
    async () => ({ exitCode: 0, signal: null }),
    monitor,
    () => settle(new Error('late monitor failure')),
  );
  expect(outcome.exitCode).toBe(0);
  expect(outcome.reason).toBe('late monitor failure');
  expect(outcome.failures?.[0]?.source).toBe('monitor');
  expect(
    await settleRunWorkloadOutcome(
      async () => ({ exitCode: 0, signal: null }),
      Promise.resolve(),
      () => {},
    ),
  ).toEqual({ exitCode: 0, signal: null, reason: null });
});

test('guard startup measurement failure writes its terminal receipt before returning failure', async () => {
  const root = await tempRoot('guard-outcome-');
  const manifest = path.join(root, 'launch.json');
  const missing = path.join(root, 'missing');
  await Bun.write(
    manifest,
    JSON.stringify({
      stateRoot: root,
      admissionId: 'c01bfe0f-47fc-49ed-93bc-b41e94ef534c',
      unit: 'devkit-workload-c01bfe0f-47fc-49ed-93bc-b41e94ef534c.scope',
      scratchRoot: missing,
      scratchMb: 1,
      payload: {
        executable: '/bin/true',
        args: [],
        cwd: root,
        env: {},
        envPolicy: 'declared-only',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        maxStdinBytes: 1024,
        killGraceMs: 100,
        cleanupTimeoutMs: 1000,
      },
    }),
  );
  expect(await runNodeWorkloadGuard([manifest])).toBe(1);
  const outcome = RunWorkloadExitSchema.parse(
    JSON.parse(await readFile(`${manifest}.exit`, 'utf8')),
  );
  expect(outcome.reason).toBe(`run-scratch-measurement-unavailable: ${missing}`);
  expect(outcome.failures?.[0]?.source).toBe('monitor');
  expect(outcome.failures?.[0]?.detail).toContain('ENOENT');
});

test('the exit code of a guard is the payload code unless a reason was recorded', () => {
  expect(guardExitCode({ exitCode: 7, signal: null, reason: null })).toBe(7);
  expect(guardExitCode({ exitCode: 0, signal: null, reason: null })).toBe(0);
  /* A signal death has no code and is never read as success. */
  expect(guardExitCode({ exitCode: null, signal: 'SIGKILL', reason: null })).toBe(1);
  /* A recorded reason makes even a clean payload code a failure. */
  expect(guardExitCode({ exitCode: 0, signal: null, reason: 'monitor failed' })).toBe(1);
  expect(guardExitCode({ exitCode: null, signal: null, reason: 'monitor failed' })).toBe(
    1,
  );
  expect(guardExitCode({ exitCode: 9, signal: null, reason: 'monitor failed' })).toBe(9);
});

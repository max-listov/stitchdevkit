import { describe, expect, test } from 'bun:test';
import { CommandBoundError } from '../../src/command-error.ts';
import { WorkflowWatchError, watchWorkflowRun } from '../src/transports/workflow-run.ts';

const runJson = (id: number, status: string, conclusion: string | null): string =>
  JSON.stringify({ id, status, conclusion });

describe('GitHub Actions watcher validation and retry bounds', () => {
  test('enforces transient backoff scaling, poll-timeout exhaustion/deadline, sleptTotal fallback, and sleep/budget errors', async () => {
    /* Consecutive HTTP 503 retries scale backoff linearly (backoffMs * n) and exhaust attempts cleanly. */
    let calls = 0;
    const backoffSlept: number[] = [];
    let transientErr: unknown;
    try {
      await watchWorkflowRun({
        runId: 777,
        cwd: '/tmp',
        attempts: 3,
        backoffMs: 2_000,
        timeoutMs: 10_000,
        now: () => 0,
        sleep: async (ms) => {
          backoffSlept.push(ms);
        },
        execute: async () => {
          calls += 1;
          return { exitCode: 1, stdout: '', stderr: 'HTTP 503 unavailable' };
        },
      });
    } catch (error) {
      transientErr = error;
    }
    expect(transientErr).toBeInstanceOf(WorkflowWatchError);
    expect(transientErr instanceof Error ? transientErr.message : '').toContain(
      'existing run 777',
    );
    expect(transientErr instanceof Error ? transientErr.message : '').not.toContain(
      'in undefined',
    );
    expect(calls).toBe(3);
    expect(backoffSlept).toEqual([2_000, 4_000]);

    /* Backoff sleep clamps to remaining budget when backoffMs * n exceeds remaining time. */
    const clampedBackoff: number[] = [];
    await expect(
      watchWorkflowRun({
        runId: 776,
        cwd: '/tmp',
        attempts: 4,
        backoffMs: 2_000,
        timeoutMs: 5_000,
        now: () => 0,
        sleep: async (ms) => {
          clampedBackoff.push(ms);
        },
        execute: async () => ({
          exitCode: 1,
          stdout: '',
          stderr: 'HTTP 503 unavailable',
        }),
      }),
    ).rejects.toThrow('timed out for run 776 after 5000 ms');
    expect(clampedBackoff).toEqual([2_000, 3_000]);

    /* Transient HTTP 503 when remaining budget is already exhausted after execute -> times out immediately with 0 sleeps. */
    let httpClock = 0;
    const httpSlept: number[] = [];
    await expect(
      watchWorkflowRun({
        runId: 780,
        cwd: '/tmp',
        attempts: 3,
        timeoutMs: 5_000,
        now: () => httpClock,
        sleep: async (ms) => {
          httpSlept.push(ms);
          httpClock += ms;
        },
        execute: async () => {
          httpClock += 5_000;
          return { exitCode: 1, stdout: '', stderr: 'HTTP 503 unavailable' };
        },
      }),
    ).rejects.toThrow('timed out for run 780 after 5000 ms');
    expect(httpSlept).toEqual([]);

    /* Consecutive CommandBoundError('timeout') exhausts attempts and preserves cause; when budget expires mid-poll, throws watch timeout. */
    let timeoutExhaustCalls = 0;
    let exhaustErr: unknown;
    try {
      await watchWorkflowRun({
        runId: 781,
        cwd: '/tmp',
        attempts: 2,
        backoffMs: 500,
        timeoutMs: 10_000,
        now: () => 0,
        sleep: async () => {},
        execute: async () => {
          timeoutExhaustCalls += 1;
          throw new CommandBoundError('timeout');
        },
      });
    } catch (error) {
      exhaustErr = error;
    }
    expect(exhaustErr).toBeInstanceOf(WorkflowWatchError);
    expect(exhaustErr instanceof Error ? exhaustErr.message : '').toContain(
      'existing run 781',
    );
    expect(exhaustErr instanceof Error ? exhaustErr.cause : null).toBeInstanceOf(
      CommandBoundError,
    );
    expect(timeoutExhaustCalls).toBe(2);

    let pollTimeoutClock = 0;
    await expect(
      watchWorkflowRun({
        runId: 782,
        cwd: '/tmp',
        attempts: 4,
        timeoutMs: 5_000,
        now: () => pollTimeoutClock,
        sleep: async () => {},
        execute: async () => {
          pollTimeoutClock += 5_000;
          throw new CommandBoundError('timeout');
        },
      }),
    ).rejects.toThrow('timed out for run 782 after 5000 ms');

    /* Non-advancing clock + no-op sleep still expires via sleptTotal (prevents infinite spin). */
    const frozenSlept: number[] = [];
    await expect(
      watchWorkflowRun({
        runId: 783,
        cwd: '/tmp',
        timeoutMs: 25_000,
        pollMs: 10_000,
        now: () => 1_000,
        sleep: async (ms) => {
          frozenSlept.push(ms);
        },
        execute: async () => ({
          exitCode: 0,
          stdout: runJson(783, 'in_progress', null),
          stderr: '',
        }),
      }),
    ).rejects.toThrow('timed out for run 783 after 25000 ms');
    expect(frozenSlept).toEqual([10_000, 10_000, 5_000]);

    /* Sleep failure wraps into WorkflowWatchError with runId and cause. */
    let sleepErr: unknown;
    try {
      await watchWorkflowRun({
        runId: 784,
        cwd: '/tmp',
        sleep: async () => {
          throw new Error('aborted sleep');
        },
        execute: async () => ({
          exitCode: 0,
          stdout: runJson(784, 'in_progress', null),
          stderr: '',
        }),
      });
    } catch (error) {
      sleepErr = error;
    }
    expect(sleepErr).toBeInstanceOf(WorkflowWatchError);
    expect(sleepErr instanceof WorkflowWatchError ? sleepErr.runId : null).toBe(784);
    expect(sleepErr instanceof Error ? sleepErr.message : '').toContain('aborted sleep');

    /* Non-timeout CommandBoundError ('output-budget') fails closed immediately without retry. */
    let budgetCalls = 0;
    await expect(
      watchWorkflowRun({
        runId: 778,
        cwd: '/tmp',
        attempts: 3,
        backoffMs: 0,
        sleep: async () => {},
        execute: async () => {
          budgetCalls += 1;
          throw new CommandBoundError('output-budget');
        },
      }),
    ).rejects.toThrow('host-command-output-budget-exceeded');
    expect(budgetCalls).toBe(1);
  });
  test('refuses invalid payloads and every input validation guard with WorkflowWatchError', async () => {
    const badCases: Array<{ runId: number; run: () => Promise<void> }> = [
      {
        runId: 779,
        run: () =>
          watchWorkflowRun({
            runId: 779,
            cwd: '/tmp',
            execute: async () => ({ exitCode: 0, stdout: '{bad', stderr: '' }),
          }),
      },
      {
        runId: 779,
        run: () =>
          watchWorkflowRun({
            runId: 779,
            cwd: '/tmp',
            execute: async () => ({
              exitCode: 0,
              stdout: runJson(999, 'completed', 'success'),
              stderr: '',
            }),
          }),
      },
      {
        runId: 779,
        run: () =>
          watchWorkflowRun({
            runId: 779,
            cwd: '/tmp',
            execute: async () => ({
              exitCode: 0,
              stdout: runJson(779, '', null),
              stderr: '',
            }),
          }),
      },
      {
        runId: 779,
        run: () =>
          watchWorkflowRun({ runId: 779, cwd: '/tmp', repository: 'owner/../evil' }),
      },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', repository: 'owner/..' }),
      },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', repository: './repo' }),
      },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', repository: 'owner/' }),
      },
      {
        runId: 779,
        run: () =>
          watchWorkflowRun({ runId: 779, cwd: '/tmp', repository: 'owner/repo?x=1' }),
      },
      { runId: 0, run: () => watchWorkflowRun({ runId: 0, cwd: '/tmp' }) },
      { runId: -1, run: () => watchWorkflowRun({ runId: -1, cwd: '/tmp' }) },
      { runId: 1.5, run: () => watchWorkflowRun({ runId: 1.5, cwd: '/tmp' }) },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', timeoutMs: 0 }),
      },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', timeoutMs: 0.5 }),
      },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', pollMs: -1 }),
      },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', attempts: 0 }),
      },
      {
        runId: 779,
        run: () => watchWorkflowRun({ runId: 779, cwd: '/tmp', backoffMs: -1 }),
      },
    ];
    for (const item of badCases) {
      let caught: unknown;
      try {
        await item.run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WorkflowWatchError);
      expect(caught instanceof WorkflowWatchError ? caught.runId : null).toBe(item.runId);
      expect(caught instanceof Error ? caught.message : '').not.toContain('in undefined');
    }
  });
});

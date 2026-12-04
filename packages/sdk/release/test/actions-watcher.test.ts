import { describe, expect, test } from 'bun:test';
import { CommandBoundError } from '../../src/command-error.ts';
import { STAGE_OUTPUT_MAX_BYTES, STAGE_QUERY_TIMEOUT_MS } from '../src/engine/command.ts';
import {
  WORKFLOW_WATCH_TIMEOUT_MS,
  WorkflowWatchError,
  watchWorkflowRun,
} from '../src/transports/workflow-run.ts';

const runJson = (
  id: number,
  status: string,
  conclusion: string | null,
  extra: Record<string, unknown> = {},
): string => JSON.stringify({ id, status, conclusion, ...extra });

describe('GitHub Actions watcher', () => {
  test('retries transient HTTP and per-poll timeout errors without redispatching and resets counter after a valid poll', async () => {
    const calls: string[][] = [];
    const outcomes: Array<
      { exitCode: number; stdout: string; stderr: string } | { throwError: Error }
    > = [
      { exitCode: 1, stdout: '', stderr: 'HTTP 500 from api.github.com' },
      { exitCode: 0, stdout: runJson(123, 'in_progress', null), stderr: '' },
      { throwError: new CommandBoundError('timeout') },
      { exitCode: 1, stdout: '', stderr: 'HTTP 503 unavailable' },
      { exitCode: 0, stdout: runJson(123, 'completed', 'success'), stderr: '' },
    ];
    await watchWorkflowRun({
      runId: 123,
      cwd: '/tmp',
      attempts: 3,
      backoffMs: 0,
      pollMs: 0,
      sleep: async () => {},
      execute: async (input) => {
        calls.push(input.args);
        const outcome = outcomes.shift();
        if (!outcome) throw new Error('missing outcome');
        if ('throwError' in outcome) throw outcome.throwError;
        return outcome;
      },
    });
    expect(calls).toEqual(
      Array.from({ length: 5 }, () => ['api', 'repos/{owner}/{repo}/actions/runs/123']),
    );
  });

  test('bounds each poll by STAGE_QUERY_TIMEOUT_MS and enforces the total watch deadline without overshooting', async () => {
    const limits: (number | undefined)[] = [];
    const watch = (timeoutMs?: number) =>
      watchWorkflowRun({
        runId: 5,
        cwd: '/tmp',
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        execute: async (input) => {
          limits.push(input.timeoutMs);
          return { exitCode: 0, stdout: runJson(5, 'completed', 'success'), stderr: '' };
        },
      });
    await watch();
    await watch(1_000);
    expect(limits).toEqual([STAGE_QUERY_TIMEOUT_MS, 1_000]);
    expect(WORKFLOW_WATCH_TIMEOUT_MS).toBeGreaterThan(45 * 60_000);
    expect(WORKFLOW_WATCH_TIMEOUT_MS).toBeGreaterThan(STAGE_QUERY_TIMEOUT_MS);

    /* Explicit timeoutMs expires cleanly with clamped final sleep and integer per-poll timeouts. */
    let clock = 1_000_000;
    const slept: number[] = [];
    const pollTimeouts: (number | undefined)[] = [];
    await expect(
      watchWorkflowRun({
        runId: 55,
        cwd: '/tmp',
        repository: 'example-org/example-lib',
        timeoutMs: 25_000,
        pollMs: 10_000,
        now: () => clock,
        sleep: async (ms) => {
          slept.push(ms);
          clock += ms;
        },
        execute: async (input) => {
          pollTimeouts.push(input.timeoutMs);
          return { exitCode: 0, stdout: runJson(55, 'in_progress', null), stderr: '' };
        },
      }),
    ).rejects.toThrow('timed out for run 55 in example-org/example-lib after 25000 ms');
    expect(slept).toEqual([10_000, 10_000, 5_000]);
    expect(pollTimeouts).toEqual([25_000, 15_000, 5_000]);
  });

  test('survives hundreds of in-progress polls exceeding 1 MiB aggregate payload without output-budget failure', async () => {
    /* Models a 26-job multi-package CI run lasting >17 minutes: 400 polls x 4 KiB > 1.6 MiB aggregate. */
    const largeMetadata = 'j'.repeat(4_096);
    let clock = 0;
    let polls = 0;
    let totalBytesObserved = 0;
    await watchWorkflowRun({
      runId: 900001,
      cwd: '/tmp',
      repository: 'example-org/example-lib',
      timeoutMs: WORKFLOW_WATCH_TIMEOUT_MS,
      pollMs: 10_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      execute: async (input) => {
        polls += 1;
        expect(input.args).toEqual([
          'api',
          'repos/example-org/example-lib/actions/runs/900001',
        ]);
        expect(input.timeoutMs).toBeLessThanOrEqual(STAGE_QUERY_TIMEOUT_MS);
        expect(input.output).toEqual({
          capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES },
          exit: 'judge',
        });
        const stdout =
          polls < 400
            ? runJson(900001, 'in_progress', null, { padding: largeMetadata })
            : runJson(900001, 'completed', 'success', { padding: largeMetadata });
        totalBytesObserved += Buffer.byteLength(stdout);
        return { exitCode: 0, stdout, stderr: '' };
      },
    });
    expect(polls).toBe(400);
    expect(totalBytesObserved).toBeGreaterThan(STAGE_OUTPUT_MAX_BYTES);
    expect(clock).toBe(399 * 10_000);
  });

  test('does not retry terminal workflow failure, non-success conclusions, or non-transient CLI failures', async () => {
    let calls = 0;
    let cliError: unknown;
    try {
      await watchWorkflowRun({
        runId: 123,
        cwd: '/tmp',
        execute: async () => {
          calls += 1;
          return { exitCode: 1, stdout: 'workflow failed', stderr: '' };
        },
      });
    } catch (error) {
      cliError = error;
    }
    expect(cliError).toBeInstanceOf(WorkflowWatchError);
    expect(cliError instanceof Error ? cliError.message : '').toContain('run 123 failed');
    expect(cliError instanceof Error ? cliError.message : '').not.toContain(
      'in undefined',
    );
    expect(calls).toBe(1);

    for (const conclusion of ['failure', 'cancelled', 'timed_out', null]) {
      let verdictCalls = 0;
      let caught: unknown;
      try {
        await watchWorkflowRun({
          runId: 124,
          cwd: '/tmp',
          repository: 'example-org/example-lib',
          execute: async () => {
            verdictCalls += 1;
            return {
              exitCode: 0,
              stdout: runJson(124, 'completed', conclusion),
              stderr: '',
            };
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WorkflowWatchError);
      expect(caught instanceof WorkflowWatchError ? caught.runId : null).toBe(124);
      expect(caught instanceof Error ? caught.message : '').toContain('run 124 failed');
      expect(verdictCalls).toBe(1);
    }
  });

  test('enforces transient backoff scaling, poll-timeout exhaustion/deadline, sleptTotal fallback, sleep errors, and full input validation', async () => {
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

    /* Invalid payloads and every input validation guard throw WorkflowWatchError without executing gh. */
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

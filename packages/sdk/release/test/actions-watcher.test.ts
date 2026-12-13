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
        /* A stopped clock: the bound under test is the limit, not the milliseconds a run takes. */
        now: () => 1_000_000,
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

  test('retries early post-dispatch HTTP 404 before first seen run, resets counter, and fails closed on persistent or post-seen 404', async () => {
    /* Early eventual-consistency 404s before first 200 OK retry with linear backoff and reset counter once seen. */
    const earlySlept: number[] = [];
    const earlyOutcomes = [
      { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' },
      { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' },
      { exitCode: 0, stdout: runJson(47416681279, 'in_progress', null), stderr: '' },
      { exitCode: 1, stdout: '', stderr: 'HTTP 503 unavailable' },
      { exitCode: 0, stdout: runJson(47416681279, 'completed', 'success'), stderr: '' },
    ];
    await watchWorkflowRun({
      runId: 47416681279,
      cwd: '/tmp',
      repository: 'example-org/example-lib',
      attempts: 3,
      backoffMs: 1_000,
      pollMs: 250,
      now: () => 0,
      sleep: async (ms) => {
        earlySlept.push(ms);
      },
      execute: async () => {
        const next = earlyOutcomes.shift();
        if (!next) throw new Error('missing early outcome');
        return next;
      },
    });
    expect(earlyOutcomes).toHaveLength(0);
    expect(earlySlept).toEqual([1_000, 2_000, 250, 1_000]);

    /* Persistent 404 exhausts attempts with truthful not-found error and preserves stderr; attempts: 1 does 0 sleeps. */
    let persistentCalls = 0;
    const persistentSlept: number[] = [];
    let persistentErr: unknown;
    try {
      await watchWorkflowRun({
        runId: 888,
        cwd: '/tmp',
        repository: 'example-org/example-lib',
        attempts: 3,
        backoffMs: 500,
        now: () => 0,
        sleep: async (ms) => {
          persistentSlept.push(ms);
        },
        execute: async () => {
          persistentCalls += 1;
          return { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
        },
      });
    } catch (error) {
      persistentErr = error;
    }
    expect(persistentErr).toBeInstanceOf(WorkflowWatchError);
    expect(persistentErr instanceof WorkflowWatchError ? persistentErr.runId : null).toBe(
      888,
    );
    const persistentMsg = persistentErr instanceof Error ? persistentErr.message : '';
    expect(persistentMsg).toContain('run 888 not found in example-org/example-lib');
    expect(persistentMsg).toContain('after 3 attempt(s)');
    expect(persistentMsg).toContain('HTTP 404');
    expect(persistentMsg).not.toContain('existing run');
    expect(persistentCalls).toBe(3);
    expect(persistentSlept).toEqual([500, 1_000]);

    const singleSlept: number[] = [];
    await expect(
      watchWorkflowRun({
        runId: 889,
        cwd: '/tmp',
        attempts: 1,
        backoffMs: 500,
        now: () => 0,
        sleep: async (ms) => {
          singleSlept.push(ms);
        },
        execute: async () => ({
          exitCode: 1,
          stdout: '',
          stderr: 'gh: Not Found (HTTP 404)',
        }),
      }),
    ).rejects.toThrow('run 889 not found after 1 attempt(s)');
    expect(singleSlept).toEqual([]);

    /* Budget exhaustion during early 404 retries clamps sleep and times out cleanly. */
    const clamped404Slept: number[] = [];
    await expect(
      watchWorkflowRun({
        runId: 890,
        cwd: '/tmp',
        attempts: 4,
        backoffMs: 2_000,
        timeoutMs: 3_000,
        now: () => 0,
        sleep: async (ms) => {
          clamped404Slept.push(ms);
        },
        execute: async () => ({
          exitCode: 1,
          stdout: '',
          stderr: 'gh: Not Found (HTTP 404)',
        }),
      }),
    ).rejects.toThrow('timed out for run 890 after 3000 ms');
    expect(clamped404Slept).toEqual([2_000, 1_000]);

    /* Negative control: HTTP 404 after the run was already observed fails closed immediately with 0 retries. */
    let postSeenCalls = 0;
    const postSeenSlept: number[] = [];
    let postSeenErr: unknown;
    try {
      await watchWorkflowRun({
        runId: 891,
        cwd: '/tmp',
        repository: 'example-org/example-lib',
        attempts: 4,
        backoffMs: 1_000,
        pollMs: 100,
        now: () => 0,
        sleep: async (ms) => {
          postSeenSlept.push(ms);
        },
        execute: async () => {
          postSeenCalls += 1;
          if (postSeenCalls === 1)
            return { exitCode: 0, stdout: runJson(891, 'in_progress', null), stderr: '' };
          return { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
        },
      });
    } catch (error) {
      postSeenErr = error;
    }
    expect(postSeenErr).toBeInstanceOf(WorkflowWatchError);
    expect(postSeenErr instanceof WorkflowWatchError ? postSeenErr.runId : null).toBe(
      891,
    );
    expect(postSeenErr instanceof Error ? postSeenErr.message : '').toContain(
      'run 891 failed in example-org/example-lib',
    );
    expect(postSeenCalls).toBe(2);
    expect(postSeenSlept).toEqual([100]);

    /* Mixed pre-seen 404 and 503 share consecutiveTransientFailures bounded by attempts. */
    const mixTo503 = [
      { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' },
      { exitCode: 1, stdout: '', stderr: 'HTTP 503 unavailable' },
    ];
    await expect(
      watchWorkflowRun({
        runId: 892,
        cwd: '/tmp',
        attempts: 2,
        backoffMs: 0,
        sleep: async () => {},
        execute: async () => {
          const next = mixTo503.shift();
          if (!next) throw new Error('unexpected extra retry');
          return next;
        },
      }),
    ).rejects.toThrow('existing run 892');
    expect(mixTo503).toHaveLength(0);

    const mixTo404 = [
      { exitCode: 1, stdout: '', stderr: 'HTTP 503 unavailable' },
      { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' },
    ];
    await expect(
      watchWorkflowRun({
        runId: 893,
        cwd: '/tmp',
        attempts: 2,
        backoffMs: 0,
        sleep: async () => {},
        execute: async () => {
          const next = mixTo404.shift();
          if (!next) throw new Error('unexpected extra retry');
          return next;
        },
      }),
    ).rejects.toThrow('run 893 not found after 2 attempt(s)');
    expect(mixTo404).toHaveLength(0);

    /* Negative control: non-404 4xx (HTTP 403) before seenRun fails closed immediately with 0 retries. */
    let forbiddenCalls = 0;
    const forbiddenSlept: number[] = [];
    let forbiddenErr: unknown;
    try {
      await watchWorkflowRun({
        runId: 894,
        cwd: '/tmp',
        repository: 'example-org/example-lib',
        attempts: 4,
        backoffMs: 1_000,
        now: () => 0,
        sleep: async (ms) => {
          forbiddenSlept.push(ms);
        },
        execute: async () => {
          forbiddenCalls += 1;
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'gh: Resource not accessible by integration (HTTP 403)',
          };
        },
      });
    } catch (error) {
      forbiddenErr = error;
    }
    expect(forbiddenErr).toBeInstanceOf(WorkflowWatchError);
    expect(forbiddenErr instanceof WorkflowWatchError ? forbiddenErr.runId : null).toBe(
      894,
    );
    const forbiddenMsg = forbiddenErr instanceof Error ? forbiddenErr.message : '';
    expect(forbiddenMsg).toContain('run 894 failed in example-org/example-lib');
    expect(forbiddenMsg).not.toContain('not found');
    expect(forbiddenCalls).toBe(1);
    expect(forbiddenSlept).toEqual([]);
  });

  test('retries status-less gh transport failures with backoff, respects budget, exhausts attempts, and fails closed on non-transport status-less errors', async () => {
    /* Recovers after 3 consecutive dial/TLS/reset transport errors, resets counter on valid poll, then recovers again after EOF/DNS errors. */
    const slept: number[] = [];
    const outcomes = [
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164600": dial tcp 140.82.121.6:443: i/o timeout',
      },
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164600": net/http: TLS handshake timeout',
      },
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164600": read tcp 10.0.0.1:42000->140.82.121.6:443: read: connection reset by peer',
      },
      { exitCode: 0, stdout: runJson(47935164600, 'in_progress', null), stderr: '' },
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164600": EOF',
      },
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164600": dial tcp: lookup api.github.com: temporary failure in name resolution',
      },
      { exitCode: 0, stdout: runJson(47935164600, 'completed', 'success'), stderr: '' },
    ];
    await watchWorkflowRun({
      runId: 47935164600,
      cwd: '/tmp',
      repository: 'example-org/example-lib',
      attempts: 4,
      backoffMs: 1_000,
      pollMs: 250,
      now: () => 0,
      sleep: async (ms) => {
        slept.push(ms);
      },
      execute: async () => {
        const next = outcomes.shift();
        if (!next) throw new Error('missing transport outcome');
        return next;
      },
    });
    expect(outcomes).toHaveLength(0);
    expect(slept).toEqual([1_000, 2_000, 3_000, 250, 1_000, 2_000]);

    /* Exhausting attempts on repeated dial tcp i/o timeout throws WorkflowWatchError with diagnostic detail. */
    let exhaustedCalls = 0;
    const exhaustedSlept: number[] = [];
    let exhaustedErr: unknown;
    try {
      await watchWorkflowRun({
        runId: 47935164601,
        cwd: '/tmp',
        repository: 'example-org/example-lib',
        attempts: 3,
        backoffMs: 500,
        now: () => 0,
        sleep: async (ms) => {
          exhaustedSlept.push(ms);
        },
        execute: async () => {
          exhaustedCalls += 1;
          return {
            exitCode: 1,
            stdout: '',
            stderr:
              'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164601": dial tcp 140.82.121.5:443: i/o timeout',
          };
        },
      });
    } catch (error) {
      exhaustedErr = error;
    }
    expect(exhaustedErr).toBeInstanceOf(WorkflowWatchError);
    expect(exhaustedErr instanceof WorkflowWatchError ? exhaustedErr.runId : null).toBe(
      47935164601,
    );
    const exhaustedMsg = exhaustedErr instanceof Error ? exhaustedErr.message : '';
    expect(exhaustedMsg).toContain('exhausted for existing run 47935164601');
    expect(exhaustedMsg).toContain('dial tcp 140.82.121.5:443: i/o timeout');
    expect(exhaustedCalls).toBe(3);
    expect(exhaustedSlept).toEqual([500, 1_000]);

    /* Remaining watch budget clamps transport backoff sleeps and times out cleanly. */
    const budgetSlept: number[] = [];
    await expect(
      watchWorkflowRun({
        runId: 47935164602,
        cwd: '/tmp',
        attempts: 5,
        backoffMs: 2_000,
        timeoutMs: 3_000,
        now: () => 0,
        sleep: async (ms) => {
          budgetSlept.push(ms);
        },
        execute: async () => ({
          exitCode: 1,
          stdout: '',
          stderr:
            'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164602": dial tcp 140.82.121.6:443: i/o timeout',
        }),
      }),
    ).rejects.toThrow('timed out for run 47935164602 after 3000 ms');
    expect(budgetSlept).toEqual([2_000, 1_000]);

    /* Negative control: permanent status-less failures fail closed immediately with 0 retries. */
    for (const stderr of [
      'To get started with GitHub CLI, please run:  gh auth login',
      'unknown flag: --invalid',
      'invalid argument "foo" for "--field"',
      'Get "https://api.github.com/": tls: failed to verify certificate: x509: certificate has expired',
      'gh: command not found',
    ]) {
      let calls = 0;
      const permSlept: number[] = [];
      let caught: unknown;
      try {
        await watchWorkflowRun({
          runId: 47935164603,
          cwd: '/tmp',
          repository: 'example-org/example-lib',
          attempts: 4,
          backoffMs: 1_000,
          now: () => 0,
          sleep: async (ms) => {
            permSlept.push(ms);
          },
          execute: async () => {
            calls += 1;
            return { exitCode: 1, stdout: '', stderr };
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, stderr).toBeInstanceOf(WorkflowWatchError);
      expect(caught instanceof Error ? caught.message : '', stderr).toContain(
        'run 47935164603 failed',
      );
      expect(calls, stderr).toBe(1);
      expect(permSlept, stderr).toEqual([]);
    }
  });
});

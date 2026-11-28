import { describe, expect, test } from 'bun:test';
import { watchWorkflowRun } from '../src/transports/actions.ts';

describe('GitHub Actions watcher', () => {
  test('retries watch without redispatching and recovers the same run', async () => {
    const calls: string[][] = [];
    const outcomes = [
      { exitCode: 1, stdout: '', stderr: 'HTTP 500 from api.github.com' },
      { exitCode: 0, stdout: 'completed', stderr: '' },
    ];
    await watchWorkflowRun({
      runId: 123,
      cwd: '/tmp',
      backoffMs: 0,
      sleep: async () => {},
      execute: async (input) => {
        calls.push(input.args);
        const outcome = outcomes.shift();
        if (!outcome) throw new Error('missing outcome');
        return outcome;
      },
    });
    expect(calls).toEqual([
      ['run', 'watch', '123', '--exit-status'],
      ['run', 'watch', '123', '--exit-status'],
    ]);
  });

  test('does not retry terminal workflow failure', async () => {
    let calls = 0;
    await expect(
      watchWorkflowRun({
        runId: 123,
        cwd: '/tmp',
        execute: async () => {
          calls += 1;
          return { exitCode: 1, stdout: 'workflow failed', stderr: '' };
        },
      }),
    ).rejects.toThrow('run 123 failed');
    expect(calls).toBe(1);
  });

  test('exhausts only observation retries for the original run id', async () => {
    let calls = 0;
    await expect(
      watchWorkflowRun({
        runId: 777,
        cwd: '/tmp',
        attempts: 3,
        backoffMs: 0,
        sleep: async () => {},
        execute: async () => {
          calls += 1;
          return { exitCode: 1, stdout: '', stderr: 'HTTP 503 unavailable' };
        },
      }),
    ).rejects.toThrow('existing run 777');
    expect(calls).toBe(3);
  });
});

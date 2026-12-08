import { describe, expect, test } from 'bun:test';
import {
  findWorkflowRun,
  readWorkflowRun,
  watchWorkflowRun,
} from '../src/transports/workflow-run.ts';

describe('a workflow run is watched where it runs', () => {
  /** The argv `gh` is asked with, for a watch that names `repository` or none. */
  async function watchedWith(repository?: string): Promise<string[]> {
    const asked: string[][] = [];
    await watchWorkflowRun({
      runId: 77,
      cwd: '/checkout',
      ...(repository === undefined ? {} : { repository }),
      execute: async (input) => {
        asked.push([input.command, ...input.args]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: 77, status: 'completed', conclusion: 'success' }),
          stderr: '',
        };
      },
    });
    expect(asked).toHaveLength(1);
    return asked[0] ?? [];
  }

  test('a named repository is watched there, whatever the checkout points at', async () => {
    expect(await watchedWith('example-org/example-lib')).toEqual([
      'gh',
      'api',
      'repos/example-org/example-lib/actions/runs/77',
    ]);
  });

  test('without one, gh watches the repository of the checkout', async () => {
    expect(await watchedWith()).toEqual([
      'gh',
      'api',
      'repos/{owner}/{repo}/actions/runs/77',
    ]);
  });

  test('an execution error during watch carries the run id and repository', async () => {
    await expect(
      watchWorkflowRun({
        runId: 88,
        cwd: '/checkout',
        repository: 'example-org/example-lib',
        execute: async () => {
          throw new Error('command-timeout-exceeded');
        },
      }),
    ).rejects.toThrow('run 88 in example-org/example-lib: command-timeout-exceeded');
  });
});

describe('readWorkflowRun reads one run by exact id', () => {
  test('returns the validated status and conclusion for the requested run id', async () => {
    const asked: string[][] = [];
    const run = await readWorkflowRun({
      repository: 'example-org/example-lib',
      runId: 71,
      cwd: '/checkout',
      execute: async (input) => {
        asked.push([input.command, ...input.args]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: 71, status: 'completed', conclusion: 'success' }),
          stderr: '',
        };
      },
    });
    expect(asked).toEqual([
      ['gh', 'api', 'repos/example-org/example-lib/actions/runs/71'],
    ]);
    expect(run).toEqual({ id: 71, status: 'completed', conclusion: 'success' });
  });

  test('refuses non-zero exit, invalid payload, or a mismatched run id', async () => {
    await expect(
      readWorkflowRun({
        repository: 'example-org/example-lib',
        runId: 71,
        cwd: '/checkout',
        backoffMs: 0,
        execute: async () => ({ exitCode: 1, stdout: '', stderr: 'HTTP 502' }),
      }),
    ).rejects.toThrow('exited 1');
    await expect(
      readWorkflowRun({
        repository: 'example-org/example-lib',
        runId: 71,
        cwd: '/checkout',
        execute: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ id: 72, status: 'completed', conclusion: 'success' }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow('mismatched run 72');
    await expect(
      readWorkflowRun({
        repository: 'example-org/example-lib',
        runId: 71,
        cwd: '/checkout',
        execute: async () => ({ exitCode: 0, stdout: '{bad-json', stderr: '' }),
      }),
    ).rejects.toThrow('invalid JSON');
    await expect(
      readWorkflowRun({
        repository: 'example-org/example-lib',
        runId: 71,
        cwd: '/checkout',
        execute: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ id: 71 }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow('invalid run record');
    let invoked = 0;
    for (const badRepo of ['owner/..', './repo', 'owner/', 'owner/repo?x=1']) {
      await expect(
        readWorkflowRun({
          repository: badRepo,
          runId: 71,
          cwd: '/checkout',
          execute: async () => {
            invoked += 1;
            return { exitCode: 0, stdout: '{}', stderr: '' };
          },
        }),
      ).rejects.toThrow('invalid repository');
    }
    for (const badId of [0, -5, 1.5]) {
      await expect(
        readWorkflowRun({
          repository: 'example-org/example-lib',
          runId: badId,
          cwd: '/checkout',
          execute: async () => {
            invoked += 1;
            return { exitCode: 0, stdout: '{}', stderr: '' };
          },
        }),
      ).rejects.toThrow('invalid run id');
    }
    expect(invoked).toBe(0);
  });

  test('retries transient transport errors and fails closed immediately on permanent status-less or 4xx errors', async () => {
    const slept: number[] = [];
    const outcomes = [
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/71": dial tcp 140.82.121.6:443: i/o timeout',
      },
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/71": unexpected EOF',
      },
      {
        exitCode: 0,
        stdout: JSON.stringify({ id: 71, status: 'completed', conclusion: 'success' }),
        stderr: '',
      },
    ];
    const run = await readWorkflowRun({
      repository: 'example-org/example-lib',
      runId: 71,
      cwd: '/checkout',
      attempts: 3,
      backoffMs: 250,
      sleep: async (ms) => {
        slept.push(ms);
      },
      execute: async () => {
        const next = outcomes.shift();
        if (!next) throw new Error('missing outcome');
        return next;
      },
    });
    expect(run).toEqual({ id: 71, status: 'completed', conclusion: 'success' });
    expect(slept).toEqual([250, 500]);

    let authCalls = 0;
    const authSlept: number[] = [];
    await expect(
      readWorkflowRun({
        repository: 'example-org/example-lib',
        runId: 71,
        cwd: '/checkout',
        attempts: 3,
        backoffMs: 250,
        sleep: async (ms) => {
          authSlept.push(ms);
        },
        execute: async () => {
          authCalls += 1;
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'To get started with GitHub CLI, please run:  gh auth login',
          };
        },
      }),
    ).rejects.toThrow('gh auth login');
    expect(authCalls).toBe(1);
    expect(authSlept).toEqual([]);
  });
});

describe('findWorkflowRun paginates workflow runs beyond page 1', () => {
  const TARGET_SHA = 'a'.repeat(40);
  const OTHER_SHA = 'b'.repeat(40);

  test('finds run #31 on page 1 and run #101 on page 2 while preserving event, sha and branch filters', async () => {
    /* Run #31 on page 1 (beyond the old 30-run cap) in queued state is found. */
    const runs31 = Array.from({ length: 31 }, (_, index) => ({
      id: 500 - index,
      head_sha: index === 30 ? TARGET_SHA : OTHER_SHA,
      head_branch: 'main',
      status: index === 30 ? 'queued' : 'completed',
      conclusion: index === 30 ? null : 'success',
    }));
    const found31 = await findWorkflowRun({
      repository: 'example-org/example-lib',
      workflow: 'ci.yml',
      sha: TARGET_SHA,
      cwd: '/checkout',
      execute: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ total_count: 31, workflow_runs: runs31 }),
        stderr: '',
      }),
    });
    expect(found31).toEqual({ id: 470, status: 'queued', conclusion: null });

    /* Run #101 on page 2 is found with event and branch filters preserved. */
    const asked: string[][] = [];
    const page1 = Array.from({ length: 100 }, (_, index) => ({
      id: 1000 - index,
      head_sha: index === 0 ? TARGET_SHA : OTHER_SHA,
      head_branch: index === 0 ? 'main' : 'other',
      status: 'completed',
      conclusion: 'failure',
    }));
    const page2 = [
      {
        id: 899,
        head_sha: TARGET_SHA,
        head_branch: 'v1.2.0',
        event: 'push',
        status: 'in_progress',
        conclusion: null,
      },
    ];
    const found101 = await findWorkflowRun({
      repository: 'example-org/example-lib',
      workflow: 'release.yml',
      sha: TARGET_SHA,
      event: 'push',
      branch: 'v1.2.0',
      cwd: '/checkout',
      execute: async (input) => {
        asked.push([input.command, ...input.args]);
        const url = input.args[1] ?? '';
        if (url.includes('&page=1'))
          return {
            exitCode: 0,
            stdout: JSON.stringify({ total_count: 101, workflow_runs: page1 }),
            stderr: '',
          };
        if (url.includes('&page=2'))
          return {
            exitCode: 0,
            stdout: JSON.stringify({ total_count: 101, workflow_runs: page2 }),
            stderr: '',
          };
        return { exitCode: 1, stdout: '', stderr: 'unexpected page' };
      },
    });
    expect(asked).toEqual([
      [
        'gh',
        'api',
        `repos/example-org/example-lib/actions/workflows/release.yml/runs?per_page=100&page=1&head_sha=${TARGET_SHA}&event=push&branch=v1.2.0`,
      ],
      [
        'gh',
        'api',
        `repos/example-org/example-lib/actions/workflows/release.yml/runs?per_page=100&page=2&head_sha=${TARGET_SHA}&event=push&branch=v1.2.0`,
      ],
    ]);
    expect(found101).toEqual({ id: 899, status: 'in_progress', conclusion: null });
  });

  test('falls back to page 1 without head_sha when conclusion is omitted and head_sha hides an in-progress run', async () => {
    const asked: string[] = [];
    const found = await findWorkflowRun({
      repository: 'example-org/example-lib',
      workflow: 'ci.yml',
      sha: TARGET_SHA,
      event: 'workflow_dispatch',
      cwd: '/checkout',
      execute: async (input) => {
        const endpoint = input.args[1] ?? '';
        asked.push(endpoint);
        if (endpoint.includes(`head_sha=${TARGET_SHA}`)) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }),
            stderr: '',
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            total_count: 667,
            workflow_runs: [
              {
                id: 47329502460,
                head_sha: TARGET_SHA,
                event: 'workflow_dispatch',
                status: 'in_progress',
                conclusion: null,
              },
            ],
          }),
          stderr: '',
        };
      },
    });
    expect(asked).toEqual([
      `repos/example-org/example-lib/actions/workflows/ci.yml/runs?per_page=100&page=1&head_sha=${TARGET_SHA}&event=workflow_dispatch`,
      'repos/example-org/example-lib/actions/workflows/ci.yml/runs?per_page=100&page=1&event=workflow_dispatch',
    ]);
    expect(found).toEqual({ id: 47329502460, status: 'in_progress', conclusion: null });

    /* Completed conclusion lookup does not invoke the un-filtered fallback. */
    const askedCompleted: string[] = [];
    const completed = await findWorkflowRun({
      repository: 'example-org/example-lib',
      workflow: 'ci.yml',
      sha: TARGET_SHA,
      event: 'push',
      conclusion: 'success',
      cwd: '/checkout',
      execute: async (input) => {
        askedCompleted.push(input.args[1] ?? '');
        return {
          exitCode: 0,
          stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }),
          stderr: '',
        };
      },
    });
    expect(completed).toBeNull();
    expect(askedCompleted).toEqual([
      `repos/example-org/example-lib/actions/workflows/ci.yml/runs?per_page=100&page=1&head_sha=${TARGET_SHA}&event=push`,
    ]);
  });

  test('restarts pagination from page 1 when total_count grows mid-scan (665 -> 667 and 100 -> 101) and fails closed if drift persists', async () => {
    const page1 = Array.from({ length: 100 }, (_, index) => ({
      id: 3000 - index,
      head_sha: OTHER_SHA,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
    }));

    /* Scenario 1: 665 -> 667 drift on page 2 triggers restart from page 1 and finds the newly listed run. */
    let calls665 = 0;
    const recovered665 = await findWorkflowRun({
      repository: 'example-org/example-lib',
      workflow: 'ci.yml',
      sha: TARGET_SHA,
      event: 'push',
      branch: 'v0.102.0',
      cwd: '/checkout',
      execute: async (input) => {
        calls665 += 1;
        const url = input.args[1] ?? '';
        if (calls665 === 1 && url.includes('&page=1')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ total_count: 665, workflow_runs: page1 }),
            stderr: '',
          };
        }
        if (calls665 === 2 && url.includes('&page=2')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 667,
              workflow_runs: page1.slice(0, 65).map((run, idx) => ({
                ...run,
                id: 2800 - idx,
              })),
            }),
            stderr: '',
          };
        }
        if (calls665 === 3 && url.includes('&page=1')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 667,
              workflow_runs: [
                {
                  id: 47329502460,
                  head_sha: TARGET_SHA,
                  head_branch: 'v0.102.0',
                  event: 'push',
                  status: 'in_progress',
                  conclusion: null,
                },
              ],
            }),
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected call ${calls665}: ${url}` };
      },
    });
    expect(calls665).toBe(3);
    expect(recovered665).toEqual({
      id: 47329502460,
      status: 'in_progress',
      conclusion: null,
    });

    /* Scenario 2: 100 -> 101 where page 2 repeats an already-seen id (added === 0) still restarts before stalling. */
    let calls100 = 0;
    const recovered100 = await findWorkflowRun({
      repository: 'example-org/example-lib',
      workflow: 'ci.yml',
      sha: TARGET_SHA,
      cwd: '/checkout',
      execute: async (input) => {
        calls100 += 1;
        const url = input.args[1] ?? '';
        if (calls100 === 1 && url.includes('&page=1')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ total_count: 100, workflow_runs: page1 }),
            stderr: '',
          };
        }
        if (calls100 === 2 && url.includes('&page=2')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 101,
              workflow_runs: [page1[99]],
            }),
            stderr: '',
          };
        }
        if (calls100 === 3 && url.includes('&page=1')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 101,
              workflow_runs: [
                {
                  id: 9001,
                  head_sha: TARGET_SHA,
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            }),
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected call ${calls100}: ${url}` };
      },
    });
    expect(calls100).toBe(3);
    expect(recovered100).toEqual({
      id: 9001,
      status: 'completed',
      conclusion: 'success',
    });

    /* Negative control: unbounded continuous drift refuses fail-closed after bounded retries. */
    let driftPage = 0;
    await expect(
      findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        execute: async () => {
          driftPage += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 200 + driftPage,
              workflow_runs: page1,
            }),
            stderr: '',
          };
        },
      }),
    ).rejects.toThrow('shifted total_count');
  });

  test('returns null only after a complete scan and throws on API error, truncation, or stalled pagination', async () => {
    /* Complete scan of 0 runs -> null. */
    expect(
      await findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        execute: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }),
          stderr: '',
        }),
      }),
    ).toBeNull();

    /* Complete scan of 101 non-matching runs across 2 pages -> null. */
    const page1 = Array.from({ length: 100 }, (_, index) => ({
      id: 2000 - index,
      head_sha: OTHER_SHA,
      status: 'completed',
      conclusion: 'success',
    }));
    expect(
      await findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        execute: async (input) => ({
          exitCode: 0,
          stdout: JSON.stringify(
            (input.args[1] ?? '').includes('&page=1')
              ? { total_count: 101, workflow_runs: page1 }
              : {
                  total_count: 101,
                  workflow_runs: [
                    {
                      id: 1899,
                      head_sha: OTHER_SHA,
                      status: 'completed',
                      conclusion: 'success',
                    },
                  ],
                },
          ),
          stderr: '',
        }),
      }),
    ).toBeNull();

    /* Truncated list (workflow_runs.length < 100 while seen < total_count) -> throws. */
    await expect(
      findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        execute: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            total_count: 50,
            workflow_runs: [
              { id: 1, head_sha: OTHER_SHA, status: 'completed', conclusion: 'success' },
            ],
          }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow('truncated on page 1');

    /* Empty page 2 while seen < total_count -> throws. */
    await expect(
      findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        execute: async (input) => ({
          exitCode: 0,
          stdout: JSON.stringify(
            (input.args[1] ?? '').includes('&page=1')
              ? { total_count: 150, workflow_runs: page1 }
              : { total_count: 150, workflow_runs: [] },
          ),
          stderr: '',
        }),
      }),
    ).rejects.toThrow('empty page 2');

    /* Non-advancing page 2 (same IDs repeated) -> throws. */
    await expect(
      findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        execute: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ total_count: 200, workflow_runs: page1 }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow('did not advance on page 2');

    /* Non-zero API exit -> throws. */
    await expect(
      findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        backoffMs: 0,
        execute: async () => ({ exitCode: 1, stdout: '', stderr: 'HTTP 503' }),
      }),
    ).rejects.toThrow('exited 1');

    /* Transient transport error recovers within attempts; permanent auth error fails on attempt 1. */
    const findSlept: number[] = [];
    let findCalls = 0;
    const recovered = await findWorkflowRun({
      repository: 'example-org/example-lib',
      workflow: 'ci.yml',
      sha: TARGET_SHA,
      cwd: '/checkout',
      attempts: 3,
      backoffMs: 100,
      sleep: async (ms) => {
        findSlept.push(ms);
      },
      execute: async () => {
        findCalls += 1;
        if (findCalls === 1) {
          return {
            exitCode: 1,
            stdout: '',
            stderr:
              'Get "https://api.github.com/repos/example-org/example-lib/actions/workflows/ci.yml/runs": dial tcp 140.82.121.6:443: i/o timeout',
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 901,
                head_sha: TARGET_SHA,
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
          stderr: '',
        };
      },
    });
    expect(recovered).toEqual({ id: 901, status: 'completed', conclusion: 'success' });
    expect(findCalls).toBe(2);
    expect(findSlept).toEqual([100]);

    let forbiddenFindCalls = 0;
    await expect(
      findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        attempts: 3,
        backoffMs: 100,
        sleep: async () => {
          throw new Error('should not retry HTTP 403');
        },
        execute: async () => {
          forbiddenFindCalls += 1;
          return { exitCode: 1, stdout: '', stderr: 'gh: Forbidden (HTTP 403)' };
        },
      }),
    ).rejects.toThrow('HTTP 403');
    expect(forbiddenFindCalls).toBe(1);

    /* Invalid schema -> throws. */
    await expect(
      findWorkflowRun({
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        sha: TARGET_SHA,
        cwd: '/checkout',
        execute: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ nope: true }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow('invalid payload');
  });
});

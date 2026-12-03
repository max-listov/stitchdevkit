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
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(asked).toHaveLength(1);
    return asked[0] ?? [];
  }

  test('a named repository is watched there, whatever the checkout points at', async () => {
    expect(await watchedWith('example-org/example-lib')).toEqual([
      'gh',
      'run',
      'watch',
      '77',
      '--repo',
      'example-org/example-lib',
      '--exit-status',
    ]);
  });

  test('without one, gh watches the repository of the checkout', async () => {
    expect(await watchedWith()).toEqual(['gh', 'run', 'watch', '77', '--exit-status']);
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
        'repos/example-org/example-lib/actions/workflows/release.yml/runs?per_page=100&page=1&event=push',
      ],
      [
        'gh',
        'api',
        'repos/example-org/example-lib/actions/workflows/release.yml/runs?per_page=100&page=2&event=push',
      ],
    ]);
    expect(found101).toEqual({ id: 899, status: 'in_progress', conclusion: null });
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
        execute: async () => ({ exitCode: 1, stdout: '', stderr: 'HTTP 503' }),
      }),
    ).rejects.toThrow('exited 1');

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

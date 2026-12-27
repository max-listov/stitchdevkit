import { describe, expect, test } from 'bun:test';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import type { StageCapture } from '../src/engine/command.ts';
import {
  CI_RUN_ACTIVE_CACHE_TTL_MS,
  CI_RUN_COMPLETED_CACHE_TTL_MS,
  CiRunSummarySchema,
  NodeCiRunSnapshotSchema,
} from '../src/release-contracts.ts';
import { acceptTransferredReleases } from '../src/release-history/transfer.ts';
import { readCiRun } from '../src/run-observation.ts';

const tempRoot = temporaryRoots();
const SAMPLE_SHA = '1234567890abcdef1234567890abcdef12345678';

function okResult(stdout: string) {
  return {
    command: 'gh',
    exitCode: 0,
    signal: null,
    stdout,
    stderr: '',
    durationMs: 12,
  };
}

function failResult(exitCode: number, stderr: string, stdout = '') {
  return {
    command: 'gh',
    exitCode,
    signal: null,
    stdout,
    stderr,
    durationMs: 12,
  };
}

describe('readCiRun reads and caches live and historical GitHub Actions runs by id', () => {
  test('reads a completed successful run with jobs, caches it for 24h, and refreshes after TTL or refresh=true', async () => {
    const root = await tempRoot('devkit-ci-run-');
    const cacheRoot = path.join(root, 'ci-runs');
    const progressRoot = path.join(root, 'run-progress');
    let nowMs = Date.parse('2026-12-27T12:00:00.000Z');
    const calls: string[] = [];

    const execute: StageCapture = async (cmd) => {
      calls.push(`${cmd.command} ${cmd.args.join(' ')}`);
      const endpoint = cmd.args.at(-1) ?? '';
      if (endpoint === 'repos/example-org/example-repo/actions/runs/52099177296') {
        return okResult(
          JSON.stringify({
            id: 52099177296,
            name: 'CI',
            path: '.github/workflows/ci.yml',
            head_branch: 'main',
            head_sha: SAMPLE_SHA,
            status: 'completed',
            conclusion: 'success',
            run_started_at: '2026-12-27T11:50:00.000Z',
            created_at: '2026-12-27T11:49:50.000Z',
            updated_at: '2026-12-27T11:53:45.000Z',
            html_url:
              'https://github.com/example-org/example-repo/actions/runs/52099177296',
          }),
        );
      }
      if (endpoint.includes('/actions/runs/52099177296/jobs')) {
        return okResult(
          JSON.stringify({
            total_count: 2,
            jobs: [
              { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
              { id: 2, name: 'test', status: 'completed', conclusion: 'success' },
            ],
          }),
        );
      }
      return failResult(1, `unexpected endpoint: ${endpoint}`);
    };

    const first = await readCiRun({
      runId: '52099177296',
      repository: 'example-org/example-repo',
      cacheRoot,
      progressRoot,
      now: () => new Date(nowMs),
      execute,
      sleep: async () => {},
    });

    expect(NodeCiRunSnapshotSchema.parse(first)).toEqual(first);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('expected ok');
    expect(first.source).toBe('github');
    expect(first.run).toEqual({
      runId: 52099177296,
      repository: 'example-org/example-repo',
      workflow: 'CI',
      branch: 'main',
      sha: SAMPLE_SHA,
      status: 'completed',
      conclusion: 'success',
      doneJobs: 2,
      totalJobs: 2,
      currentOrFailedJob: null,
      startedAt: '2026-12-27T11:50:00.000Z',
      updatedAt: '2026-12-27T11:53:45.000Z',
      durationMs: 225_000,
      url: 'https://github.com/example-org/example-repo/actions/runs/52099177296',
    });
    expect(calls).toHaveLength(2);

    /* Verify cache directory & file permissions (private 0o700 / 0o600). */
    const cacheFile = path.join(cacheRoot, 'example-org__example-repo--52099177296.json');
    expect((await stat(cacheRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(cacheFile)).mode & 0o777).toBe(0o600);

    /* Second read 12h later hits cache without invoking gh, even without passing repository. */
    nowMs += 12 * 60 * 60_000;
    const cached = await readCiRun({
      runId: 52099177296,
      cacheRoot,
      progressRoot,
      now: () => new Date(nowMs),
      execute,
      sleep: async () => {},
    });
    expect(cached.status).toBe('ok');
    if (cached.status !== 'ok') throw new Error('expected cached ok');
    expect(cached.source).toBe('cache');
    expect(cached.run).toEqual(first.run);
    expect(calls).toHaveLength(2);

    /* Explicit refresh bypasses fresh cache. */
    const refreshed = await readCiRun({
      runId: 52099177296,
      repository: 'example-org/example-repo',
      cacheRoot,
      progressRoot,
      refresh: true,
      now: () => new Date(nowMs),
      execute,
      sleep: async () => {},
    });
    expect(refreshed.status).toBe('ok');
    if (refreshed.status !== 'ok') throw new Error('expected refreshed ok');
    expect(refreshed.source).toBe('github');
    expect(calls).toHaveLength(4);

    /* Past the 24h completed TTL, cache expires and re-fetches using staleRepository even when repository is omitted. */
    nowMs += CI_RUN_COMPLETED_CACHE_TTL_MS + 1_000;
    const expired = await readCiRun({
      runId: 52099177296,
      cacheRoot,
      progressRoot,
      now: () => new Date(nowMs),
      execute,
      sleep: async () => {},
    });
    expect(expired.status).toBe('ok');
    if (expired.status !== 'ok') throw new Error('expected re-fetched ok');
    expect(expired.source).toBe('github');
    expect(calls).toHaveLength(6);
  });

  test('uses short 15s TTL for active runs, picks current or failed job, and correlates releaseId', async () => {
    const root = await tempRoot('devkit-ci-run-active-');
    const cacheRoot = path.join(root, 'ci-runs');
    const progressRoot = path.join(root, 'run-progress');
    const releaseHistoryRoot = path.join(root, 'release-history');
    let nowMs = Date.parse('2026-12-27T12:00:00.000Z');
    let phase: 'running' | 'failed' = 'running';
    let ghCalls = 0;

    const releaseId = '11111111-2222-4333-8444-555555555555';
    await acceptTransferredReleases(
      {
        from: 'test-suite',
        records: [
          {
            nodeId: 'test-node',
            id: releaseId,
            kind: 'publication',
            identity: {
              schemaVersion: 1,
              kind: 'publication',
              projectId: 'demo-lib',
              registry: 'npm',
              packageName: 'demo-lib',
            },
            version: '1.2.3',
            tag: 'v1.2.3',
            sha: SAMPLE_SHA,
            previousSha: null,
            command: null,
            attemptNumber: 1,
            outcome: 'verified',
            stage: 'publish-release',
            reason: null,
            actor: null,
            startedAt: '2026-12-27T11:55:00.000Z',
            updatedAt: '2026-12-27T11:59:00.000Z',
            finishedAt: '2026-12-27T11:59:00.000Z',
            durationMs: 240_000,
            stages: [],
            availability: null,
            timing: null,
            migrations: null,
            recovery: null,
            commitSubject: null,
            purpose: null,
            contents: [],
            workItems: [],
          },
        ],
      },
      { root: releaseHistoryRoot, ownNames: ['test-node'] },
    );

    const execute: StageCapture = async (cmd) => {
      ghCalls += 1;
      const endpoint = cmd.args.at(-1) ?? '';
      if (endpoint.endsWith('/actions/runs/9001')) {
        return okResult(
          JSON.stringify(
            phase === 'running'
              ? {
                  id: 9001,
                  path: '.github/workflows/release.yml',
                  head_branch: 'release/1.2.3',
                  head_sha: SAMPLE_SHA,
                  status: 'in_progress',
                  conclusion: null,
                  run_started_at: '2026-12-27T11:59:00.000Z',
                  updated_at: '2026-12-27T11:59:45.000Z',
                }
              : {
                  id: 9001,
                  path: '.github/workflows/release.yml',
                  head_branch: 'release/1.2.3',
                  head_sha: SAMPLE_SHA,
                  status: 'completed',
                  conclusion: 'failure',
                  run_started_at: '2026-12-27T11:59:00.000Z',
                  updated_at: '2026-12-27T12:00:20.000Z',
                },
          ),
        );
      }
      if (endpoint.includes('/actions/runs/9001/jobs')) {
        return okResult(
          JSON.stringify({
            total_count: 3,
            jobs:
              phase === 'running'
                ? [
                    { id: 1, name: 'build', status: 'completed', conclusion: 'success' },
                    {
                      id: 2,
                      name: 'linux-test',
                      status: 'in_progress',
                      conclusion: null,
                    },
                    { id: 3, name: 'publish', status: 'queued', conclusion: null },
                  ]
                : [
                    { id: 1, name: 'build', status: 'completed', conclusion: 'success' },
                    {
                      id: 2,
                      name: 'linux-test',
                      status: 'completed',
                      conclusion: 'failure',
                    },
                    {
                      id: 3,
                      name: 'publish',
                      status: 'completed',
                      conclusion: 'skipped',
                    },
                  ],
          }),
        );
      }
      return failResult(1, 'unexpected');
    };

    const running = await readCiRun({
      runId: 9001,
      repository: 'example-org/demo-lib',
      project: 'demo-lib',
      cacheRoot,
      progressRoot,
      releaseHistoryRoot,
      now: () => new Date(nowMs),
      execute,
      sleep: async () => {},
    });
    expect(running.status).toBe('ok');
    if (running.status !== 'ok') throw new Error('expected ok');
    expect(running.run.workflow).toBe('release.yml');
    expect(running.run.status).toBe('in_progress');
    expect(running.run.conclusion).toBeNull();
    expect(running.run.doneJobs).toBe(1);
    expect(running.run.totalJobs).toBe(3);
    expect(running.run.currentOrFailedJob).toBe('linux-test');
    expect(running.run.durationMs).toBe(60_000);
    expect(running.run.releaseId).toBe(releaseId);
    expect(ghCalls).toBe(2);

    /* Within 15s active TTL, cache serves without calling gh. */
    nowMs += CI_RUN_ACTIVE_CACHE_TTL_MS - 1_000;
    phase = 'failed';
    const stillCached = await readCiRun({
      runId: 9001,
      repository: 'example-org/demo-lib',
      cacheRoot,
      progressRoot,
      releaseHistoryRoot,
      now: () => new Date(nowMs),
      execute,
      sleep: async () => {},
    });
    expect(stillCached.status).toBe('ok');
    if (stillCached.status !== 'ok') throw new Error('expected cached ok');
    expect(stillCached.source).toBe('cache');
    expect(stillCached.run.status).toBe('in_progress');
    expect(ghCalls).toBe(2);

    /* Past 15s active TTL, re-queries GitHub and sees completed failure. */
    nowMs += 2_000;
    const failed = await readCiRun({
      runId: 9001,
      repository: 'example-org/demo-lib',
      cacheRoot,
      progressRoot,
      releaseHistoryRoot,
      now: () => new Date(nowMs),
      execute,
      sleep: async () => {},
    });
    expect(failed.status).toBe('ok');
    if (failed.status !== 'ok') throw new Error('expected failed ok');
    expect(failed.source).toBe('github');
    expect(failed.run.status).toBe('completed');
    expect(failed.run.conclusion).toBe('failure');
    expect(failed.run.doneJobs).toBe(3);
    expect(failed.run.totalJobs).toBe(3);
    expect(failed.run.currentOrFailedJob).toBe('linux-test');
    expect(failed.run.durationMs).toBe(80_000);
    expect(ghCalls).toBe(4);
  });

  test('resolves repository from cwd git origin and falls back honestly to live-wait or unavailable', async () => {
    const root = await tempRoot('devkit-ci-run-fallback-');
    const cacheRoot = path.join(root, 'ci-runs');
    const progressRoot = path.join(root, 'run-progress');
    const clock = () => new Date('2026-12-27T12:10:00.000Z');

    /* Seed a running kind=wait record matching #7777. */
    const session = await openRunProgress({
      kind: 'wait',
      label: 'ci.yml #7777',
      project: 'demo-app',
      cwd: root,
      deadlineAt: new Date('2026-12-27T12:40:00.000Z'),
      progressRoot,
      steps: [
        { name: 'build', wave: 1 },
        { name: 'test', wave: 1 },
      ],
      now: () => new Date('2026-12-27T12:08:00.000Z'),
    });
    await session.updateSteps([
      { name: 'build', wave: 1, status: 'passed' },
      { name: 'test', wave: 1, status: 'running' },
    ]);

    const offlineExecute: StageCapture = async (cmd) => {
      if (cmd.command === 'git') {
        return okResult('git@github.com:example-org/demo-app.git\n');
      }
      return failResult(1, 'error connecting to api.github.com');
    };

    const fromWait = await readCiRun({
      runId: 7777,
      cwd: root,
      cacheRoot,
      progressRoot,
      now: clock,
      execute: offlineExecute,
      sleep: async () => {},
    });
    expect(fromWait.status).toBe('ok');
    if (fromWait.status !== 'ok') throw new Error('expected live-wait fallback');
    expect(fromWait.source).toBe('live-wait');
    expect(fromWait.run.repository).toBe('example-org/demo-app');
    expect(fromWait.run.workflow).toBe('ci.yml');
    expect(fromWait.run.branch).toBeNull();
    expect(fromWait.run.sha).toBeNull();
    expect(fromWait.run.doneJobs).toBe(1);
    expect(fromWait.run.totalJobs).toBe(2);
    expect(fromWait.run.currentOrFailedJob).toBe('test');
    expect(fromWait.run.durationMs).toBe(120_000);

    await session.finish('passed');

    /* Once no active wait exists and gh fails, returns unavailable rather than fabricated zeroes. */
    const offline = await readCiRun({
      runId: 8888,
      repository: 'example-org/demo-app',
      cacheRoot,
      progressRoot,
      now: clock,
      execute: offlineExecute,
      sleep: async () => {},
    });
    expect(offline.status).toBe('unavailable');
    if (offline.status !== 'unavailable') throw new Error('expected unavailable');
    expect(offline.reason).toBe('gh-unavailable');
  });

  test('fails closed on invalid inputs, unresolved repository, 404, corrupt payload, and heals corrupt cache', async () => {
    const root = await tempRoot('devkit-ci-run-errors-');
    const cacheRoot = path.join(root, 'ci-runs');
    const progressRoot = path.join(root, 'run-progress');
    const clock = () => new Date('2026-12-27T12:15:00.000Z');

    const badId = await readCiRun({
      runId: 'not-a-number',
      repository: 'example-org/demo',
      cacheRoot,
      progressRoot,
      now: clock,
    });
    expect(badId.status).toBe('unavailable');
    if (badId.status === 'unavailable') expect(badId.reason).toBe('invalid-input');

    const badRepo = await readCiRun({
      runId: 42,
      repository: '../escape/repo',
      cacheRoot,
      progressRoot,
      now: clock,
    });
    expect(badRepo.status).toBe('unavailable');
    if (badRepo.status === 'unavailable') expect(badRepo.reason).toBe('invalid-input');

    const unresolved = await readCiRun({
      runId: 42,
      cwd: root,
      cacheRoot,
      progressRoot,
      now: clock,
      execute: async () => failResult(128, 'fatal: not a git repository'),
    });
    expect(unresolved.status).toBe('unavailable');
    if (unresolved.status === 'unavailable')
      expect(unresolved.reason).toBe('repository-unresolved');

    const notFound = await readCiRun({
      runId: 40404,
      repository: 'example-org/demo',
      cacheRoot,
      progressRoot,
      now: clock,
      execute: async () => failResult(1, 'gh: Not Found (HTTP 404)'),
      sleep: async () => {},
    });
    expect(notFound.status).toBe('unavailable');
    if (notFound.status === 'unavailable') expect(notFound.reason).toBe('not-found');

    const mismatched = await readCiRun({
      runId: 55,
      repository: 'example-org/demo',
      cacheRoot,
      progressRoot,
      now: clock,
      execute: async () =>
        okResult(JSON.stringify({ id: 99, status: 'completed', conclusion: 'success' })),
      sleep: async () => {},
    });
    expect(mismatched.status).toBe('unavailable');
    if (mismatched.status === 'unavailable')
      expect(mismatched.reason).toBe('payload-invalid');

    /* Corrupt cache file degrades cleanly to live fetch, and failing /jobs reports null counts rather than 0/0. */
    await Bun.write(path.join(cacheRoot, 'example-org__demo--77.json'), '{broken json');
    await writeFile(path.join(cacheRoot, 'unrelated.txt'), 'ignored');
    const jobsMissing = await readCiRun({
      runId: 77,
      repository: 'example-org/demo',
      cacheRoot,
      progressRoot,
      now: clock,
      execute: async (cmd) => {
        const endpoint = cmd.args.at(-1) ?? '';
        if (endpoint.endsWith('/actions/runs/77')) {
          return okResult(
            JSON.stringify({
              id: 77,
              name: 'Build',
              head_branch: 'main',
              head_sha: SAMPLE_SHA,
              status: 'completed',
              conclusion: 'startup_failure',
              run_started_at: '2026-12-27T12:14:00.000Z',
              updated_at: '2026-12-27T12:14:30.000Z',
            }),
          );
        }
        return failResult(1, 'HTTP 503');
      },
      sleep: async () => {},
    });
    expect(jobsMissing.status).toBe('ok');
    if (jobsMissing.status !== 'ok') throw new Error('expected ok with null jobs');
    expect(jobsMissing.source).toBe('github');
    expect(jobsMissing.run.conclusion).toBe('failure');
    expect(jobsMissing.run.doneJobs).toBeNull();
    expect(jobsMissing.run.totalJobs).toBeNull();
    expect(jobsMissing.run.currentOrFailedJob).toBeNull();
    expect(jobsMissing.run.durationMs).toBe(30_000);

    /* Additive tolerance: N-1 browser/wire readers accept newer optional fields on run and envelope. */
    const additive = NodeCiRunSnapshotSchema.parse({
      status: 'ok',
      observedAt: '2026-12-27T12:15:00.000Z',
      source: 'github',
      futureEnvelopeField: 'v2',
      run: {
        ...jobsMissing.run,
        futureRunField: 42,
      },
    });
    expect(additive.status).toBe('ok');
    expect(
      CiRunSummarySchema.parse({ ...jobsMissing.run, extraFutureMetric: true }).runId,
    ).toBe(77);
    const additiveUnavailable = NodeCiRunSnapshotSchema.parse({
      status: 'unavailable',
      observedAt: '2026-12-27T12:15:00.000Z',
      reason: 'gh-unavailable',
      detail: 'offline',
      retryAfterMs: 5_000,
    });
    expect(additiveUnavailable.status).toBe('unavailable');
  });
});

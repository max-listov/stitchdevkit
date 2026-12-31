import { describe, expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  NodeQueueSnapshotSchema,
  readNodeRunHistory,
  readNodeRunProgress,
  summarizeRunProgress,
} from 'stitchdevkit/release/run-observation';
import {
  realCommands,
  releaseRepository,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  candidateBranch,
  checkoutGit,
  prepareCandidate,
} from '../src/library/candidate.ts';
import { waitForAcceptedRegistryArchives } from '../src/library/npm-registry-wait.ts';
import { runLibraryStage } from '../src/library/release.ts';
import { renderNodeQueue, runNodeRunQueueCli } from '../src/node/run-queue-cli.ts';
import { readNodeQueue } from '../src/run/node-queue.ts';
import { WorkflowWatchError, watchWorkflowRun } from '../src/transports/workflow-run.ts';
import type { WorkflowRunProgress } from '../src/transports/workflow-run-progress.ts';
import { manifests, VERSION } from './fixtures/library-declaration.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import {
  pushProofDeclaration,
  workflowRunsJson,
} from './library-release-bounds-harness.ts';

const tempRoot = temporaryRoots();

async function managedNode(): Promise<{
  profileFile: string;
  stateRoot: string;
  progressRoot: string;
}> {
  const stateRoot = await tempRoot('workflow-wait-state-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeNodeSettings(path.dirname(profileFile), {
    'run-budget': { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
    places: 1,
  });
  return {
    profileFile,
    stateRoot,
    progressRoot: path.join(stateRoot, 'run-progress'),
  };
}

async function readWaits(progressRoot: string, now?: () => Date) {
  const snapshot = await readNodeRunProgress({
    progressRoot,
    ...(now === undefined ? {} : { now }),
  });
  if (snapshot.status !== 'ok') {
    throw new Error(`${snapshot.reason}: ${snapshot.detail}`);
  }
  return snapshot.runs;
}

describe('watchWorkflowRun reports live wait progress', () => {
  test('publishes done/total jobs, active job step and deadline in .waits/ and devkit queue without holding a run place', async () => {
    const { profileFile, progressRoot } = await managedNode();
    let clock = Date.parse('2026-12-27T10:00:00.000Z');
    let poll = 0;
    const reportedLines: string[] = [];
    const seenProgress: WorkflowRunProgress[] = [];
    const midRun: {
      queueLines: string[];
      queueJson: string;
      progressPercent: number;
      activeStep: string | null;
      rootEntries: string[];
    } = {
      queueLines: [],
      queueJson: '',
      progressPercent: -1,
      activeStep: null,
      rootEntries: [],
    };

    await watchWorkflowRun({
      runId: 52086102878,
      cwd: '/checkout',
      repository: 'example-org/example-lib',
      workflow: 'ci.yml',
      stage: 'exact-sha-ci',
      project: 'example-lib',
      timeoutMs: 3_600_000,
      pollMs: 10_000,
      progressRoot,
      now: () => clock,
      report: (line) => {
        reportedLines.push(line);
      },
      onProgress: (progress) => {
        seenProgress.push(progress);
      },
      sleep: async (ms) => {
        if (poll === 2) {
          const runs = await readWaits(progressRoot);
          expect(runs).toHaveLength(1);
          const active = runs[0];
          expect(active).toBeDefined();
          if (active) {
            const summary = summarizeRunProgress(active, new Date(clock));
            midRun.progressPercent = summary.percent;
            midRun.activeStep = summary.activeStepName;
          }
          midRun.rootEntries = (await readdir(progressRoot)).filter(
            (name) => !name.startsWith('.'),
          );
          const humanLines: string[] = [];
          const exitHuman = await runNodeRunQueueCli({
            args: ['show'],
            profileFile,
            write: (line) => humanLines.push(line),
          });
          expect(exitHuman).toBe(0);
          midRun.queueLines = humanLines;

          const jsonLines: string[] = [];
          const exitJson = await runNodeRunQueueCli({
            args: ['show', '--json'],
            profileFile,
            write: (line) => jsonLines.push(line),
          });
          expect(exitJson).toBe(0);
          midRun.queueJson = jsonLines.join('\n');
        }
        clock += ms;
      },
      execute: async (spec) => {
        const endpoint = spec.args[1] ?? '';
        if (endpoint === 'repos/example-org/example-lib/actions/runs/52086102878') {
          poll += 1;
          if (poll === 1) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 52086102878,
                name: 'CI',
                status: 'queued',
                conclusion: null,
              }),
              stderr: '',
            };
          }
          if (poll === 2) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 52086102878,
                name: 'CI',
                status: 'in_progress',
                conclusion: null,
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: 52086102878,
              name: 'CI',
              status: 'completed',
              conclusion: 'success',
            }),
            stderr: '',
          };
        }
        if (endpoint.includes('/actions/runs/52086102878/jobs')) {
          if (poll === 1) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ total_count: 0, jobs: [] }),
              stderr: '',
            };
          }
          if (poll === 2) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                total_count: 4,
                jobs: [
                  {
                    id: 1,
                    name: 'plan',
                    status: 'completed',
                    conclusion: 'success',
                    started_at: '2026-12-27T10:00:01Z',
                    completed_at: '2026-12-27T10:00:05Z',
                  },
                  {
                    id: 2,
                    name: 'lint',
                    status: 'completed',
                    conclusion: 'success',
                    started_at: '2026-12-27T10:00:05Z',
                    completed_at: '2026-12-27T10:00:08Z',
                  },
                  {
                    id: 3,
                    name: 'test (macos-15)',
                    status: 'in_progress',
                    conclusion: null,
                    started_at: '2026-12-27T10:00:08Z',
                    completed_at: null,
                  },
                  {
                    id: 4,
                    name: 'pack',
                    status: 'queued',
                    conclusion: null,
                    started_at: null,
                    completed_at: null,
                  },
                ],
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 4,
              jobs: [
                {
                  id: 1,
                  name: 'plan',
                  status: 'completed',
                  conclusion: 'success',
                  started_at: '2026-12-27T10:00:01Z',
                  completed_at: '2026-12-27T10:00:05Z',
                },
                {
                  id: 2,
                  name: 'lint',
                  status: 'completed',
                  conclusion: 'success',
                  started_at: '2026-12-27T10:00:05Z',
                  completed_at: '2026-12-27T10:00:08Z',
                },
                {
                  id: 3,
                  name: 'test (macos-15)',
                  status: 'completed',
                  conclusion: 'success',
                  started_at: '2026-12-27T10:00:08Z',
                  completed_at: '2026-12-27T10:00:18Z',
                },
                {
                  id: 4,
                  name: 'pack',
                  status: 'completed',
                  conclusion: 'skipped',
                  started_at: '2026-12-27T10:00:18Z',
                  completed_at: '2026-12-27T10:00:19Z',
                },
              ],
            }),
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected endpoint ${endpoint}` };
      },
    });

    /* During watch: wait record lives only in .waits/, takes no queue place, and shows live progress in devkit queue. */
    expect(midRun.rootEntries).toEqual([]);
    expect(midRun.progressPercent).toBe(50);
    expect(midRun.activeStep).toBe('test (macos-15)');
    expect(midRun.queueLines[0]).toBe('run places: 0 of 1 held');
    expect(midRun.queueLines.some((line) => line.includes('waits'))).toBe(true);
    expect(midRun.queueLines.join('\n')).toContain(
      'exact-sha-ci · ci.yml #52086102878 (example-lib)',
    );
    expect(midRun.queueLines.join('\n')).toContain('2/4 (50%) · test (macos-15)');
    expect(midRun.queueLines.join('\n')).toContain('until 2026-12-27T11:00:00.000Z');
    const parsedJsonQueue = NodeQueueSnapshotSchema.parse(JSON.parse(midRun.queueJson));
    expect(parsedJsonQueue.status).toBe('ok');
    if (parsedJsonQueue.status === 'ok') {
      expect(parsedJsonQueue.holders).toEqual([]);
      expect(parsedJsonQueue.waiters).toEqual([]);
    }

    /* After completion: wait closes cleanly as passed with 4/4 jobs, disappears from active devkit queue, and writes no usual-time history. */
    const afterRuns = await readWaits(progressRoot, () => new Date(clock));
    expect(afterRuns).toHaveLength(1);
    expect(afterRuns[0]).toMatchObject({
      kind: 'wait',
      label: 'exact-sha-ci · ci.yml #52086102878',
      project: 'example-lib',
      status: 'passed',
      totalSteps: 4,
      completedSteps: 4,
      currentStep: null,
      failedStep: null,
      deadlineAt: '2026-12-27T11:00:00.000Z',
    });
    expect(afterRuns[0]?.steps.map((step) => [step.name, step.status])).toEqual([
      ['plan', 'passed'],
      ['lint', 'passed'],
      ['test (macos-15)', 'passed'],
      ['pack', 'skipped'],
    ]);
    const finalQueue = await readNodeQueue({ profileFile });
    /* Beside what the machine says of its compressed memory. */
    expect(
      renderNodeQueue(finalQueue, afterRuns).filter(
        (line) => !line.startsWith('  compressed memory: '),
      ),
    ).toEqual(['run places: 0 of 1 held']);
    expect(await readNodeRunHistory({ progressRoot })).toEqual([]);
    expect(seenProgress.map((item) => [item.completedJobs, item.totalJobs])).toEqual([
      [0, 1],
      [2, 4],
      [4, 4],
    ]);
    expect(
      reportedLines.some((line) => line.includes('2/4 job(s) · test (macos-15)')),
    ).toBe(true);
  });

  test('closes as failed with the failing job name on workflow failure', async () => {
    const { progressRoot } = await managedNode();
    let poll = 0;

    await expect(
      watchWorkflowRun({
        runId: 9901,
        cwd: '/checkout',
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        stage: 'evidence',
        project: 'example-lib',
        pollMs: 0,
        sleep: async () => {},
        progressRoot,
        execute: async (spec) => {
          const endpoint = spec.args[1] ?? '';
          if (endpoint.endsWith('/runs/9901')) {
            poll += 1;
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 9901,
                status: poll === 1 ? 'in_progress' : 'completed',
                conclusion: poll === 1 ? null : 'failure',
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 2,
              jobs: [
                {
                  id: 1,
                  name: 'lint',
                  status: 'completed',
                  conclusion: 'success',
                },
                {
                  id: 2,
                  name: 'test (linux)',
                  status: poll === 1 ? 'in_progress' : 'completed',
                  conclusion: poll === 1 ? null : 'failure',
                },
              ],
            }),
            stderr: '',
          };
        },
      }),
    ).rejects.toBeInstanceOf(WorkflowWatchError);

    const runs = await readWaits(progressRoot);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      kind: 'wait',
      label: 'evidence · ci.yml #9901',
      status: 'failed',
      failedStep: 'test (linux)',
      currentStep: null,
      completedSteps: 2,
      totalSteps: 2,
    });
  });

  test('closes as expired on timeout and aborted on AbortSignal cancellation without stuck running entries', async () => {
    const { progressRoot } = await managedNode();
    let clock = Date.parse('2026-12-27T10:00:00.000Z');
    await expect(
      watchWorkflowRun({
        runId: 9902,
        cwd: '/checkout',
        repository: 'example-org/example-lib',
        workflow: 'ci.yml',
        project: 'example-lib',
        timeoutMs: 15_000,
        pollMs: 10_000,
        progressRoot,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        execute: async (spec) => {
          const endpoint = spec.args[1] ?? '';
          if (endpoint.endsWith('/runs/9902')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 9902,
                status: 'in_progress',
                conclusion: null,
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 3,
              jobs: [
                { id: 1, name: 'plan', status: 'completed', conclusion: 'success' },
                { id: 2, name: 'build', status: 'in_progress', conclusion: null },
                { id: 3, name: 'publish', status: 'queued', conclusion: null },
              ],
            }),
            stderr: '',
          };
        },
      }),
    ).rejects.toThrow('timed out');

    const controller = new AbortController();
    await expect(
      watchWorkflowRun({
        runId: 9903,
        cwd: '/checkout',
        repository: 'example-org/example-lib',
        workflow: 'release.yml',
        stage: 'npm',
        project: 'example-lib',
        pollMs: 10_000,
        progressRoot,
        now: () => clock,
        signal: controller.signal,
        sleep: async () => {
          controller.abort(new Error('operator cancelled'));
        },
        execute: async (spec) => {
          const endpoint = spec.args[1] ?? '';
          if (endpoint.endsWith('/runs/9903')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 9903,
                status: 'in_progress',
                conclusion: null,
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 1,
              jobs: [{ id: 1, name: 'publish', status: 'in_progress', conclusion: null }],
            }),
            stderr: '',
          };
        },
      }),
    ).rejects.toThrow('aborted');

    const runs = await readWaits(progressRoot, () => new Date(clock));
    const expired = runs.find((run) => run.label.includes('#9902'));
    const aborted = runs.find((run) => run.label.includes('#9903'));
    expect(expired).toMatchObject({
      status: 'expired',
      failedStep: null,
      currentStep: null,
      completedSteps: 1,
      totalSteps: 3,
    });
    expect(aborted).toMatchObject({
      status: 'aborted',
      failedStep: null,
      currentStep: null,
    });
  });

  test('degrades fail-open to run-level status when the jobs endpoint fails', async () => {
    const { progressRoot } = await managedNode();
    let poll = 0;
    await watchWorkflowRun({
      runId: 9904,
      cwd: '/checkout',
      repository: 'example-org/example-lib',
      workflow: 'npm-publish.yml',
      stage: 'npm',
      project: 'example-lib',
      pollMs: 0,
      sleep: async () => {},
      progressRoot,
      execute: async (spec) => {
        const endpoint = spec.args[1] ?? '';
        if (endpoint.endsWith('/runs/9904')) {
          poll += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: 9904,
              status: poll === 1 ? 'in_progress' : 'completed',
              conclusion: poll === 1 ? null : 'success',
            }),
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: 'HTTP 500 jobs unavailable' };
      },
    });
    const runs = await readWaits(progressRoot);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'passed',
      completedSteps: 1,
      totalSteps: 1,
      failedStep: null,
    });
  });
});

describe('library release stages publish wait records across listing, retries and npm visibility', () => {
  test('workflow-settle opens one continuous wait record from listing through retry to green', async () => {
    const { progressRoot } = await managedNode();
    const world = await releaseRepository(await tempRoot('library-wait-stage-'));
    await manifests(world.root);
    const prepared = await prepareCandidate(checkoutGit(world.root), world.messageFile);
    const branch = candidateBranch(VERSION, prepared.sha, 'release/');
    const decl = pushProofDeclaration({
      proofs: [
        {
          kind: 'workflow-run',
          workflow: 'ci.yml',
          settle: 'exact-sha-ci',
          retryWaitMs: 15_000,
        },
      ],
    });

    let listCalls = 0;
    let runCalls = 0;
    const states = [
      { id: 7001, status: 'in_progress', conclusion: null, run_attempt: 1 },
      { id: 7001, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      { id: 7001, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      { id: 7001, status: 'in_progress', conclusion: null, run_attempt: 2 },
      { id: 7001, status: 'completed', conclusion: 'success', run_attempt: 2 },
      { id: 7001, status: 'completed', conclusion: 'success', run_attempt: 2 },
    ];
    let sawListingLabel = '';
    const stage = realCommands(world.root, (argv) => {
      const endpoint = argv[2] ?? '';
      if (startsWith(argv, 'gh', 'api') && endpoint.includes('/workflows/')) {
        listCalls += 1;
        /* First workflowRunOf runs both head_sha and fallback queries before awaitListing sleeps. */
        if (listCalls <= 2) {
          return { stdout: workflowRunsJson([]) };
        }
        return {
          stdout: workflowRunsJson([
            {
              id: 7001,
              head_sha: prepared.sha,
              head_branch: branch,
              event: 'push',
              status: 'in_progress',
              conclusion: null,
              run_attempt: 1,
            },
          ]),
        };
      }
      if (startsWith(argv, 'gh', 'api') && endpoint.endsWith('/runs/7001')) {
        runCalls += 1;
        return { stdout: JSON.stringify(states[runCalls - 1] ?? states.at(-1)) };
      }
      if (startsWith(argv, 'gh', 'api') && endpoint.includes('/runs/7001/jobs')) {
        return {
          stdout: JSON.stringify({
            total_count: 2,
            jobs: [
              { id: 1, name: 'build', status: 'completed', conclusion: 'success' },
              {
                id: 2,
                name: 'verify',
                status: runCalls >= 5 ? 'completed' : 'in_progress',
                conclusion: runCalls >= 5 ? 'success' : null,
              },
            ],
          }),
        };
      }
      return undefined;
    });

    await runLibraryStage(
      decl,
      stageContext(world.root, stage.commands, VERSION),
      'exact-sha-ci',
      {
        progressRoot,
        retryPollMs: 1_000,
        sleep: async () => {
          if (listCalls === 2 && sawListingLabel === '') {
            const during = await readWaits(progressRoot);
            sawListingLabel = during[0]?.label ?? '';
          }
        },
      },
    );

    expect(sawListingLabel).toBe('exact-sha-ci · ci.yml');
    const after = await readWaits(progressRoot);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      kind: 'wait',
      label: 'exact-sha-ci · ci.yml #7001',
      project: decl.journal.projectId,
      status: 'passed',
      completedSteps: 2,
      totalSteps: 2,
      failedStep: null,
    });
  });

  test('waitForAcceptedRegistryArchives tracks per-package visibility and expires cleanly on timeout', async () => {
    const { progressRoot } = await managedNode();
    let probe = 0;
    const corePackage = {
      name: 'example-core',
      version: '1.0.0',
      archive: 'example-core-1.0.0.tgz',
    };
    const cliPackage = {
      name: 'example-cli',
      version: '1.0.0',
      archive: 'example-cli-1.0.0.tgz',
    };
    await waitForAcceptedRegistryArchives({
      packages: [corePackage, cliPackage],
      project: 'example-lib',
      cwd: '/checkout',
      progressRoot,
      timeoutMs: 60_000,
      pollIntervalMs: 1_000,
      now: () => Date.parse('2026-12-27T10:00:00.000Z'),
      sleep: async () => {},
      workflowError: new Error('workflow timed out'),
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.endsWith('.tgz')) {
          return new Response(null, { status: 200 });
        }
        probe += 1;
        if (probe === 1 && href.includes('example-core')) {
          return new Response('', { status: 404 });
        }
        const tarball = href.includes('example-core')
          ? 'https://registry.npmjs.org/example-core/-/example-core-1.0.0.tgz'
          : 'https://registry.npmjs.org/example-cli/-/example-cli-1.0.0.tgz';
        return new Response(JSON.stringify({ dist: { tarball } }), { status: 200 });
      },
    });

    let clock = Date.parse('2026-12-27T10:05:00.000Z');
    await expect(
      waitForAcceptedRegistryArchives({
        packages: [corePackage],
        project: 'example-lib',
        cwd: '/checkout',
        progressRoot,
        timeoutMs: 5_000,
        pollIntervalMs: 3_000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        workflowError: new Error('workflow timed out'),
        fetchImpl: async () => new Response('', { status: 404 }),
      }),
    ).rejects.toThrow('archive was not served within 5000 ms');

    const runs = await readWaits(progressRoot, () => new Date(clock));
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      kind: 'wait',
      project: 'example-lib',
      status: 'passed',
      completedSteps: 2,
      totalSteps: 2,
    });
    expect(runs[1]).toMatchObject({
      kind: 'wait',
      project: 'example-lib',
      status: 'expired',
      failedStep: null,
    });
  });
});

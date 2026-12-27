import { describe, expect, test } from 'bun:test';
import {
  releaseRepository,
  stageContext,
} from '../../../../test/fixtures/release-stage-world.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  candidateBranch,
  checkoutGit,
  prepareCandidate,
} from '../src/library/candidate.ts';
import { runLibraryStage } from '../src/library/release.ts';
import { manifests, VERSION } from './fixtures/library-declaration.ts';
import {
  pushProofDeclaration,
  singleRunStageCommands,
} from './library-release-bounds-harness.ts';

const tempRoot = temporaryRoots();

describe('workflow watch automatic run_attempt > 1 retry handling', () => {
  test('re-watches an automatic run_attempt > 1 rerun when retryWaitMs is declared, and refuses when no retry succeeds', async () => {
    const world = await releaseRepository(await tempRoot('library-auto-retry-'));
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
    const inProgressRun = (id: number) => ({
      id,
      head_sha: prepared.sha,
      head_branch: branch,
      event: 'push',
      status: 'in_progress',
      conclusion: null,
      run_attempt: 1,
    });

    /* Positive control: attempt 1 fails, poll observes attempt 2 in_progress, re-watch succeeds green. */
    const readStates = [
      { id: 801, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      { id: 801, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      { id: 801, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      { id: 801, status: 'in_progress', conclusion: null, run_attempt: 2 },
      { id: 801, status: 'completed', conclusion: 'success', run_attempt: 2 },
      { id: 801, status: 'completed', conclusion: 'success', run_attempt: 2 },
    ];
    let apiCalls = 0;
    const slept: number[] = [];
    const retryStage = singleRunStageCommands(world.root, inProgressRun(801), {
      onReadRun: () => {
        apiCalls += 1;
        return {
          stdout: JSON.stringify(readStates.shift() ?? readStates.at(-1)),
        };
      },
    });
    const ctx = stageContext(world.root, retryStage.commands, VERSION);
    await runLibraryStage(decl, ctx, 'exact-sha-ci', {
      retryPollMs: 5_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(apiCalls).toBe(6);
    expect(slept).toEqual([5_000, 5_000]);
    expect(ctx.said.some((line) => line.includes('entered attempt 2'))).toBe(true);
    expect(ctx.said.at(-1)).toContain('run 801 proved');

    /* Negative control: attempt 2 also fails -> refuses immediately naming attempt 2 with zero extra retry sleeps after attempt 2. */
    let failApiCalls = 0;
    const failSlept: number[] = [];
    const failReads = [
      { id: 802, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      { id: 802, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      { id: 802, status: 'in_progress', conclusion: null, run_attempt: 2 },
      { id: 802, status: 'completed', conclusion: 'failure', run_attempt: 2 },
      { id: 802, status: 'completed', conclusion: 'failure', run_attempt: 2 },
    ];
    const exhaustedStage = singleRunStageCommands(world.root, inProgressRun(802), {
      onReadRun: () => {
        failApiCalls += 1;
        return {
          stdout: JSON.stringify(
            failReads.shift() ?? {
              id: 802,
              status: 'completed',
              conclusion: 'failure',
              run_attempt: 2,
            },
          ),
        };
      },
    });
    await expect(
      runLibraryStage(
        decl,
        stageContext(world.root, exhaustedStage.commands, VERSION),
        'exact-sha-ci',
        {
          retryPollMs: 5_000,
          sleep: async (ms) => {
            failSlept.push(ms);
          },
        },
      ),
    ).rejects.toThrow('release-ci-red: ci.yml run 802');
    expect(failApiCalls).toBe(5);
    /* Exactly 1 sleep between attempt 1 failure and attempt 2 appearing; 0 sleeps after attempt 2 failed. */
    expect(failSlept).toEqual([5_000]);

    /* Negative controls: watch timeout/network error on still-in-progress run and cancelled conclusion refuse with zero retry sleeps. */
    const inProgressSlept: number[] = [];
    const inProgressStage = singleRunStageCommands(world.root, inProgressRun(803), {
      onReadRun: () => ({
        stdout: JSON.stringify({
          id: 803,
          status: 'in_progress',
          conclusion: null,
          run_attempt: 1,
        }),
      }),
    });
    await expect(
      runLibraryStage(
        decl,
        stageContext(world.root, inProgressStage.commands, VERSION),
        'exact-sha-ci',
        {
          retryPollMs: 5_000,
          watch: async () => {
            throw new Error('command-timeout-exceeded');
          },
          sleep: async (ms) => {
            inProgressSlept.push(ms);
          },
        },
      ),
    ).rejects.toThrow('release-ci-watch-failed: ci.yml run 803');
    expect(inProgressSlept).toEqual([]);

    const cancelledSlept: number[] = [];
    const cancelledStage = singleRunStageCommands(world.root, {
      ...inProgressRun(804),
      status: 'completed',
      conclusion: 'cancelled',
    });
    await expect(
      runLibraryStage(
        decl,
        stageContext(world.root, cancelledStage.commands, VERSION),
        'exact-sha-ci',
        {
          retryPollMs: 5_000,
          sleep: async (ms) => {
            cancelledSlept.push(ms);
          },
        },
      ),
    ).rejects.toThrow('release-ci-red: ci.yml run 804');
    expect(cancelledSlept).toEqual([]);

    /* Positive controls: early attempt-2 transition (zero sleep), transient readRun error during retry polling, and total watchTimeoutMs enforcement. */
    const earlySlept: number[] = [];
    let earlyWatches = 0;
    const earlyReads = [
      { id: 805, status: 'in_progress', conclusion: null, run_attempt: 2 },
      { id: 805, status: 'completed', conclusion: 'success', run_attempt: 2 },
    ];
    const earlyStage = singleRunStageCommands(world.root, inProgressRun(805), {
      onReadRun: () => ({
        stdout: JSON.stringify(earlyReads.shift() ?? earlyReads.at(-1)),
      }),
    });
    await runLibraryStage(
      decl,
      stageContext(world.root, earlyStage.commands, VERSION),
      'exact-sha-ci',
      {
        retryPollMs: 5_000,
        watch: async () => {
          earlyWatches += 1;
          if (earlyWatches === 1) throw new Error('attempt 1 failed');
        },
        sleep: async (ms) => {
          earlySlept.push(ms);
        },
      },
    );
    expect(earlyWatches).toBe(2);
    expect(earlySlept).toEqual([]);

    /* Transient readRun HTTP 502 during retry polling is tolerated and recovers when attempt 2 finishes. */
    let transientCalls = 0;
    const transientStage = singleRunStageCommands(
      world.root,
      { ...inProgressRun(806), status: 'completed', conclusion: 'failure' },
      {
        onReadRun: () => {
          transientCalls += 1;
          if (transientCalls === 1)
            return { exitCode: 1, stderr: 'HTTP 502 Bad Gateway' };
          return {
            stdout: JSON.stringify({
              id: 806,
              status: 'completed',
              conclusion: 'success',
              run_attempt: 2,
            }),
          };
        },
      },
    );
    await runLibraryStage(
      decl,
      stageContext(world.root, transientStage.commands, VERSION),
      'exact-sha-ci',
      { retryPollMs: 5_000, sleep: async () => {} },
    );
    expect(transientCalls).toBe(2);

    /* Total watchTimeoutMs budget across attempts refuses attempt 2 once the budget is exhausted. */
    let clock = 0;
    const boundedDecl = pushProofDeclaration({
      proofs: [
        {
          kind: 'workflow-run',
          workflow: 'ci.yml',
          settle: 'exact-sha-ci',
          watchTimeoutMs: 100_000,
          retryWaitMs: 10_000,
        },
      ],
    });
    let budgetReadCalls = 0;
    const budgetStage = singleRunStageCommands(world.root, inProgressRun(807), {
      onReadRun: () => {
        budgetReadCalls += 1;
        return {
          stdout: JSON.stringify({
            id: 807,
            status: 'completed',
            conclusion: 'success',
            run_attempt: 2,
          }),
        };
      },
    });
    let budgetWatchCalls = 0;
    await expect(
      runLibraryStage(
        boundedDecl,
        stageContext(world.root, budgetStage.commands, VERSION),
        'exact-sha-ci',
        {
          now: () => clock,
          watch: async () => {
            budgetWatchCalls += 1;
            clock += 100_000;
            throw new Error('attempt 1 failed right at budget');
          },
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow('exceeded watch budget of 100000 ms');
    expect(budgetWatchCalls).toBe(1);
    expect(budgetReadCalls).toBe(0);

    /* Attempt 1 finishes completed/failure right at now() === watchDeadline -> 0 retry sleeps, refuses with exceeded watch budget. */
    let exactClock = 0;
    const exactSlept: number[] = [];
    const exactBudgetStage = singleRunStageCommands(world.root, inProgressRun(808), {
      onReadRun: () => ({
        stdout: JSON.stringify({
          id: 808,
          status: 'completed',
          conclusion: 'failure',
          run_attempt: 1,
        }),
      }),
    });
    await expect(
      runLibraryStage(
        boundedDecl,
        stageContext(world.root, exactBudgetStage.commands, VERSION),
        'exact-sha-ci',
        {
          retryPollMs: 5_000,
          now: () => exactClock,
          watch: async () => {
            exactClock += 100_000;
          },
          sleep: async (ms) => {
            exactSlept.push(ms);
            exactClock += ms;
          },
        },
      ),
    ).rejects.toThrow('exceeded watch budget of 100000 ms');
    expect(exactSlept).toEqual([]);

    /* Attempt 1 finishes completed/failure with remaining budget < retryWaitMs -> sleep is capped to watchDeadline - now(), never accepts attempt 2 after watchDeadline. */
    let remainingClock = 0;
    const remainingSlept: number[] = [];
    let remainingReadCalls = 0;
    const partialBudgetDecl = pushProofDeclaration({
      proofs: [
        {
          kind: 'workflow-run',
          workflow: 'ci.yml',
          settle: 'exact-sha-ci',
          watchTimeoutMs: 100_000,
          retryWaitMs: 15_000,
        },
      ],
    });
    const partialBudgetStage = singleRunStageCommands(world.root, inProgressRun(809), {
      onReadRun: () => {
        remainingReadCalls += 1;
        if (remainingReadCalls === 1) {
          return {
            stdout: JSON.stringify({
              id: 809,
              status: 'completed',
              conclusion: 'failure',
              run_attempt: 1,
            }),
          };
        }
        /* Even if attempt 2 would answer completed/success after watchDeadline, it must never be accepted. */
        return {
          stdout: JSON.stringify({
            id: 809,
            status: 'completed',
            conclusion: 'success',
            run_attempt: 2,
          }),
        };
      },
    });
    await expect(
      runLibraryStage(
        partialBudgetDecl,
        stageContext(world.root, partialBudgetStage.commands, VERSION),
        'exact-sha-ci',
        {
          retryPollMs: 5_000,
          now: () => remainingClock,
          watch: async () => {
            remainingClock += 97_000;
          },
          sleep: async (ms) => {
            remainingSlept.push(ms);
            remainingClock += ms;
          },
        },
      ),
    ).rejects.toThrow('exceeded watch budget of 100000 ms');
    expect(remainingSlept).toEqual([3_000]);
    expect(remainingClock).toBe(100_000);

    /* Slow forge reads inside retry polling count against watchDeadline so subsequent sleeps never overshoot watchDeadline. */
    let slowApiClock = 0;
    const slowApiSlept: number[] = [];
    let slowApiReadCalls = 0;
    const slowApiStage = singleRunStageCommands(world.root, inProgressRun(810), {
      onReadRun: () => {
        slowApiReadCalls += 1;
        if (slowApiReadCalls === 1) {
          return {
            stdout: JSON.stringify({
              id: 810,
              status: 'completed',
              conclusion: 'failure',
              run_attempt: 1,
            }),
          };
        }
        slowApiClock += 4_500;
        return {
          stdout: JSON.stringify({
            id: 810,
            status: 'completed',
            conclusion: 'failure',
            run_attempt: 1,
          }),
        };
      },
    });
    await expect(
      runLibraryStage(
        partialBudgetDecl,
        stageContext(world.root, slowApiStage.commands, VERSION),
        'exact-sha-ci',
        {
          retryPollMs: 4_000,
          now: () => slowApiClock,
          watch: async () => {
            slowApiClock += 90_000;
          },
          sleep: async (ms) => {
            slowApiSlept.push(ms);
            slowApiClock += ms;
          },
        },
      ),
    ).rejects.toThrow('exceeded watch budget of 100000 ms');
    expect(slowApiSlept).toEqual([4_000, 1_500]);
    expect(slowApiClock).toBe(100_000);
  });
});

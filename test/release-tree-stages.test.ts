import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  candidateBranch,
  checkoutGit,
  prepareCandidate,
} from '../packages/sdk/release/src/library/candidate.ts';
import {
  CI_RUN_LISTING_POLL_MS,
  CI_RUN_LISTING_WAIT_MS,
} from '../packages/sdk/release/src/library/proofs.ts';
import {
  candidateStage,
  ciStage,
  commitStage,
  evidenceStage,
  gatesStage,
  pushStage,
  tagStage,
} from './fixtures/devkit-release-stages.ts';
import { git } from './fixtures/git.ts';
import {
  answeredCommands,
  realCommands,
  releaseRepository,
  type StageAnswer,
  stageContext,
  startsWith,
} from './fixtures/release-stage-world.ts';
import { requireProcessSync } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const repository = async () => await releaseRepository(await tempRoot('release-stages-'));

const fresh = async () => ({ status: 'fresh' });
const stale = async () => ({
  status: 'stale',
  reason: '1 file modified since last full gate',
});
const REPOSITORY = 'owner/suite';

/** The forge's answer about the clean-runner runs of a commit. */
const ciRuns = (
  head: string,
  ...runs: { id?: number; status: string; conclusion: string | null }[]
): StageAnswer => ({
  stdout: JSON.stringify({
    total_count: runs.length,
    workflow_runs: runs.map((run, index) => ({
      id: run.id ?? 70 + index,
      head_sha: head,
      status: run.status,
      conclusion: run.conclusion,
    })),
  }),
});
const runRecord = (
  id: number,
  state: { status: string; conclusion: string | null },
): StageAnswer => ({
  stdout: JSON.stringify({ id, ...state }),
});
const isWorkflowRunsList = (argv: readonly string[]) =>
  startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/workflows/');
const isWorkflowRunLookup = (argv: readonly string[]) =>
  startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/runs/');
const GREEN = { status: 'completed', conclusion: 'success' };
const RED = { status: 'completed', conclusion: 'failure' };
const RUNNING = { status: 'in_progress', conclusion: null };
const QUEUED = { status: 'queued', conclusion: null };
const RUN_URL = 'https://github.com/owner/suite/actions/runs/91';

/*
 * A candidate is proved twice and at once: the node's full gate judges the exact tree, a clean
 * runner judges the exact commit. Asking for both costs no time over the slower of the two,
 * because the runner starts before the gate does.
 */
describe('the candidate and its two proofs', () => {
  test('the candidate is pushed as a branch of its own, and the operator’s branch does not move', async () => {
    const { root, origin, messageFile } = await repository();
    const head = await git(root, 'rev-parse', 'HEAD');
    const ctx = stageContext(root, realCommands(root).commands);
    await candidateStage(ctx, { messageFile });

    const candidate = await git(root, 'rev-parse', 'refs/devkit/prepared-candidate');
    const branch = candidateBranch('1.0.1', candidate);
    expect(await git(origin, 'rev-parse', `refs/heads/${branch}`)).toBe(candidate);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    /* Run again: the same candidate, the same branch, nothing rewritten. */
    await candidateStage(ctx, { messageFile });
    expect(await git(origin, 'rev-parse', `refs/heads/${branch}`)).toBe(candidate);
  });

  test('a pinned candidate refuses drift before pushing, and clean-tree commits cannot bypass the pin', async () => {
    const { root, origin, messageFile } = await repository();
    const prepared = await prepareCandidate(checkoutGit(root), messageFile);
    /* File edit after preparation: candidate stage refuses before pushing any new SHA. */
    await writeFile(path.join(root, 'packages/a/a.ts'), 'mutated\n');
    const stage = realCommands(root);
    await expect(
      candidateStage(stageContext(root, stage.commands), {
        messageFile,
        candidateSha: prepared.sha,
      }),
    ).rejects.toThrow('release-candidate-moved');
    expect(stage.asked.some((argv) => startsWith(argv, 'git', 'push'))).toBe(false);
    expect(await git(origin, 'for-each-ref', 'refs/heads/release-candidate')).toBe('');

    /* Even a clean commit to a new SHA B is refused across every pinned stage. */
    await git(root, 'add', '--all');
    await git(root, 'commit', '-m', 'chore(release): drifted commit');
    const driftedHead = await git(root, 'rev-parse', 'HEAD');
    expect(driftedHead).not.toBe(prepared.sha);
    const ctx = stageContext(root, realCommands(root).commands);
    await expect(
      candidateStage(ctx, { messageFile, candidateSha: prepared.sha }),
    ).rejects.toThrow('release-candidate-moved');
    await expect(
      ciStage(ctx, { repository: REPOSITORY, candidateSha: prepared.sha }),
    ).rejects.toThrow('release-candidate-moved');
    await expect(
      evidenceStage(ctx, { repository: REPOSITORY, candidateSha: prepared.sha }),
    ).rejects.toThrow('release-candidate-moved');
    await expect(
      commitStage(ctx, { freshness: fresh, candidateSha: prepared.sha }),
    ).rejects.toThrow('release-candidate-moved');
    await expect(
      tagStage(ctx, {
        repository: REPOSITORY,
        message: 'StitchDevKit 1.0.1',
        freshness: fresh,
        candidateSha: prepared.sha,
      }),
    ).rejects.toThrow('release-candidate-moved');
    await expect(pushStage(ctx, { candidateSha: prepared.sha })).rejects.toThrow(
      'release-candidate-moved',
    );
  });

  test('the clean runner is started on the candidate branch and not waited for', async () => {
    const { root, messageFile } = await repository();
    const candidate = await prepareCandidate(checkoutGit(root), messageFile);
    const stage = realCommands(root, (argv) =>
      isWorkflowRunsList(argv)
        ? ciRuns(candidate.sha)
        : startsWith(argv, 'gh', 'workflow', 'run')
          ? { stdout: RUN_URL }
          : undefined,
    );
    const ctx = stageContext(root, stage.commands);
    await ciStage(ctx, { repository: REPOSITORY });
    expect(stage.asked.find((argv) => startsWith(argv, 'gh', 'workflow', 'run'))).toEqual(
      [
        'gh',
        'workflow',
        'run',
        'ci.yml',
        '--repo',
        REPOSITORY,
        '--ref',
        candidateBranch('1.0.1', candidate.sha),
      ],
    );
    expect(
      stage.asked.some(
        (argv) =>
          startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/runs/'),
      ),
    ).toBe(false);
    expect(ctx.said.at(-1)).toContain('run 91 checks');
    /* Queries by head_sha first, then falls back to page 1 without head_sha when needed for in-progress runs. */
    const listed = stage.asked.find((argv) => isWorkflowRunsList(argv));
    expect(listed).toEqual([
      'gh',
      'api',
      `repos/${REPOSITORY}/actions/workflows/ci.yml/runs?per_page=100&page=1&head_sha=${candidate.sha}`,
    ]);
  });

  test('a run of this commit that is green or going is kept, and a red one is started again', async () => {
    const { root, messageFile } = await repository();
    const { sha } = await prepareCandidate(checkoutGit(root), messageFile);
    const cases: readonly (readonly [typeof GREEN | typeof RUNNING, boolean])[] = [
      [GREEN, false],
      [RUNNING, false],
      [RED, true],
    ];
    for (const [existing, dispatched] of cases) {
      const stage = realCommands(root, (argv) =>
        isWorkflowRunsList(argv)
          ? ciRuns(sha, existing)
          : startsWith(argv, 'gh', 'workflow', 'run')
            ? { stdout: RUN_URL }
            : undefined,
      );
      await ciStage(stageContext(root, stage.commands), { repository: REPOSITORY });
      expect(stage.asked.some((argv) => startsWith(argv, 'gh', 'workflow', 'run'))).toBe(
        dispatched,
      );
    }
  });

  test('a receipt that still matches the tree counts; a stale one runs the full gate once', async () => {
    const kept = answeredCommands(() => undefined);
    await gatesStage(stageContext('/checkout', kept.commands), fresh);
    expect(kept.asked).toEqual([]);

    const readings = [stale, fresh];
    const ran = answeredCommands(() => undefined);
    const ctx = stageContext('/checkout', ran.commands);
    await gatesStage(ctx, async () => await (readings.shift() ?? fresh)());
    /* The release's gate counts from its tag: a new minor version is whole there. */
    expect(ran.asked).toEqual([
      ['env', 'DEVKIT_GATE_SELECTION=release', 'bun', 'run', 'gates'],
    ]);
    expect(ctx.said[0]).toContain('1 file modified since last full gate');
  });

  test('red gates stop the release, and so do green gates of a tree that changed under them', async () => {
    const red = answeredCommands((argv) =>
      argv.at(-1) === 'gates' ? { exitCode: 1 } : undefined,
    );
    await expect(
      gatesStage(stageContext('/checkout', red.commands), stale),
    ).rejects.toThrow(
      'release-gates-red: env DEVKIT_GATE_SELECTION=release bun run gates exited 1',
    );
    const moved = answeredCommands(() => undefined);
    await expect(
      gatesStage(stageContext('/checkout', moved.commands), stale),
    ).rejects.toThrow('release-gates-unrecorded');
  });

  test('the release waits for the clean runner and goes on only on green', async () => {
    const { root, messageFile } = await repository();
    const { sha } = await prepareCandidate(checkoutGit(root), messageFile);
    const forSha = (...states: { status: string; conclusion: string | null }[]) =>
      ciRuns(sha, ...states);
    const slept: number[] = [];
    const evidence = async (
      runs: StageAnswer[],
      afterWatch: StageAnswer = runRecord(70, GREEN),
      watched: number[] = [],
    ) => {
      const answers = [...runs];
      let currentPoll: StageAnswer | undefined;
      const stage = realCommands(root, (argv) => {
        if (isWorkflowRunsList(argv)) {
          const url = argv[2] ?? '';
          if (url.includes('head_sha=')) {
            currentPoll = answers.shift() ?? forSha();
            return currentPoll;
          }
          return currentPoll ?? forSha();
        }
        return isWorkflowRunLookup(argv) ? afterWatch : undefined;
      });
      await evidenceStage(stageContext(root, stage.commands), {
        repository: REPOSITORY,
        watch: async (runId) => {
          watched.push(runId);
        },
        sleep: async (milliseconds) => {
          slept.push(milliseconds);
        },
      });
      return watched;
    };
    expect(await evidence([forSha(GREEN)])).toEqual([]);
    /* A run just dispatched is listed a few seconds later: the stage asks again, not refuses. */
    slept.length = 0;
    expect(await evidence([forSha(), forSha(), forSha(RUNNING)])).toEqual([70]);
    expect(slept).toEqual([CI_RUN_LISTING_POLL_MS, CI_RUN_LISTING_POLL_MS]);
    slept.length = 0;
    expect(await evidence([forSha(RUNNING)])).toEqual([70]);
    await expect(evidence([])).rejects.toThrow('release-ci-evidence-missing');
    expect(slept).toHaveLength(CI_RUN_LISTING_WAIT_MS / CI_RUN_LISTING_POLL_MS);
    await expect(evidence([forSha(RED)])).rejects.toThrow('release-ci-red');
    await expect(evidence([forSha(RUNNING)], runRecord(70, RED))).rejects.toThrow(
      'release-ci-red: ci.yml run 70',
    );
    /* The list holds runs of other commits, newest first; the one of this commit is still going. */
    const mixed: StageAnswer = {
      stdout: JSON.stringify({
        total_count: 3,
        workflow_runs: [
          { id: 90, head_sha: 'f'.repeat(40), ...GREEN },
          { id: 80, head_sha: sha, ...RUNNING },
          { id: 60, head_sha: 'e'.repeat(40), ...RED },
        ],
      }),
    };
    expect(await evidence([mixed], runRecord(80, GREEN))).toEqual([80]);

    /* head_sha= query returns empty while page-1 fallback finds the live in-progress run. */
    const fallbackWatched: number[] = [];
    const fallbackStage = realCommands(root, (argv) => {
      if (isWorkflowRunsList(argv)) {
        return (argv[2] ?? '').includes('head_sha=') ? forSha() : forSha(RUNNING);
      }
      return isWorkflowRunLookup(argv) ? runRecord(70, GREEN) : undefined;
    });
    await evidenceStage(stageContext(root, fallbackStage.commands), {
      repository: REPOSITORY,
      watch: async (runId) => {
        fallbackWatched.push(runId);
      },
      sleep: async () => {},
    });
    expect(fallbackWatched).toEqual([70]);

    /* Mid-pagination total_count growth (665 -> 667) restarts from page 1 inside awaitListing without failing. */
    const driftWatched: number[] = [];
    let driftCall = 0;
    const filler = Array.from({ length: 100 }, (_, idx) => ({
      id: 4000 - idx,
      head_sha: 'a'.repeat(40),
      ...GREEN,
    }));
    const driftStage = realCommands(root, (argv) => {
      if (isWorkflowRunsList(argv)) {
        driftCall += 1;
        if (driftCall === 1)
          return { stdout: JSON.stringify({ total_count: 665, workflow_runs: filler }) };
        if (driftCall === 2)
          return {
            stdout: JSON.stringify({
              total_count: 667,
              workflow_runs: filler.slice(0, 65).map((r, i) => ({ ...r, id: 3800 - i })),
            }),
          };
        return forSha(RUNNING);
      }
      return isWorkflowRunLookup(argv) ? runRecord(70, GREEN) : undefined;
    });
    await evidenceStage(stageContext(root, driftStage.commands), {
      repository: REPOSITORY,
      watch: async (runId) => {
        driftWatched.push(runId);
      },
      sleep: async () => {},
    });
    expect(driftWatched).toEqual([70]);
  });

  test('watching uses the declared forge repository, preserves run id on watch failure, and reads that exact run id', async () => {
    const { root, messageFile } = await repository();
    const { sha } = await prepareCandidate(checkoutGit(root), messageFile);
    const forgeRepo = 'declared-org/public-mirror';

    /* Watch runs against the declared forge repository even though checkout origin is local. */
    let listCalls = 0;
    const stage = realCommands(root, (argv) => {
      if (isWorkflowRunsList(argv)) {
        listCalls += 1;
        /* A second list call would return newer queued run 72 — proof that exact run 71 is read instead. */
        return listCalls === 1
          ? ciRuns(sha, { id: 71, ...RUNNING })
          : ciRuns(sha, { id: 72, ...QUEUED }, { id: 71, ...GREEN });
      }
      if (
        argv[0] === 'gh' &&
        argv[1] === 'api' &&
        argv[2] === `repos/${forgeRepo}/actions/runs/71`
      )
        return runRecord(71, GREEN);
      return undefined;
    });
    const ctx = stageContext(root, stage.commands);
    await evidenceStage(ctx, { repository: forgeRepo });
    expect(
      stage.asked.filter(
        (argv) =>
          argv[0] === 'gh' &&
          argv[1] === 'api' &&
          argv[2] === `repos/${forgeRepo}/actions/runs/71`,
      ),
    ).toHaveLength(2);
    expect(listCalls).toBe(1);
    expect(ctx.said.at(-1)).toContain('run 71 proved');

    /* Watch failure carries the watched run id. */
    const failedWatch = realCommands(root, (argv) =>
      isWorkflowRunsList(argv)
        ? ciRuns(sha, { id: 71, ...RUNNING })
        : argv[0] === 'gh' &&
            argv[1] === 'api' &&
            argv[2] === `repos/${forgeRepo}/actions/runs/71`
          ? { exitCode: 1, stderr: 'job failed' }
          : undefined,
    );
    await expect(
      evidenceStage(stageContext(root, failedWatch.commands), { repository: forgeRepo }),
    ).rejects.toThrow('run 71 failed');

    const opaqueWatch = realCommands(root, (argv) =>
      isWorkflowRunsList(argv) ? ciRuns(sha, { id: 71, ...RUNNING }) : undefined,
    );
    await expect(
      evidenceStage(stageContext(root, opaqueWatch.commands), {
        repository: forgeRepo,
        watch: async () => {
          throw new Error('network reset');
        },
      }),
    ).rejects.toThrow('run 71');
  });
});

describe('the commit, the tag and the push', () => {
  /** A repository whose candidate is adopted: HEAD is the release commit, nothing is tagged. */
  async function committed() {
    const world = await repository();
    await prepareCandidate(checkoutGit(world.root), world.messageFile);
    await commitStage(stageContext(world.root, realCommands(world.root).commands), {
      freshness: fresh,
    });
    return world;
  }
  /* The forge's runs are of the release commit, which is HEAD when the tag is asked for. */
  const tagging = (
    root: string,
    states: { status: string; conclusion: string | null }[] = [GREEN],
  ) =>
    realCommands(root, (argv) =>
      isWorkflowRunsList(argv)
        ? ciRuns(requireProcessSync(['git', 'rev-parse', 'HEAD'], root), ...states)
        : undefined,
    );
  const TAG = { repository: REPOSITORY, message: 'StitchDevKit 1.0.1', freshness: fresh };

  test('an edit after the gates is refused, and nothing is committed', async () => {
    const { root, messageFile } = await repository();
    await prepareCandidate(checkoutGit(root), messageFile);
    const head = await git(root, 'rev-parse', 'HEAD');
    await expect(
      commitStage(stageContext(root, realCommands(root).commands), { freshness: stale }),
    ).rejects.toThrow('release-gates-stale: the tree changed after its gates');
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
  });

  test('the proved candidate is committed and tagged, and a second run passes over both', async () => {
    const { root } = await committed();
    const head = await git(root, 'rev-parse', 'HEAD');
    const ctx = stageContext(root, tagging(root).commands);
    await tagStage(ctx, TAG);
    expect(await git(root, 'rev-parse', 'v1.0.1^{commit}')).toBe(head);
    expect(await git(root, 'cat-file', '-t', 'v1.0.1')).toBe('tag');
    await tagStage(ctx, TAG);
    expect(ctx.said.at(-1)).toBe('✓ tag: v1.0.1 already names HEAD');
  });

  /* A stage run by hand is held to the same evidence as the whole release. */
  test('a tag asks for both proofs itself: a stale receipt or a red runner tags nothing', async () => {
    const { root } = await committed();
    await expect(
      tagStage(stageContext(root, tagging(root).commands), { ...TAG, freshness: stale }),
    ).rejects.toThrow('release-gates-stale');
    await expect(
      tagStage(stageContext(root, tagging(root, [RED]).commands), TAG),
    ).rejects.toThrow('release-ci-red');
    await expect(
      tagStage(stageContext(root, tagging(root, []).commands), TAG),
    ).rejects.toThrow('release-ci-evidence-missing');
    await expect(
      tagStage(stageContext(root, tagging(root).commands), {
        ...TAG,
        refusal: async () => 'release-commit-discipline: 1 problem(s)',
      }),
    ).rejects.toThrow('release-commit-discipline: 1 problem(s)');
    expect(await git(root, 'tag', '-l', 'v1.0.1')).toBe('');
  });

  test('a published tag is never moved, and a tag that never left this machine is named as such', async () => {
    const { root } = await committed();
    await git(root, 'tag', '-a', 'v1.0.1', '-m', 'early', 'HEAD^');
    await expect(
      tagStage(stageContext(root, tagging(root).commands), TAG),
    ).rejects.toThrow('release-tag-stale: v1.0.1 names');
    await git(root, 'push', '--quiet', 'origin', 'v1.0.1');
    await expect(
      tagStage(stageContext(root, tagging(root).commands), TAG),
    ).rejects.toThrow('release-tag-moved: v1.0.1 is published');
  });

  test('the branch and the tag leave together, the candidate branches go, and a second push is a no-op', async () => {
    const { root, origin, messageFile } = await repository();
    const ctx = stageContext(root, tagging(root).commands);
    await candidateStage(ctx, { messageFile });
    await commitStage(ctx, { freshness: fresh });
    await tagStage(ctx, TAG);
    const head = await git(root, 'rev-parse', 'HEAD');
    expect(await git(origin, 'for-each-ref', 'refs/heads/release-candidate')).not.toBe(
      '',
    );

    await pushStage(ctx);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(await git(origin, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(head);
    expect(await git(origin, 'for-each-ref', 'refs/heads/release-candidate')).toBe('');
    await pushStage(ctx);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(head);
  });

  /*
   * The tag reached origin and the release stopped; meanwhile the branch on origin moved on. An
   * atomic push of the old commit over it would be refused forever.
   */
  test('a release resumed after origin’s branch moved past it still converges', async () => {
    const { root, origin } = await committed();
    const ctx = stageContext(root, tagging(root).commands);
    await tagStage(ctx, TAG);
    const head = await git(root, 'rev-parse', 'HEAD');
    await git(root, 'push', '--quiet', 'origin', 'main', 'v1.0.1');
    const elsewhere = path.join(path.dirname(root), 'elsewhere');
    await git(path.dirname(root), 'clone', '--quiet', origin, elsewhere);
    await git(elsewhere, 'config', 'user.email', 'other@example.invalid');
    await git(elsewhere, 'config', 'user.name', 'Other');
    await writeFile(path.join(elsewhere, 'later.txt'), 'later\n');
    await git(elsewhere, 'add', 'later.txt');
    await git(elsewhere, 'commit', '-m', 'fix(a): later work');
    await git(elsewhere, 'push', '--quiet', 'origin', 'main');
    const moved = await git(origin, 'rev-parse', 'refs/heads/main');

    await pushStage(ctx);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(moved);
    expect(await git(origin, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(head);
  });
});

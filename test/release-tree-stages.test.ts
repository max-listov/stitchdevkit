import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkoutGit, prepareCandidate } from '../scripts/release/candidate.ts';
import {
  candidateBranch,
  candidateStage,
  ciStage,
  commitStage,
  evidenceStage,
  gatesStage,
  pushStage,
  tagStage,
} from '../scripts/release/tree-stages.ts';
import { git } from './fixtures/git.ts';
import {
  answeredCommands,
  realCommands,
  releaseRepository,
  type StageAnswer,
  stageContext,
  startsWith,
} from './fixtures/release-stage-world.ts';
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
  ...runs: { status: string; conclusion: string | null }[]
): StageAnswer => ({
  stdout: JSON.stringify(runs.map((run, index) => ({ databaseId: 70 + index, ...run }))),
});
const GREEN = { status: 'completed', conclusion: 'success' };
const RED = { status: 'completed', conclusion: 'failure' };
const RUNNING = { status: 'in_progress', conclusion: null };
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

  test('the clean runner is started on the candidate branch and not waited for', async () => {
    const { root, messageFile } = await repository();
    const candidate = await prepareCandidate(checkoutGit(root), messageFile);
    const stage = realCommands(root, (argv) =>
      startsWith(argv, 'gh', 'run', 'list')
        ? ciRuns()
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
    expect(stage.asked.some((argv) => startsWith(argv, 'gh', 'run', 'watch'))).toBe(
      false,
    );
    expect(ctx.said.at(-1)).toContain('run 91 checks');
    expect(stage.asked.find((argv) => startsWith(argv, 'gh', 'run', 'list'))).toContain(
      candidate.sha,
    );
  });

  test('a run of this commit that is green or going is kept, and a red one is started again', async () => {
    const { root, messageFile } = await repository();
    await prepareCandidate(checkoutGit(root), messageFile);
    const cases: readonly (readonly [typeof GREEN | typeof RUNNING, boolean])[] = [
      [GREEN, false],
      [RUNNING, false],
      [RED, true],
    ];
    for (const [existing, dispatched] of cases) {
      const stage = realCommands(root, (argv) =>
        startsWith(argv, 'gh', 'run', 'list')
          ? ciRuns(existing)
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
    expect(ran.asked).toEqual([['bun', 'run', 'gates']]);
    expect(ctx.said[0]).toContain('1 file modified since last full gate');
  });

  test('red gates stop the release, and so do green gates of a tree that changed under them', async () => {
    const red = answeredCommands((argv) =>
      argv[2] === 'gates' ? { exitCode: 1 } : undefined,
    );
    await expect(
      gatesStage(stageContext('/checkout', red.commands), stale),
    ).rejects.toThrow('release-gates-red: bun run gates exited 1');
    const moved = answeredCommands(() => undefined);
    await expect(
      gatesStage(stageContext('/checkout', moved.commands), stale),
    ).rejects.toThrow('release-gates-unrecorded');
  });

  test('the release waits for the clean runner and goes on only on green', async () => {
    const { root, messageFile } = await repository();
    await prepareCandidate(checkoutGit(root), messageFile);
    const evidence = async (runs: StageAnswer[], watched: number[] = []) => {
      const answers = [...runs];
      const stage = realCommands(root, (argv) =>
        startsWith(argv, 'gh', 'run', 'list') ? (answers.shift() ?? ciRuns()) : undefined,
      );
      await evidenceStage(stageContext(root, stage.commands), {
        repository: REPOSITORY,
        watch: async (runId) => {
          watched.push(runId);
        },
      });
      return watched;
    };
    expect(await evidence([ciRuns(GREEN)])).toEqual([]);
    expect(await evidence([ciRuns(RUNNING), ciRuns(GREEN)])).toEqual([70]);
    await expect(evidence([ciRuns()])).rejects.toThrow('release-ci-evidence-missing');
    await expect(evidence([ciRuns(RED)])).rejects.toThrow('release-ci-red');
    await expect(evidence([ciRuns(RUNNING), ciRuns(RED)])).rejects.toThrow(
      'release-ci-red: ci.yml run 70',
    );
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
  const tagging = (root: string, runs: StageAnswer = ciRuns(GREEN)) =>
    realCommands(root, (argv) =>
      startsWith(argv, 'gh', 'run', 'list') ? runs : undefined,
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
      tagStage(stageContext(root, tagging(root, ciRuns(RED)).commands), TAG),
    ).rejects.toThrow('release-ci-red');
    await expect(
      tagStage(stageContext(root, tagging(root, ciRuns()).commands), TAG),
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

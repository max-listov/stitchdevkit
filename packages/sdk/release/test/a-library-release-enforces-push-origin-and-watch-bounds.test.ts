import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  answeredCommands,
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
import { runLibraryStage } from '../src/library/release.ts';
import {
  ARCHIVES,
  checkout,
  manifests,
  VERSION,
} from './fixtures/library-declaration.ts';
import {
  pushProofDeclaration,
  verifiedNpmEntries,
  workflowRunsJson,
} from './library-release-bounds-harness.ts';

const tempRoot = temporaryRoots();

describe('push-triggered workflow proofs and artifact downloads enforce event=push, branch and conclusion=success', () => {
  test('workflowRunSettleStage and tagStage reject pull_request, workflow_dispatch and schedule runs on the same SHA', async () => {
    const world = await releaseRepository(await tempRoot('library-event-filter-'));
    await manifests(world.root);
    const prepared = await prepareCandidate(checkoutGit(world.root), world.messageFile);
    const decl = pushProofDeclaration();
    const expectedBranch = candidateBranch(VERSION, prepared.sha, 'release/');

    for (const nonPushEvent of ['pull_request', 'workflow_dispatch', 'schedule']) {
      const stage = realCommands(world.root, (argv) => {
        if (
          startsWith(argv, 'gh', 'api') &&
          (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs')
        ) {
          /* Even if the forge ignores the query param and returns a green non-push run, client-side filtering must refuse it. */
          return {
            stdout: workflowRunsJson([
              {
                id: 301,
                head_sha: prepared.sha,
                head_branch: expectedBranch,
                event: nonPushEvent,
                status: 'completed',
                conclusion: 'success',
              },
            ]),
          };
        }
        return undefined;
      });
      await expect(
        runLibraryStage(
          decl,
          stageContext(world.root, stage.commands, VERSION),
          'exact-sha-ci',
          { sleep: async () => {} },
        ),
      ).rejects.toThrow('release-ci-evidence-missing');
      const queries = stage.asked
        .filter(
          (argv) =>
            startsWith(argv, 'gh', 'api') &&
            (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs'),
        )
        .map((argv) => argv[2] ?? '');
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.every((url) => url.includes('event=push'))).toBe(true);
    }

    /* Adopt candidate so tagStage runs on HEAD = prepared.sha. */
    await runLibraryStage(
      decl,
      stageContext(world.root, realCommands(world.root).commands, VERSION),
      'commit',
    );
    const tagWrongEvent = realCommands(world.root, (argv) =>
      startsWith(argv, 'gh', 'api') &&
      (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs')
        ? {
            stdout: workflowRunsJson([
              {
                id: 401,
                head_sha: prepared.sha,
                head_branch: expectedBranch,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'success',
              },
              {
                id: 402,
                head_sha: prepared.sha,
                head_branch: expectedBranch,
                event: 'workflow_dispatch',
                status: 'completed',
                conclusion: 'success',
              },
              {
                id: 403,
                head_sha: prepared.sha,
                head_branch: 'main',
                event: 'push',
                status: 'completed',
                conclusion: 'success',
              },
            ]),
          }
        : undefined,
    );
    await expect(
      runLibraryStage(
        decl,
        stageContext(world.root, tagWrongEvent.commands, VERSION),
        'tag',
      ),
    ).rejects.toThrow('release-ci-evidence-missing');
    expect(await git(world.root, 'tag', '-l', 'v1.2.0')).toBe('');

    /* Positive control: matching push run on the candidate branch satisfies both settle and tag. */
    const tagMatchingPush = realCommands(world.root, (argv) =>
      startsWith(argv, 'gh', 'api') &&
      (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs')
        ? {
            stdout: workflowRunsJson([
              {
                id: 404,
                head_sha: prepared.sha,
                head_branch: expectedBranch,
                event: 'workflow_dispatch',
                status: 'completed',
                conclusion: 'failure',
              },
              {
                id: 405,
                head_sha: prepared.sha,
                head_branch: expectedBranch,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
              },
            ]),
          }
        : undefined,
    );
    await runLibraryStage(
      decl,
      stageContext(world.root, tagMatchingPush.commands, VERSION),
      'tag',
    );
    expect(await git(world.root, 'rev-parse', 'v1.2.0^{commit}')).toBe(prepared.sha);
  });

  test('downloadArchives refuses non-push and failed runs and selects only a completed success push run', async () => {
    const root = await checkout();
    const sha = 'e'.repeat(40);
    const decl = pushProofDeclaration();
    const expectedBranch = candidateBranch(VERSION, sha, 'release/');

    /* Negative control: only workflow_dispatch/pull_request/failed-push runs exist -> refuses before gh run download. */
    const rejected = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs')
      ) {
        return {
          stdout: workflowRunsJson([
            {
              id: 501,
              head_sha: sha,
              head_branch: expectedBranch,
              event: 'workflow_dispatch',
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 502,
              head_sha: sha,
              head_branch: expectedBranch,
              event: 'schedule',
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 503,
              head_sha: sha,
              head_branch: expectedBranch,
              event: 'push',
              status: 'completed',
              conclusion: 'failure',
            },
          ]),
        };
      }
      return undefined;
    });
    await expect(
      runLibraryStage(decl, stageContext(root, rejected.commands, VERSION), 'verify', {
        verifyNpm: async () => [],
      }),
    ).rejects.toThrow('release-npm-run-missing: no successful push ci.yml run');
    expect(rejected.asked.some((argv) => startsWith(argv, 'gh', 'run', 'download'))).toBe(
      false,
    );
    const listUrl = rejected.asked.find((argv) => startsWith(argv, 'gh', 'api'))?.[2];
    expect(listUrl).toContain('event=push');

    /* Positive control: skips a newer failed push run and downloads from the completed success push run. */
    const downloadedRuns: string[] = [];
    const accepted = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs')
      ) {
        return {
          stdout: workflowRunsJson([
            {
              id: 601,
              head_sha: sha,
              head_branch: expectedBranch,
              event: 'push',
              status: 'completed',
              conclusion: 'failure',
            },
            {
              id: 602,
              head_sha: sha,
              head_branch: expectedBranch,
              event: 'pull_request',
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 603,
              head_sha: sha,
              head_branch: expectedBranch,
              event: 'push',
              status: 'completed',
              conclusion: 'success',
            },
          ]),
        };
      }
      if (startsWith(argv, 'gh', 'run', 'download')) {
        downloadedRuns.push(argv[3] ?? '');
        const dir = argv[argv.indexOf('--dir') + 1] ?? '';
        mkdirSync(dir, { recursive: true });
        for (const name of ARCHIVES) writeFileSync(path.join(dir, name), name);
      }
      return undefined;
    });
    await runLibraryStage(
      decl,
      stageContext(root, accepted.commands, VERSION),
      'verify',
      {
        verifyNpm: async (input) =>
          verifiedNpmEntries(input, '.github/workflows/release.yml', sha),
      },
    );
    expect(downloadedRuns).toEqual(['603', '603']);
  });
});

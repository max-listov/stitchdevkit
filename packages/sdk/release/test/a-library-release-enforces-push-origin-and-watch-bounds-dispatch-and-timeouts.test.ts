import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  answeredCommands,
  realCommands,
  releaseRepository,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { MAX_COMMAND_TIMEOUT_MS } from '../../src/command.ts';
import {
  candidateBranch,
  checkoutGit,
  prepareCandidate,
} from '../src/library/candidate.ts';
import { libraryDeclarationRefusal } from '../src/library/contract.ts';
import { runLibraryStage } from '../src/library/release.ts';
import {
  findWorkflowRun,
  WORKFLOW_WATCH_TIMEOUT_MS,
} from '../src/transports/workflow-run.ts';
import {
  ARCHIVES,
  checkout,
  manifests,
  REPOSITORY,
  VERSION,
} from './fixtures/library-declaration.ts';
import {
  captureWithOptions,
  pushProofDeclaration,
  verifiedNpmEntries,
  workflowRunsJson,
} from './library-release-bounds-harness.ts';

const tempRoot = temporaryRoots();

describe('workflow dispatch event inheritance and watch timeout bounds', () => {
  test('findWorkflowRun fails closed on missing event; downloadArchives inherits workflow_dispatch from dispatched proof or npm dispatch; startWorkflowRun passes proof.event', async () => {
    const sha = 'd'.repeat(40);
    /* Missing event field in workflow_runs must NOT match an explicit event filter. */
    expect(
      await findWorkflowRun({
        repository: REPOSITORY,
        workflow: 'ci.yml',
        sha,
        event: 'push',
        cwd: '/checkout',
        execute: async () => ({
          exitCode: 0,
          stdout: workflowRunsJson([
            { id: 999, head_sha: sha, status: 'completed', conclusion: 'success' },
          ]),
          stderr: '',
        }),
      }),
    ).toBeNull();

    /* Dispatched CI proof (start: 'ci') + workflow-artifact built by ci.yml requires workflow_dispatch, rejecting push. */
    const root = await checkout();
    const expectedBranch = candidateBranch(VERSION, sha, 'release/');
    const dispatchedProofDecl = pushProofDeclaration({
      proofs: [
        { kind: 'workflow-run', workflow: 'ci.yml', start: 'ci', settle: 'evidence' },
      ],
    });
    const wrongPushOnly = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/workflows/ci.yml/'))
        return {
          stdout: workflowRunsJson([
            {
              id: 610,
              head_sha: sha,
              head_branch: expectedBranch,
              event: 'push',
              status: 'completed',
              conclusion: 'success',
            },
          ]),
        };
      return undefined;
    });
    await expect(
      runLibraryStage(
        dispatchedProofDecl,
        stageContext(root, wrongPushOnly.commands, VERSION),
        'verify',
        { verifyNpm: async () => [] },
      ),
    ).rejects.toThrow('release-npm-run-missing: no successful workflow_dispatch ci.yml');

    /* npm.kind === 'dispatch' with workflow-artifact built by npm workflow selects workflow_dispatch and propagates watchTimeoutMs. */
    const dispatchedNpmDecl = pushProofDeclaration({
      assets: {
        builtOn: 'workflow',
        signer: { kind: 'none' },
        archives: { kind: 'workflow-artifact', name: 'packages' },
      },
      npm: {
        kind: 'dispatch',
        workflow: 'publish.yml',
        watchTimeoutMs: 5_100_000,
        inputs: ({ tag }) => ({ tag }),
      },
    });
    const npmDispatchCap = captureWithOptions((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'workflow', 'run'))
        return { stdout: `https://github.com/${REPOSITORY}/actions/runs/620` };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').endsWith('/actions/runs/620'))
        return {
          stdout: JSON.stringify({ id: 620, status: 'completed', conclusion: 'success' }),
        };
      return undefined;
    });
    await runLibraryStage(
      dispatchedNpmDecl,
      stageContext(root, npmDispatchCap.commands, VERSION),
      'npm',
      { published: async () => false },
    );
    const dispatchWatches = npmDispatchCap.calls.filter(
      (call) =>
        startsWith(call.argv, 'gh', 'api') &&
        (call.argv[2] ?? '').endsWith('/actions/runs/620'),
    );
    expect(dispatchWatches).toHaveLength(2);
    expect(dispatchWatches.every((call) => call.timeoutMs === 60_000)).toBe(true);

    /* Dispatched npm watch enforces its exact 5_100_000 ms budget via fake clock (including time spent inside execute). */
    let dispatchClock = 1_700_000_000_000;
    let dispatchPolls = 0;
    const stalledDispatchCap = captureWithOptions((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'workflow', 'run'))
        return { stdout: `https://github.com/${REPOSITORY}/actions/runs/620` };
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').endsWith('/actions/runs/620')
      ) {
        dispatchPolls += 1;
        dispatchClock += 1_000;
        return {
          stdout: JSON.stringify({ id: 620, status: 'in_progress', conclusion: null }),
        };
      }
      return undefined;
    });
    await expect(
      runLibraryStage(
        dispatchedNpmDecl,
        stageContext(root, stalledDispatchCap.commands, VERSION),
        'npm',
        {
          published: async () => false,
          now: () => dispatchClock,
          sleep: async (ms) => {
            dispatchClock += ms;
          },
        },
      ),
    ).rejects.toThrow(`timed out for run 620 in ${REPOSITORY} after 5100000 ms`);
    expect(dispatchClock - 1_700_000_000_000).toBe(5_100_000);
    expect(dispatchPolls).toBeLessThan(510);

    const downloadedDispatchRuns: string[] = [];
    const npmVerifyStage = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/workflows/publish.yml/')
      )
        return {
          stdout: workflowRunsJson([
            {
              id: 621,
              head_sha: sha,
              head_branch: 'v1.2.0',
              event: 'push',
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 622,
              head_sha: sha,
              head_branch: 'v1.2.0',
              event: 'workflow_dispatch',
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 623,
              head_sha: sha,
              head_branch: 'tools-v0.4.0',
              event: 'workflow_dispatch',
              status: 'completed',
              conclusion: 'success',
            },
          ]),
        };
      if (startsWith(argv, 'gh', 'run', 'download')) {
        downloadedDispatchRuns.push(argv[3] ?? '');
        const dir = argv[argv.indexOf('--dir') + 1] ?? '';
        mkdirSync(dir, { recursive: true });
        for (const name of ARCHIVES) writeFileSync(path.join(dir, name), name);
      }
      return undefined;
    });
    await runLibraryStage(
      dispatchedNpmDecl,
      stageContext(root, npmVerifyStage.commands, VERSION),
      'verify',
      {
        verifyNpm: async (input) =>
          verifiedNpmEntries(input, '.github/workflows/publish.yml', sha),
      },
    );
    expect(downloadedDispatchRuns).toEqual(['622', '623']);

    /* startWorkflowRun filters existing runs by explicit proof.event. */
    const startWorld = await releaseRepository(await tempRoot('library-start-event-'));
    await manifests(startWorld.root);
    const startPrepared = await prepareCandidate(
      checkoutGit(startWorld.root),
      startWorld.messageFile,
    );
    const startDecl = pushProofDeclaration({
      proofs: [
        {
          kind: 'workflow-run',
          workflow: 'ci.yml',
          start: 'ci',
          settle: 'evidence',
          event: 'workflow_dispatch',
        },
      ],
    });
    const startStage = realCommands(startWorld.root, (argv) => {
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/workflows/ci.yml/'))
        return {
          stdout: workflowRunsJson([
            {
              id: 630,
              head_sha: startPrepared.sha,
              event: 'push',
              status: 'completed',
              conclusion: 'success',
            },
          ]),
        };
      if (startsWith(argv, 'gh', 'workflow', 'run'))
        return { stdout: `https://github.com/${REPOSITORY}/actions/runs/631` };
      return undefined;
    });
    await runLibraryStage(
      startDecl,
      stageContext(startWorld.root, startStage.commands, VERSION),
      'ci',
    );
    const startList = startStage.asked.find((argv) => startsWith(argv, 'gh', 'api'))?.[2];
    expect(startList).toContain('event=workflow_dispatch');
    expect(
      startStage.asked.some((argv) => startsWith(argv, 'gh', 'workflow', 'run')),
    ).toBe(true);
  });

  test('default watch timeout covers >= 80 minutes and declaration overrides propagate to proof and npm watches', async () => {
    expect(WORKFLOW_WATCH_TIMEOUT_MS).toBeGreaterThanOrEqual(80 * 60_000);
    expect(WORKFLOW_WATCH_TIMEOUT_MS).toBe(90 * 60_000);

    const world = await releaseRepository(await tempRoot('library-watch-timeout-'));
    await manifests(world.root);
    const prepared = await prepareCandidate(checkoutGit(world.root), world.messageFile);
    const branch = candidateBranch(VERSION, prepared.sha, 'release/');
    const decl = pushProofDeclaration({
      proofs: [
        {
          kind: 'workflow-run',
          workflow: 'ci.yml',
          settle: 'exact-sha-ci',
          watchTimeoutMs: 5_400_000,
        },
      ],
      npm: { kind: 'tag-push', workflow: 'release.yml', watchTimeoutMs: 6_000_000 },
    });

    const makeProofCommands = (
      status: 'completed' | 'in_progress',
      onPoll?: () => void,
    ) =>
      captureWithOptions((argv) => {
        if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/workflows/'))
          return {
            stdout: workflowRunsJson([
              {
                id: 710,
                head_sha: prepared.sha,
                head_branch: branch,
                event: 'push',
                status: 'in_progress',
                conclusion: null,
                run_attempt: 1,
              },
            ]),
          };
        if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').endsWith('/runs/710')) {
          onPoll?.();
          return {
            stdout: JSON.stringify({
              id: 710,
              status,
              conclusion: status === 'completed' ? 'success' : null,
              run_attempt: 1,
            }),
          };
        }
        return undefined;
      });
    const proofCommands = makeProofCommands('completed');
    await runLibraryStage(
      decl,
      stageContext(world.root, proofCommands.commands, VERSION),
      'exact-sha-ci',
      { now: () => 1_700_000_000_000 },
    );
    const proofWatch = proofCommands.calls.find(
      (call) =>
        startsWith(call.argv, 'gh', 'api') &&
        (call.argv[2] ?? '').endsWith('/runs/710') &&
        call.timeoutMs !== undefined,
    );
    expect(proofWatch?.timeoutMs).toBe(60_000);

    let proofClock = 1_700_000_000_000;
    let proofPolls = 0;
    const stalledProof = makeProofCommands('in_progress', () => {
      proofPolls += 1;
      proofClock += 1_000;
    });
    await expect(
      runLibraryStage(
        decl,
        stageContext(world.root, stalledProof.commands, VERSION),
        'exact-sha-ci',
        {
          now: () => proofClock,
          sleep: async (ms) => {
            proofClock += ms;
          },
        },
      ),
    ).rejects.toThrow(`timed out for run 710 in ${REPOSITORY} after 5400000 ms`);
    expect(proofClock - 1_700_000_000_000).toBe(5_400_000);
    expect(proofPolls).toBeLessThan(540);

    /* npm tag-push stage propagates npm.watchTimeoutMs. */
    const npmRoot = await checkout();
    const sha = 'f'.repeat(40);
    const makeNpmCommands = (status: 'completed' | 'in_progress') =>
      captureWithOptions((argv) => {
        if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
        if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/workflows/'))
          return {
            stdout: workflowRunsJson([
              {
                id: 720,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'in_progress',
                conclusion: null,
              },
              {
                id: 721,
                head_sha: sha,
                head_branch: 'tools-v0.4.0',
                event: 'push',
                status: 'in_progress',
                conclusion: null,
              },
            ]),
          };
        if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/runs/')) {
          const id = Number((argv[2] ?? '').split('/').at(-1));
          return {
            stdout: JSON.stringify({
              id,
              status,
              conclusion: status === 'completed' ? 'success' : null,
            }),
          };
        }
        return undefined;
      });
    const npmCommands = makeNpmCommands('completed');
    await runLibraryStage(
      decl,
      stageContext(npmRoot, npmCommands.commands, VERSION),
      'npm',
      { published: async () => false, now: () => 1_700_000_000_000 },
    );
    const npmWatches = npmCommands.calls.filter(
      (call) =>
        startsWith(call.argv, 'gh', 'api') &&
        (call.argv[2] ?? '').includes('/actions/runs/') &&
        call.timeoutMs !== undefined,
    );
    expect(npmWatches).toHaveLength(2);
    expect(npmWatches.every((call) => call.timeoutMs === 60_000)).toBe(true);

    let npmClock = 1_700_000_000_000;
    await expect(
      runLibraryStage(
        decl,
        stageContext(npmRoot, makeNpmCommands('in_progress').commands, VERSION),
        'npm',
        {
          published: async () => false,
          now: () => npmClock,
          sleep: async (ms) => {
            npmClock += ms;
          },
        },
      ),
    ).rejects.toThrow(`timed out for run 720 in ${REPOSITORY} after 6000000 ms`);
    expect(npmClock - 1_700_000_000_000).toBe(6_000_000);

    /* Invalid repositories, out-of-range timeouts and blank/padded event names are refused by libraryDeclarationRefusal. */
    expect(
      libraryDeclarationRefusal(
        pushProofDeclaration({ forge: { repository: 'https://github.com/owner/repo' } }),
      ),
    ).toStartWith('library-repository-invalid');
    expect(
      libraryDeclarationRefusal(
        pushProofDeclaration({ forge: { repository: 'owner/..' } }),
      ),
    ).toStartWith('library-repository-invalid');
    expect(
      libraryDeclarationRefusal(pushProofDeclaration({ pushTimeoutMs: 0 })),
    ).toStartWith('library-timeout-invalid: pushTimeoutMs');
    expect(
      libraryDeclarationRefusal(
        pushProofDeclaration({ pushTimeoutMs: MAX_COMMAND_TIMEOUT_MS + 1 }),
      ),
    ).toStartWith('library-timeout-invalid: pushTimeoutMs');
    expect(
      libraryDeclarationRefusal(
        pushProofDeclaration({
          npm: { kind: 'tag-push', workflow: 'release.yml', watchTimeoutMs: -5 },
        }),
      ),
    ).toStartWith('library-timeout-invalid: npm.watchTimeoutMs');
    expect(
      libraryDeclarationRefusal(
        pushProofDeclaration({
          proofs: [
            {
              kind: 'workflow-run',
              workflow: 'ci.yml',
              settle: 'exact-sha-ci',
              retryWaitMs: 1.5,
            },
          ],
        }),
      ),
    ).toStartWith('library-timeout-invalid: proofs[exact-sha-ci].retryWaitMs');
    expect(
      libraryDeclarationRefusal(
        pushProofDeclaration({
          proofs: [
            {
              kind: 'workflow-run',
              workflow: 'ci.yml',
              settle: 'exact-sha-ci',
              event: '   ',
            },
          ],
        }),
      ),
    ).toStartWith('library-event-invalid');
    expect(
      libraryDeclarationRefusal(
        pushProofDeclaration({
          proofs: [
            {
              kind: 'workflow-run',
              workflow: 'ci.yml',
              settle: 'exact-sha-ci',
              event: ' push ',
            },
          ],
        }),
      ),
    ).toStartWith('library-event-invalid');
  });
});

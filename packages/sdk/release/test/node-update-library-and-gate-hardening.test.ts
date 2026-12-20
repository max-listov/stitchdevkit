import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type CliBuildManifest, type CliTrustRoot, signCliManifest } from 'stitchkit/cli';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseArtifactChannel } from '../src/artifact-channel/contract.ts';
import { runArtifactPublicationGate } from '../src/artifact-channel/gate.ts';
import { candidateBranch } from '../src/library/candidate.ts';
import type { ReleaseContext } from '../src/library/commands.ts';
import type { LibraryReleaseDeclaration } from '../src/library/contract.ts';
import {
  registryHasVersion,
  waitForAcceptedRegistryArchives,
} from '../src/library/npm-registry-wait.ts';
import { runLibraryStage } from '../src/library/release.ts';
import { tagStage } from '../src/library/tree-stages.ts';
import { nodeSurfaceApply } from '../src/node/update/apply.ts';
import { NodeUpdateInstallFailed } from '../src/node/update/install-terminal.ts';
import type { NodeLoadSnapshot } from '../src/node/update/load-budget.ts';
import {
  applyCandidateWithLoadRetry,
  type NodeUpdateLoadRetryFailureNotice,
  recordLoadRetryAttemptFailure,
} from '../src/node/update/load-retry.ts';
import {
  inferScheduledNextRunAt,
  nextCalendarUpdateAt,
  nextCalendarUpdateAtUtc,
} from '../src/node/update/scheduler-schedule.ts';
import { DEFAULT_NPM_REGISTRY, NpmPublicationError } from '../src/npm/contracts.ts';
import { VERSION_DOC_MAX_BYTES } from '../src/npm/registry-http.ts';

const tempRoot = temporaryRoots();

const SATURATED_LOAD: NodeLoadSnapshot = {
  load1: 12,
  load5: 10,
  load15: 8,
  cpus: 4,
  loadPerCpu: 3,
};

const TEST_KEYS = (() => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'hardening-gate-key';
  return {
    keyId,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    trust: {
      keys: {
        [keyId]: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    } satisfies CliTrustRoot,
  };
})();

function signedManifest(overrides: Partial<CliBuildManifest>): CliBuildManifest {
  const base: CliBuildManifest = {
    name: 'example-cli',
    version: '1.0.0',
    commit: '1'.repeat(40),
    builtAt: '2026-12-03T00:00:00.000Z',
    assets: [
      {
        platform: 'darwin',
        arch: 'arm64',
        url: 'https://api.example.com/cli/channels/stable/example-cli-darwin-arm64.gz',
        compression: 'gzip',
        size: 1024,
        sha256: '0'.repeat(64),
      },
    ],
    ...overrides,
  };
  return {
    ...base,
    signature: signCliManifest(base, {
      keyId: TEST_KEYS.keyId,
      privateKey: TEST_KEYS.privateKeyPem,
    }),
  };
}

async function writeFakeRuntime(
  root: string,
  options: { installExitCode: number; omitEntrypoint?: boolean },
): Promise<string> {
  const runtimePath = path.join(root, 'fake-runtime.sh');
  const pkgJson = options.omitEntrypoint
    ? JSON.stringify({ name: 'stitchdevkit', entrypoints: {} })
    : JSON.stringify({
        name: 'stitchdevkit',
        entrypoints: { 'apps-install': 'install.js' },
      });
  const script = [
    '#!/bin/sh',
    'if [ "$1" = "add" ]; then',
    '  mkdir -p node_modules/stitchdevkit',
    `  printf '%s\\n' '${pkgJson}' > node_modules/stitchdevkit/package.json`,
    '  printf "" > node_modules/stitchdevkit/install.js',
    '  exit 0',
    'fi',
    `exit ${options.installExitCode}`,
    '',
  ].join('\n');
  await writeFile(runtimePath, script, 'utf8');
  await chmod(runtimePath, 0o755);
  return runtimePath;
}

describe('nodeSurfaceApply install stage completion lifecycle', () => {
  test('emits install:completed exactly once on success, once on installer throw, and once when authority write throws', async () => {
    const root = await tempRoot('node-apply-stage-');

    /* Positive control: success emits install:completed once (never twice). */
    await mkdir(path.join(root, 'ok'), { recursive: true });
    const okRuntime = await writeFakeRuntime(path.join(root, 'ok'), {
      installExitCode: 0,
    });
    const okStages: string[] = [];
    const okResult = await nodeSurfaceApply(okRuntime)({
      version: '1.0.0',
      suiteRoot: path.join(root, 'suite'),
      scratchRoot: path.join(root, 'scratch-ok'),
      targetRoot: path.join(root, 'target-ok'),
      onStage: (stage, state) => okStages.push(`${stage}:${state}`),
    });
    expect(okResult.ok).toBe(true);
    expect(okStages).toEqual([
      'compile:started',
      'compile:completed',
      'install:started',
      'install:completed',
    ]);

    /* Negative control 1: installer non-zero exit still emits install:completed once. */
    await mkdir(path.join(root, 'fail-install'), { recursive: true });
    const failRuntime = await writeFakeRuntime(path.join(root, 'fail-install'), {
      installExitCode: 1,
    });
    const failStages: string[] = [];
    await expect(
      nodeSurfaceApply(failRuntime)({
        version: '1.0.0',
        suiteRoot: path.join(root, 'suite'),
        scratchRoot: path.join(root, 'scratch-fail'),
        targetRoot: path.join(root, 'target-fail'),
        onStage: (stage, state) => failStages.push(`${stage}:${state}`),
      }),
    ).rejects.toThrow();
    expect(failStages).toEqual([
      'compile:started',
      'compile:completed',
      'install:started',
      'install:completed',
    ]);

    /* Negative control 2: throwing during writeFileAtomic(authorityFile) still emits install:completed once. */
    const authorityScratch = path.join(root, 'scratch-authority-fail');
    const authorityStages: string[] = [];
    await expect(
      nodeSurfaceApply(okRuntime)({
        version: '1.0.0',
        suiteRoot: path.join(root, 'suite'),
        scratchRoot: authorityScratch,
        targetRoot: path.join(root, 'target-authority-fail'),
        authority: {
          version: '1.0.0',
          revision: 1,
          releaseDigest: 'a'.repeat(64),
        },
        beforeSwitch: async () => {
          /* Block writeFileAtomic(expected-authority.json) by placing a directory at its target path. */
          await mkdir(path.join(authorityScratch, 'expected-authority.json'), {
            recursive: true,
          });
        },
        onStage: (stage, state) => authorityStages.push(`${stage}:${state}`),
      }),
    ).rejects.toThrow();
    expect(authorityStages).toEqual([
      'compile:started',
      'compile:completed',
      'install:started',
      'install:completed',
    ]);
  });

  test('honors explicit archivePath over <suiteRoot>/stitchdevkit-<version>.tgz and preserves bun add stderr in cause', async () => {
    const root = await tempRoot('node-apply-archive-path-');
    const recordedArg = path.join(root, 'add-arg.txt');
    const customArchive = path.join(
      root,
      'custom',
      'stitchdevkit-1.0.0-dev.abcdef012345.tgz',
    );
    const runtimeOk = path.join(root, 'runtime-ok.sh');
    await writeFile(
      runtimeOk,
      [
        '#!/bin/sh',
        'if [ "$1" = "add" ]; then',
        `  printf '%s' "$2" > ${JSON.stringify(recordedArg)}`,
        '  mkdir -p node_modules/stitchdevkit',
        `  printf '%s\\n' '{"name":"stitchdevkit","entrypoints":{"apps-install":"install.js"}}' > node_modules/stitchdevkit/package.json`,
        '  printf "" > node_modules/stitchdevkit/install.js',
        '  exit 0',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(runtimeOk, 0o755);

    const applied = await nodeSurfaceApply(runtimeOk)({
      version: '1.0.0',
      suiteRoot: path.join(root, 'unused-suite'),
      archivePath: customArchive,
      scratchRoot: path.join(root, 'scratch-ok'),
      targetRoot: path.join(root, 'target-ok'),
    });
    expect(applied.ok).toBe(true);
    expect(await readFile(recordedArg, 'utf8')).toBe(customArchive);

    const runtimeFail = path.join(root, 'runtime-fail.sh');
    await writeFile(
      runtimeFail,
      [
        '#!/bin/sh',
        'if [ "$1" = "add" ]; then',
        '  printf "error: FileNotFound: %s\\n" "$2" >&2',
        '  exit 1',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(runtimeFail, 0o755);

    let caught: unknown;
    try {
      await nodeSurfaceApply(runtimeFail)({
        version: '1.0.0',
        suiteRoot: path.join(root, 'unused-suite'),
        archivePath: customArchive,
        scratchRoot: path.join(root, 'scratch-fail'),
        targetRoot: path.join(root, 'target-fail'),
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error('Expected NodeUpdateRefusal Error');
    }
    expect(caught.message).toBe('node-update-candidate-package-failed');
    if (!(caught.cause instanceof Error)) {
      throw new Error('Expected Error cause on candidate-package-failed');
    }
    expect(caught.cause.message).toContain(`FileNotFound: ${customArchive}`);
  });
});

describe('applyCandidateWithLoadRetry stop reasons and abort propagation', () => {
  test('propagates caller abort via throwIfAborted and logs distinct stopReason messages', async () => {
    const root = await tempRoot('load-retry-stop-');
    const timeoutError = () =>
      new NodeUpdateInstallFailed('not-run', new Error('timed out'), 'timeout');

    /* Case 1: caller signal aborted during timed-out attempt under load -> throws abort reason, not timeout-under-load. */
    const abortController = new AbortController();
    const abortReason = new Error('caller-cancelled-update');
    const abortNotices: NodeUpdateLoadRetryFailureNotice[] = [];
    const abortLogs: string[] = [];
    await expect(
      applyCandidateWithLoadRetry({
        apply: async () => {
          abortController.abort(abortReason);
          throw timeoutError();
        },
        applyInput: {
          version: '2.0.0',
          suiteRoot: '/tmp/suite',
          targetRoot: '/tmp/target',
          signal: abortController.signal,
        },
        scratchRoot: path.join(root, 'abort-scratch'),
        beforeSwitch: async () => {},
        options: {
          maxAttempts: 3,
          windowMs: 900_000,
          baseDelayMs: 15_000,
          sampleLoad: () => SATURATED_LOAD,
          sleep: async () => {},
        },
        onAttemptFailure: async (notice) => {
          abortNotices.push(notice);
          await recordLoadRetryAttemptFailure({
            notice,
            stateRoot: path.join(root, 'state-abort'),
            operationId: 'op-abort',
            fromVersion: '1.0.0',
            targetVersion: '2.0.0',
            onError: (err) =>
              abortLogs.push(err instanceof Error ? err.message : String(err)),
          });
        },
      }),
    ).rejects.toBe(abortReason);
    expect(abortNotices).toHaveLength(1);
    expect(abortNotices[0]?.stopReason).toBe('aborted');
    expect(abortNotices[0]?.willRetry).toBe(false);
    expect(abortLogs[0]).toContain('aborted by caller');
    expect(abortLogs[0]).not.toContain('no retry window remaining');

    /* Case 2: attempts exhausted (maxAttempts: 1) -> keeps timeout-under-load error and logs attempts exhausted. */
    const exhaustedNotices: NodeUpdateLoadRetryFailureNotice[] = [];
    const exhaustedLogs: string[] = [];
    await expect(
      applyCandidateWithLoadRetry({
        apply: async () => {
          throw timeoutError();
        },
        applyInput: {
          version: '2.0.0',
          suiteRoot: '/tmp/suite',
          targetRoot: '/tmp/target',
        },
        scratchRoot: path.join(root, 'attempts-scratch'),
        beforeSwitch: async () => {},
        options: {
          maxAttempts: 1,
          windowMs: 900_000,
          baseDelayMs: 15_000,
          sampleLoad: () => SATURATED_LOAD,
          sleep: async () => {},
        },
        onAttemptFailure: async (notice) => {
          exhaustedNotices.push(notice);
          await recordLoadRetryAttemptFailure({
            notice,
            stateRoot: path.join(root, 'state-attempts'),
            operationId: 'op-attempts',
            fromVersion: '1.0.0',
            targetVersion: '2.0.0',
            onError: (err) =>
              exhaustedLogs.push(err instanceof Error ? err.message : String(err)),
          });
        },
      }),
    ).rejects.toMatchObject({
      code: 'candidate-install-failed',
      qualifier: 'timeout-under-load',
    });
    expect(exhaustedNotices).toHaveLength(1);
    expect(exhaustedNotices[0]?.stopReason).toBe('attempts-exhausted');
    expect(exhaustedLogs[0]).toContain('retry attempts exhausted');
    expect(exhaustedLogs[0]).not.toContain('no retry window remaining');

    /* Case 3: timer window exhausted -> throws timeout-under-load and logs no retry window remaining. */
    const windowNotices: NodeUpdateLoadRetryFailureNotice[] = [];
    const windowLogs: string[] = [];
    await expect(
      applyCandidateWithLoadRetry({
        apply: async () => {
          throw timeoutError();
        },
        applyInput: {
          version: '2.0.0',
          suiteRoot: '/tmp/suite',
          targetRoot: '/tmp/target',
        },
        scratchRoot: path.join(root, 'window-scratch'),
        beforeSwitch: async () => {},
        options: {
          maxAttempts: 3,
          windowMs: 10_000,
          baseDelayMs: 15_000,
          sampleLoad: () => SATURATED_LOAD,
          sleep: async () => {},
        },
        onAttemptFailure: async (notice) => {
          windowNotices.push(notice);
          await recordLoadRetryAttemptFailure({
            notice,
            stateRoot: path.join(root, 'state-window'),
            operationId: 'op-window',
            fromVersion: '1.0.0',
            targetVersion: '2.0.0',
            onError: (err) =>
              windowLogs.push(err instanceof Error ? err.message : String(err)),
          });
        },
      }),
    ).rejects.toMatchObject({
      code: 'candidate-install-failed',
      qualifier: 'timeout-under-load',
    });
    expect(windowNotices).toHaveLength(1);
    expect(windowNotices[0]?.stopReason).toBe('window-exhausted');
    expect(windowLogs[0]).toContain('no retry window remaining');
  });
});

describe('nextCalendarUpdateAtUtc and inferScheduledNextRunAt timezone invariance', () => {
  function withTimeZone<T>(zone: string, run: () => T): T {
    const saved = Bun.env.TZ;
    Bun.env.TZ = zone;
    try {
      return run();
    } finally {
      if (saved === undefined) delete Bun.env.TZ;
      else Bun.env.TZ = saved;
    }
  }

  test('inferScheduledNextRunAt stays UTC-aligned under half-hour, quarter-hour, and DST caller zones', () => {
    const instant = new Date('2026-12-03T13:26:12.000Z');
    const hourBoundary = new Date('2026-12-03T13:45:00.000Z');
    const dstFallBack = new Date('2026-11-01T05:50:00.000Z');

    for (const zone of ['Asia/Kolkata', 'Asia/Kathmandu']) {
      withTimeZone(zone, () => {
        expect(
          inferScheduledNextRunAt({
            scheduler: {
              status: 'scheduled',
              manager: 'launchd',
              intervalSeconds: 900,
            },
            now: instant,
          }),
        ).toBe('2026-12-03T13:30:00.000Z');

        expect(
          inferScheduledNextRunAt({
            scheduler: {
              status: 'scheduled',
              manager: 'launchd',
              intervalSeconds: 900,
            },
            now: hourBoundary,
          }),
        ).toBe('2026-12-03T14:00:00.000Z');

        /* Contrast: on hourly [0] marks, UTC helper stays on UTC :00 while local-clock helper aligns to local :00. */
        expect(nextCalendarUpdateAtUtc(new Date('2026-12-03T13:10:00.000Z'), [0])).toBe(
          '2026-12-03T14:00:00.000Z',
        );
        const localHour = new Date(
          nextCalendarUpdateAt(new Date('2026-12-03T13:10:00.000Z'), [0]),
        );
        expect(localHour.getMinutes()).toBe(0);
        expect(localHour.getUTCMinutes()).not.toBe(0);
      });
    }

    /* DST fall-back negative control: local-clock setHours jumps 70 min to 07:00Z, while inferScheduledNextRunAt stays at 06:00Z. */
    withTimeZone('America/New_York', () => {
      expect(nextCalendarUpdateAt(dstFallBack)).toBe('2026-11-01T07:00:00.000Z');
      expect(
        inferScheduledNextRunAt({
          scheduler: {
            status: 'scheduled',
            manager: 'launchd',
            intervalSeconds: 900,
          },
          now: dstFallBack,
        }),
      ).toBe('2026-11-01T06:00:00.000Z');
    });
  });
});

describe('tagStage and runLibraryStage forward retryWaitMs and retryPollMs', () => {
  const HEAD_SHA = 'a'.repeat(40);
  const VERSION = '1.2.3';

  function makeTagContext(options: {
    runsResponse: (readCount: number) => Record<string, unknown>;
  }): {
    context: ReleaseContext;
    tagged: string[];
  } {
    const tagged: string[] = [];
    let readRunCount = 0;
    const context: ReleaseContext = {
      root: '/tmp/fake-repo',
      version: VERSION,
      tag: `v${VERSION}`,
      say: () => {},
      commands: {
        terminal: async () => 0,
        capture: async (argv) => {
          if (argv[0] === 'git' && argv[1] === 'rev-parse' && argv[2] === 'HEAD') {
            return { exitCode: 0, stdout: HEAD_SHA, stderr: '' };
          }
          if (argv[0] === 'git' && argv[1] === 'rev-parse' && argv[2] === '--verify') {
            return { exitCode: 1, stdout: '', stderr: '' };
          }
          if (argv[0] === 'git' && argv[1] === 'tag') {
            tagged.push(argv.join(' '));
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (
            argv[0] === 'gh' &&
            argv[1] === 'api' &&
            (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs')
          ) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                total_count: 1,
                workflow_runs: [
                  {
                    id: 707,
                    head_sha: HEAD_SHA,
                    head_branch: candidateBranch(VERSION, HEAD_SHA, 'release/'),
                    event: 'push',
                    status: 'completed',
                    conclusion: 'failure',
                    run_attempt: 1,
                  },
                ],
              }),
              stderr: '',
            };
          }
          if (
            argv[0] === 'gh' &&
            argv[1] === 'api' &&
            (argv[2] ?? '').includes('/actions/runs/707')
          ) {
            readRunCount += 1;
            return {
              exitCode: 0,
              stdout: JSON.stringify(options.runsResponse(readRunCount)),
              stderr: '',
            };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: `unexpected command: ${argv.join(' ')}`,
          };
        },
      },
    };
    return { context, tagged };
  }

  test('standalone tagStage forwards proof.retryWaitMs and input.retryPollMs and rejects without retryWaitMs', async () => {
    /* Positive control: attempt 1 failed, attempt 2 succeeds after one retryPollMs tick. */
    const sleepCalls: number[] = [];
    let clock = 1_000;
    const { context, tagged } = makeTagContext({
      runsResponse: () => ({
        id: 707,
        head_sha: HEAD_SHA,
        head_branch: candidateBranch(VERSION, HEAD_SHA, 'release/'),
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        run_attempt: 2,
      }),
    });

    await tagStage(context, {
      repository: 'example/lib',
      tags: [{ name: `v${VERSION}`, message: `release ${VERSION}` }],
      branchPrefix: 'release/',
      proofs: [
        {
          kind: 'workflow-run',
          settle: 'ci',
          workflow: 'ci.yml',
          retryWaitMs: 30_000,
        },
      ],
      retryPollMs: 1_234,
      now: () => clock,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        clock += ms;
      },
    });
    expect(sleepCalls).toEqual([1_234]);
    expect(tagged).toHaveLength(1);

    /* Negative control: without retryWaitMs, failed attempt 1 fails immediately without sleeping. */
    const noRetrySleeps: number[] = [];
    const noRetry = makeTagContext({
      runsResponse: () => ({
        id: 707,
        head_sha: HEAD_SHA,
        head_branch: candidateBranch(VERSION, HEAD_SHA, 'release/'),
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        run_attempt: 2,
      }),
    });
    await expect(
      tagStage(noRetry.context, {
        repository: 'example/lib',
        tags: [{ name: `v${VERSION}`, message: `release ${VERSION}` }],
        branchPrefix: 'release/',
        proofs: [
          {
            kind: 'workflow-run',
            settle: 'ci',
            workflow: 'ci.yml',
          },
        ],
        retryPollMs: 1_234,
        sleep: async (ms) => {
          noRetrySleeps.push(ms);
        },
      }),
    ).rejects.toThrow('release-ci-red');
    expect(noRetrySleeps).toEqual([]);
    expect(noRetry.tagged).toHaveLength(0);
  });

  test('runLibraryStage forwards resolvedSeams.retryPollMs into tagStage', async () => {
    const sleepCalls: number[] = [];
    let clock = 5_000;
    const { context, tagged } = makeTagContext({
      runsResponse: () => ({
        id: 707,
        head_sha: HEAD_SHA,
        head_branch: candidateBranch(VERSION, HEAD_SHA, 'release/'),
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        run_attempt: 2,
      }),
    });
    const declaration: LibraryReleaseDeclaration = {
      journal: {
        projectId: 'example-lib',
        registry: 'npm',
        packageName: 'example-lib',
      },
      forge: { repository: 'example/lib' },
      stageEntry: 'scripts/release-stage.ts',
      candidate: { branchPrefix: 'release/' },
      tags: [{ prefix: 'v', packages: [{ name: 'example-lib' }], latest: true }],
      tagMessage: (tag) => `release ${tag.name}`,
      proofs: [
        {
          kind: 'workflow-run',
          settle: 'ci',
          workflow: 'ci.yml',
          retryWaitMs: 30_000,
        },
      ],
      assets: {
        builtOn: 'workflow',
        signer: { kind: 'none' },
        archives: { kind: 'workflow-artifact', name: 'dist' },
      },
      githubRelease: { order: 'npm-first' },
      npm: { kind: 'tag-push', workflow: 'publish.yml' },
      after: [],
    };

    await runLibraryStage(declaration, context, 'tag', {
      retryPollMs: 2_345,
      now: () => clock,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        clock += ms;
      },
    });
    expect(sleepCalls).toEqual([2_345]);
    expect(tagged).toHaveLength(1);
  });
});

describe('npm-registry-wait redirect, size-bound, and origin hardening', () => {
  const pkg = { name: 'example-pkg', version: '1.0.0', archive: 'example-pkg-1.0.0.tgz' };

  test('registryHasVersion passes redirect: error', async () => {
    const observedRedirects: Array<RequestRedirect | undefined> = [];
    const check = registryHasVersion(async (_url, init) => {
      observedRedirects.push(init?.redirect);
      return new Response('{}', { status: 200 });
    });
    expect(await check('example-pkg', '1.0.0')).toBe(true);
    expect(observedRedirects).toEqual(['error']);
  });

  test('waitForAcceptedRegistryArchives fails fast on cross-origin dist.tarball without fetching it or spinning', async () => {
    const requestedUrls: string[] = [];
    const sleeps: number[] = [];
    let clock = 0;

    let caught: unknown;
    try {
      await waitForAcceptedRegistryArchives({
        packages: [pkg],
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return new Response(
            JSON.stringify({
              dist: { tarball: 'https://evil.example/example-pkg-1.0.0.tgz' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        now: () => clock,
        timeoutMs: 30 * 60_000,
        pollIntervalMs: 5_000,
        workflowError: new Error('workflow-failed'),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(NpmPublicationError);
    if (caught instanceof NpmPublicationError) {
      expect(caught.code).toBe('registry-identity-mismatch');
    }
    expect(sleeps).toEqual([]);
    expect(requestedUrls).toEqual([`${DEFAULT_NPM_REGISTRY}/example-pkg/1.0.0`]);
  });

  test('waitForAcceptedRegistryArchives fails fast on oversized metadata responses (Content-Length and streamed)', async () => {
    const modes: readonly ('content-length' | 'streamed')[] = [
      'content-length',
      'streamed',
    ];
    for (const mode of modes) {
      const sleeps: number[] = [];
      let clock = 0;
      let caught: unknown;
      try {
        await waitForAcceptedRegistryArchives({
          packages: [pkg],
          fetchImpl: async () => {
            if (mode === 'content-length') {
              return new Response('{}', {
                status: 200,
                headers: {
                  'content-length': String(VERSION_DOC_MAX_BYTES + 1),
                },
              });
            }
            const chunk = new Uint8Array(1024 * 1024);
            let sent = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent > VERSION_DOC_MAX_BYTES) {
                  controller.close();
                  return;
                }
                sent += chunk.byteLength;
                controller.enqueue(chunk);
              },
            });
            return new Response(stream, { status: 200 });
          },
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
          now: () => clock,
          timeoutMs: 30 * 60_000,
          pollIntervalMs: 5_000,
          workflowError: new Error('workflow-failed'),
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(NpmPublicationError);
      if (caught instanceof NpmPublicationError) {
        expect(caught.code).toBe('registry-response-oversized');
      }
      expect(sleeps).toEqual([]);
    }
  });

  test('positive control: waitForAcceptedRegistryArchives succeeds on same-origin tarball with redirect: error', async () => {
    const tarballUrl = `${DEFAULT_NPM_REGISTRY}/example-pkg/-/example-pkg-1.0.0.tgz`;
    const calls: Array<{
      url: string;
      method: string | undefined;
      redirect: RequestRedirect | undefined;
    }> = [];
    await waitForAcceptedRegistryArchives({
      packages: [pkg],
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), method: init?.method, redirect: init?.redirect });
        if (String(url) === `${DEFAULT_NPM_REGISTRY}/example-pkg/1.0.0`) {
          return new Response(JSON.stringify({ dist: { tarball: tarballUrl } }), {
            status: 200,
          });
        }
        if (init?.method === 'HEAD') {
          return new Response(null, { status: 405 });
        }
        return new Response('tarball-bytes', { status: 200 });
      },
      sleep: async () => {},
      now: () => 0,
      timeoutMs: 60_000,
      pollIntervalMs: 1_000,
      workflowError: new Error('workflow-failed'),
    });
    expect(calls).toEqual([
      {
        url: `${DEFAULT_NPM_REGISTRY}/example-pkg/1.0.0`,
        method: 'GET',
        redirect: 'error',
      },
      {
        url: tarballUrl,
        method: 'HEAD',
        redirect: 'error',
      },
      {
        url: tarballUrl,
        method: 'GET',
        redirect: 'error',
      },
    ]);
  });
});

describe('runArtifactPublicationGate when activeSha equals HEAD', () => {
  async function initRepo(root: string): Promise<string> {
    await requireProcess(['git', 'init', '-q', '-b', 'main'], root);
    await requireProcess(['git', 'config', 'user.email', 'ci@example.com'], root);
    await requireProcess(['git', 'config', 'user.name', 'CI'], root);
    await writeFile(path.join(root, 'version.txt'), '1.1.0\n');
    await requireProcess(['git', 'add', '.'], root);
    await requireProcess(['git', 'commit', '-q', '-m', 'deploy 1.1.0'], root);
    return (await requireProcess(['git', 'rev-parse', 'HEAD'], root)).trim();
  }

  test('manual channel fails closed when activeSha === HEAD is unpublished and working-tree candidateVersion is bumped', async () => {
    const repoRoot = await tempRoot('artifact-gate-head-');
    const head = await initRepo(repoRoot);
    const olderPublishedSha = '2'.repeat(40);

    const unpublishedManualChannel = defineReleaseArtifactChannel({
      id: 'cli-manual',
      artifactName: 'example-cli',
      label: 'CLI',
      manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
      trust: TEST_KEYS.trust,
      readDeployedCommit: async () => head,
      versionAt: async (sha) => (sha === head ? '1.1.0' : '1.0.0'),
      candidateVersion: async () => '1.2.0',
      manualRecovery: 'bun run cli:publish',
    });

    const manualResult = await runArtifactPublicationGate(unpublishedManualChannel, {
      repositoryRoot: repoRoot,
      stdout: () => {},
      stderr: () => {},
      fetch: async () =>
        new Response(
          JSON.stringify(signedManifest({ version: '1.0.0', commit: olderPublishedSha })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    expect(manualResult.ok).toBe(false);
    expect(manualResult.channels[0]?.message).toContain(
      `deployed 1.1.0 (${head}) is unpublished ahead of published 1.0.0 (${olderPublishedSha})`,
    );
    expect(manualResult.channels[0]?.message).toContain(
      'channel uses manual publication and cannot self-heal on activation',
    );

    /* Positive control: when published.commit === activeSha === HEAD, verdict clears effectiveReleased and allows bumping to 1.2.0. */
    const publishedAtHeadResult = await runArtifactPublicationGate(
      unpublishedManualChannel,
      {
        repositoryRoot: repoRoot,
        stdout: () => {},
        stderr: () => {},
        fetch: async () =>
          new Response(
            JSON.stringify(signedManifest({ version: '1.1.0', commit: head })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      },
    );
    expect(publishedAtHeadResult.ok).toBe(true);
    expect(publishedAtHeadResult.channels[0]?.message).toContain(
      'advances 1.1.0 -> 1.2.0',
    );
  });
});

import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import type {
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../src/contract/adapters.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';
import type { ReleaseCommandResult } from '../src/release/result-schema.ts';
import { executeVerifyServingRelease } from '../src/transports/verify.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  ATTEMPT_ID,
  buildAttemptTemplate,
  createFakeVerifyHost,
  INVOCATION_PLACEHOLDER,
  SHA,
  STALE_INVOCATION_ID,
} from './fixtures/fake-verify-host.ts';
import {
  VERIFY_FIXTURE_PROCESS,
  verifyFixtureActivation,
  verifyFixtureIdentity,
  verifyFixtureMetadata,
} from './fixtures/verify-release-state.ts';
import { createReleaseFixture } from './project-fixture.ts';

describe('deploy verify and deploy failure reason reporting', () => {
  test('prefers correlated attempt.failureDetail over empty or noisy stderr', async () => {
    const emptyStderr = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: '',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'failed',
        invocationId: INVOCATION_PLACEHOLDER,
        failureDetail:
          'Probe failed: web (http://127.0.0.1:3000/health): expected 200, got 502',
      }),
    });
    expect(
      (
        await executeVerifyServingRelease({
          config: emptyStderr.config,
          executables: emptyStderr.executables,
        })
      ).verification,
    ).toEqual({
      schema: 'release-serving-verification/v1',
      status: 'failed',
      sha: SHA,
      attemptId: ATTEMPT_ID,
      failureDetail:
        'Probe failed: web (http://127.0.0.1:3000/health): expected 200, got 502',
    });

    const noisyStderr = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: 'error: wrapper\n    at internal/stack.js:1:1\n    at bun:main:2:2',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'failed',
        invocationId: INVOCATION_PLACEHOLDER,
        failureDetail:
          'Process runtime output digest changed: web (packages/frontend/.next)',
      }),
    });
    expect(
      (
        await executeVerifyServingRelease({
          config: noisyStderr.config,
          executables: noisyStderr.executables,
        })
      ).verification,
    ).toMatchObject({
      status: 'failed',
      attemptId: ATTEMPT_ID,
      failureDetail:
        'Process runtime output digest changed: web (packages/frontend/.next)',
    });
  });

  test('never masks non-zero verify exit with a stale failed, stale verified, or missing attempt file', async () => {
    const staleFailed = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: 'checksums.sha256: FAILED',
      attemptTemplate: buildAttemptTemplate({
        status: 'failed',
        invocationId: STALE_INVOCATION_ID,
        failureDetail: 'Stale probe failure from an earlier run',
      }),
    });
    expect(
      (
        await executeVerifyServingRelease({
          config: staleFailed.config,
          executables: staleFailed.executables,
        })
      ).verification,
    ).toEqual({
      schema: 'release-serving-verification/v1',
      status: 'failed',
      sha: SHA,
      attemptId: null,
      failureDetail: 'checksums.sha256: FAILED',
    });

    const staleVerified = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: '',
      attemptTemplate: buildAttemptTemplate({
        status: 'verified',
        invocationId: STALE_INVOCATION_ID,
        failureDetail: null,
      }),
    });
    expect(
      (
        await executeVerifyServingRelease({
          config: staleVerified.config,
          executables: staleVerified.executables,
        })
      ).verification,
    ).toEqual({
      schema: 'release-serving-verification/v1',
      status: 'failed',
      sha: SHA,
      attemptId: null,
      failureDetail: 'remote verify exited with code 1',
    });

    const missingAttempt = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: 'checksums.sha256: FAILED',
      attemptTemplate: null,
    });
    expect(
      (
        await executeVerifyServingRelease({
          config: missingAttempt.config,
          executables: missingAttempt.executables,
        })
      ).verification,
    ).toEqual({
      schema: 'release-serving-verification/v1',
      status: 'failed',
      sha: SHA,
      attemptId: null,
      failureDetail: 'checksums.sha256: FAILED',
    });
  });

  test('runDeployCli deploy verify prints one-line failure reason to stderr beside JSON stdout', async () => {
    const host = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: 'line one\n  line two',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'failed',
        invocationId: INVOCATION_PLACEHOLDER,
        failureDetail:
          'Probe failed: web (http://127.0.0.1:3000/health): expected 200, got 502',
      }),
    });
    const cliDriver = path.join(host.root, 'drive-verify.ts');
    const deployModule = path.resolve(import.meta.dir, '../src/runner/deploy.ts');
    const deployConfigModule = path.resolve(
      import.meta.dir,
      '../src/contract/deploy-config.ts',
    );
    const fixtureModule = path.resolve(
      import.meta.dir,
      './fixtures/verify-host-project.ts',
    );
    await writeFile(
      cliDriver,
      `import { runDeployCli } from ${JSON.stringify(deployModule)};
import { defineReleaseDeployConfig } from ${JSON.stringify(deployConfigModule)};
import { verifyHostProject } from ${JSON.stringify(fixtureModule)};
const config = defineReleaseDeployConfig({
  project: verifyHostProject(${JSON.stringify(host.runtimeRoot)}),
  projectRoot: ${JSON.stringify(host.projectRoot)},
  artifactRoot: ${JSON.stringify(path.join(host.projectRoot, '.release-artifacts'))},
  runnerEntrypoint: ${JSON.stringify(path.join(host.projectRoot, 'scripts/runner.ts'))},
});
await runDeployCli(config, ['verify']);
`,
    );
    const result = await runProcess([process.execPath, cliDriver], host.projectRoot, {
      timeoutMs: 30_000,
      environmentWith: {
        PATH: `${host.binRoot}:${Bun.env.PATH ?? ''}`,
      },
    });
    expect(result.exitCode).toBe(1);
    const jsonLine = result.stdout.trim().split('\n').at(-1) ?? '';
    const parsed = JSON.parse(jsonLine);
    expect(parsed).toEqual({
      schema: 'release-serving-verification/v1',
      status: 'failed',
      sha: SHA,
      attemptId: ATTEMPT_ID,
      failureDetail:
        'Probe failed: web (http://127.0.0.1:3000/health): expected 200, got 502',
    });
    expect(result.stderr).toContain(
      '✗ deploy verify failed (aaaaaaa): Probe failed: web (http://127.0.0.1:3000/health): expected 200, got 502',
    );
  }, 60_000);

  test('verifyRelease names the drifted output path when serving output digest changes', async () => {
    const f = await createReleaseFixture();
    const stateRoot = path.join(f.runtimeRoot, 'state');
    const currentLink = path.join(f.runtimeRoot, 'current');
    const releaseRoot = path.join(f.runtimeRoot, 'releases', f.sha);
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    await mkdir(path.join(releaseRoot, 'web/.next'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'web/start.js'), 'console.log("ok");\n');
    await writeFile(path.join(releaseRoot, 'web/.next/BUILD_ID'), 'build-1\n');
    await writeFile(path.join(stateRoot, 'logs/err.log'), '');
    await writeFile(path.join(stateRoot, 'logs/combined.log'), '');

    let servingSnapshot: ReleaseProcessSnapshot | null = null;
    const supervisor: ReleaseProcessSupervisor = {
      id: 'systemd',
      capabilities: { targetBindingHandoff: false },
      async inspect(): Promise<Record<string, ReleaseProcessSnapshot>> {
        return servingSnapshot ? { [VERIFY_FIXTURE_PROCESS]: servingSnapshot } : {};
      },
      async plan() {
        return {
          [VERIFY_FIXTURE_PROCESS]: {
            action: 'reconcile',
            reason: 'target-binding-change',
          },
        };
      },
      async activate() {
        throw new Error('Unexpected activation');
      },
      async assertHealthy() {},
    };
    const project = boundReleaseProject({
      ...f.project,
      processSupervisor: supervisor,
      processes: [
        {
          name: VERIFY_FIXTURE_PROCESS,
          cwd: 'web',
          executable: 'web/start.js',
          outputs: ['web/start.js', 'web/.next'],
          runtimeStatePaths: [],
          stateRootEnv: [],
          logs: {
            out: 'logs/out.log',
            error: 'logs/err.log',
            combined: 'logs/combined.log',
          },
        },
      ],
    });
    const context: ReleaseProcessContext = {
      project,
      sha: f.sha,
      releaseRoot,
      stateRoot,
      currentLink,
    };
    const identity = await verifyFixtureIdentity(context, 303);
    servingSnapshot = identity.snapshot;
    await verifyFixtureMetadata(
      context,
      verifyFixtureActivation({
        sha: f.sha,
        binding: identity.binding,
        snapshot: identity.snapshot,
      }),
    );
    await symlink(releaseRoot, currentLink);
    await writeFile(path.join(releaseRoot, 'web/.next/BUILD_ID'), 'mutated\n');

    const options = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: f.sha,
      project,
    });
    await expect(verifyRelease(options, {})).rejects.toThrow(
      `Process runtime output digest changed: ${VERIFY_FIXTURE_PROCESS} (web/.next)`,
    );
  });

  test('formatReleaseResult prints structured engineDetail when present and omits reason when absent', () => {
    const base = failedReleaseResult({
      command: 'deploy',
      sha: SHA,
      transport: 'direct',
      startedAt: new Date(),
      error: new Error('Command failed (exit 1)'),
    });
    const withEngineDetail: ReleaseCommandResult = {
      ...base,
      failure: {
        kind: 'command',
        stage: 'verify',
        detail: 'Command failed (exit 1)',
        engineDetail:
          'Process runtime output digest changed: web (packages/frontend/.next)',
      },
    };
    const formatted = formatReleaseResult(withEngineDetail);
    expect(formatted).toContain('✗ deploy failed: Command failed (exit 1)');
    expect(formatted).toContain(
      '  reason      verify: Process runtime output digest changed: web (packages/frontend/.next)',
    );

    expect(formatReleaseResult(base)).not.toContain('  reason      ');
  });
});

import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type {
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../src/contract/adapters.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';
import type { ReleaseCommandResult } from '../src/release/result-schema.ts';
import { verifyServingRelease } from '../src/transports/verify.ts';
import {
  RETIREMENT_PROCESS,
  retirementActivation,
  retirementIdentity,
  retirementMetadata,
} from './fixtures/pm2-stop-policy-retirement-state.ts';
import { portableProject } from './fixtures/portable-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const SHA = 'a'.repeat(40);
const ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
const STALE_INVOCATION_ID = '00000000-0000-4000-8000-000000000000';
const INVOCATION_PLACEHOLDER = '__INVOCATION_ID__';

function buildAttemptTemplate(overrides: {
  status: 'verified' | 'failed';
  failureDetail: string | null;
  invocationId?: string | null;
  attemptId?: string;
}) {
  const now = new Date().toISOString();
  const placeholderId = '99999999-9999-4999-8999-999999999999';
  const validated = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: overrides.attemptId ?? ATTEMPT_ID,
    invocationId:
      overrides.invocationId === INVOCATION_PLACEHOLDER
        ? placeholderId
        : (overrides.invocationId ?? null),
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    prepareOperations: [],
    prepareCommands: { count: 0, totalDurationMs: 0, totalWaitMs: 0 },
    observation: null,
    availability: {
      status: 'not-measured',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
    },
    command: 'verify',
    sha: SHA,
    previousSha: SHA,
    currentSha: SHA,
    status: overrides.status,
    stage: 'verify',
    startedAt: now,
    finishedAt: now,
    failureCount: overrides.status === 'failed' ? 1 : 0,
    failureKind: overrides.status === 'failed' ? 'Error' : null,
    failureDetail: overrides.failureDetail,
    transitionAt: now,
    transitionOrdinal: 0,
    recovery: 'not-needed',
    recoverySteps: [],
    recoveryReasons: [],
    releaseIntent: { status: 'not-provided' },
    candidateDigest: null,
    servingDigest: null,
    publication: null,
    candidateReused: false,
    candidateSealReused: null,
    database: {
      mode: 'executed',
      strategy: 'legacy',
      ordering: 'build-before-migrate',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      restorePoint: null,
      safety: null,
      maintenance: null,
      transition: null,
      seedExecuted: false,
      mutationPossible: false,
    },
    contentProgress: null,
    content: null,
    plan: null,
    gateEvidence: null,
    processActivation: null,
    plannedStages: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
    snapshotBase: null,
    snapshotParent: null,
    workspace: null,
    coldPrepare: null,
    prepareCache: null,
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
    buildInputFingerprints: {},
    abandonment: null,
    lifecycleNotification: { delivery: 'not-configured', detail: null },
    invocationIndexFailure: null,
    observationFailure: null,
    logArtifacts: [],
    probeAttempts: {},
    probeAttemptEvidence: {},
  });
  const text = JSON.stringify(validated);
  return overrides.invocationId === INVOCATION_PLACEHOLDER
    ? text.replace(placeholderId, INVOCATION_PLACEHOLDER)
    : text;
}

async function createFakeVerifyHost(scenario: {
  verifyExitCode: number;
  verifyStderr: string;
  attemptTemplate?: string | null;
  writeAttemptDuringVerify?: boolean;
}) {
  const root = await tempRoot('deploy-verify-reporting-');
  const projectRoot = path.join(root, 'project');
  const runtimeRoot = path.join(root, 'runtime');
  const binRoot = path.join(root, 'bin');
  await mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await mkdir(path.join(runtimeRoot, 'state/runtime'), { recursive: true });
  await mkdir(binRoot, { recursive: true });
  await writeFile(path.join(projectRoot, 'scripts/runner.ts'), "console.log('ok');\n");
  const attemptFile = path.join(runtimeRoot, 'state/runtime/attempt.json');
  const templateFile = path.join(root, 'attempt.template.json');
  if (scenario.attemptTemplate !== undefined && scenario.attemptTemplate !== null) {
    if (scenario.writeAttemptDuringVerify) {
      await writeFile(templateFile, scenario.attemptTemplate);
    } else {
      await writeFile(attemptFile, scenario.attemptTemplate);
    }
  }

  const sshPath = path.join(binRoot, 'ssh');
  const scpPath = path.join(binRoot, 'scp');
  await writeFile(
    sshPath,
    `#!/usr/bin/env bash
set -euo pipefail
cmd="\${@: -1}"
if [[ "$cmd" == *"release-current"* ]]; then
  printf '%s %s\\n' '${SHA}' '${SHA}'
  exit 0
fi
if [[ "$cmd" == *"install -d"* ]] || [[ "$cmd" == *"rm -rf"* ]]; then
  exit 0
fi
if [[ "$cmd" == *"release-runner.js verify"* ]]; then
  if [ -f ${JSON.stringify(templateFile)} ]; then
    inv_id=""
    if [[ "$cmd" =~ --invocation-id[[:space:]]+([0-9a-fA-F-]+) ]]; then
      inv_id="\${BASH_REMATCH[1]}"
    fi
    if [ -n "$inv_id" ]; then
      python3 -c 'import pathlib, sys; pathlib.Path(sys.argv[2]).write_text(pathlib.Path(sys.argv[1]).read_text().replace(sys.argv[3], sys.argv[4]))' ${JSON.stringify(templateFile)} ${JSON.stringify(attemptFile)} ${JSON.stringify(INVOCATION_PLACEHOLDER)} "$inv_id"
    fi
  fi
  if [ -n ${JSON.stringify(scenario.verifyStderr)} ]; then
    printf '%s\\n' ${JSON.stringify(scenario.verifyStderr)} >&2
  fi
  exit ${scenario.verifyExitCode}
fi
if [[ "$cmd" == *"attempt.json"* ]]; then
  if [ ! -f ${JSON.stringify(attemptFile)} ]; then
    echo "attempt file missing" >&2
    exit 1
  fi
  cat ${JSON.stringify(attemptFile)}
  exit 0
fi
exit 0
`,
  );
  await writeFile(scpPath, '#!/usr/bin/env bash\nexit 0\n');
  await chmod(sshPath, 0o755);
  await chmod(scpPath, 0o755);

  const config = defineReleaseDeployConfig({
    project: defineReleaseProject({
      ...portableProject,
      runtimeRoot,
      attemptReportFile: 'runtime/attempt.json',
      database: undefined,
    }),
    projectRoot,
    artifactRoot: path.join(projectRoot, '.release-artifacts'),
    runnerEntrypoint: path.join(projectRoot, 'scripts/runner.ts'),
  });

  return {
    root,
    projectRoot,
    runtimeRoot,
    binRoot,
    config,
    executables: { ssh: sshPath, scp: scpPath },
  };
}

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
      await verifyServingRelease({
        config: emptyStderr.config,
        executables: emptyStderr.executables,
      }),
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
      await verifyServingRelease({
        config: noisyStderr.config,
        executables: noisyStderr.executables,
      }),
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
      await verifyServingRelease({
        config: staleFailed.config,
        executables: staleFailed.executables,
      }),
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
      await verifyServingRelease({
        config: staleVerified.config,
        executables: staleVerified.executables,
      }),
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
      await verifyServingRelease({
        config: missingAttempt.config,
        executables: missingAttempt.executables,
      }),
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
    const projectModule = path.resolve(import.meta.dir, '../src/contract/project.ts');
    const fixtureModule = path.resolve(import.meta.dir, './fixtures/portable-project.ts');
    await writeFile(
      cliDriver,
      `import { runDeployCli } from ${JSON.stringify(deployModule)};
import { defineReleaseDeployConfig } from ${JSON.stringify(deployConfigModule)};
import { defineReleaseProject } from ${JSON.stringify(projectModule)};
import { portableProject } from ${JSON.stringify(fixtureModule)};
const config = defineReleaseDeployConfig({
  project: defineReleaseProject({
    ...portableProject,
    runtimeRoot: ${JSON.stringify(host.runtimeRoot)},
    attemptReportFile: 'runtime/attempt.json',
    database: undefined,
  }),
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
      id: 'pm2',
      capabilities: { targetBindingHandoff: false },
      async inspect(): Promise<Record<string, ReleaseProcessSnapshot>> {
        return servingSnapshot ? { [RETIREMENT_PROCESS]: servingSnapshot } : {};
      },
      async plan() {
        return {
          [RETIREMENT_PROCESS]: { action: 'reconcile', reason: 'target-binding-change' },
        };
      },
      async activate() {
        throw new Error('Unexpected activation');
      },
      async assertHealthy() {},
    };
    const project = defineReleaseProject({
      ...f.project,
      processSupervisor: supervisor,
      processes: [
        {
          name: RETIREMENT_PROCESS,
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
    const identity = await retirementIdentity(context, 303);
    servingSnapshot = identity.snapshot;
    await retirementMetadata(
      context,
      retirementActivation({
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
      `Process runtime output digest changed: ${RETIREMENT_PROCESS} (web/.next)`,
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

import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  describeReleaseTransition,
  type ReleaseTransition,
  ReleaseTransitionSchema,
} from 'stitchdevkit/release-transition';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import type {
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../src/contract/adapters.ts';
import { verifyCurrentRelease } from '../src/engine/current-verification.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import { ComponentGraphSchema } from '../src/plan/component-plan.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import type { ReleaseCommandResult } from '../src/release/result-schema.ts';
import { runDeployVerify } from '../src/runner/deploy-verify.ts';
import type { ReleaseTerminalObserverContext } from '../src/transports/release-transition-conclude.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  buildAttemptTemplate,
  createFakeVerifyHost,
  INVOCATION_PLACEHOLDER,
  SHA,
} from './fixtures/fake-verify-host.ts';
import { VERIFY_HOST_IDENTITY } from './fixtures/verify-host-project.ts';
import {
  VERIFY_FIXTURE_PROCESS,
  verifyFixtureActivation,
  verifyFixtureIdentity,
  verifyFixtureMetadata,
} from './fixtures/verify-release-state.ts';
import { createReleaseFixture } from './project-fixture.ts';

const PREVIOUS_SHA = 'b'.repeat(40);
const FAILED_DEPLOY_INVOCATION = '22222222-2222-4222-8222-222222222222';
const VERIFY_INVOCATION = '33333333-3333-4333-8333-333333333333';

describe('deploy verify concludes release transition, notifies deployObserver, and records observation lifecycle', () => {
  test('delivers verified transition to stateDirectory and deployObserver.terminal to resolve an open verify-failed incident', async () => {
    const host = await createFakeVerifyHost({
      verifyExitCode: 0,
      verifyStderr: '',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'verified',
        failureDetail: null,
        invocationId: INVOCATION_PLACEHOLDER,
        previousSha: PREVIOUS_SHA,
        observation: VERIFY_HOST_IDENTITY,
      }),
    });

    const config = {
      ...host.config,
      componentGraph: ComponentGraphSchema.parse({
        schemaVersion: 2,
        universalProbes: ['api-readiness'],
        components: [
          {
            id: 'api',
            inputs: ['src/**'],
            processes: ['sample-api'],
          },
        ],
      }),
      releaseTransition: { stateDirectory: 'runtime/release-transitions' },
    };
    const observed: Array<{
      result: ReleaseCommandResult;
      transition: ReleaseTransition | null;
      context: ReleaseTerminalObserverContext;
    }> = [];
    const concluded = await runDeployVerify({
      config,
      executables: host.executables,
      suppressOutput: true,
      now: () => new Date('2026-12-22T06:10:00.000Z'),
      observer: {
        terminal: (result, transition, context) => {
          observed.push({ result, transition, context });
        },
      },
    });

    expect(concluded).not.toBeNull();
    expect(concluded?.status).toBe('succeeded');
    expect(concluded?.command).toBe('deploy');
    expect(concluded?.sha).toBe(SHA);
    expect(concluded?.previousSha).toBe(PREVIOUS_SHA);
    expect(concluded?.observers).toEqual({
      transition: {
        status: 'delivered',
        detail: path.join(
          host.runtimeRoot,
          `state/runtime/release-transitions/${concluded?.invocationId}.json`,
        ),
      },
      hook: { status: 'delivered', detail: null },
    });

    expect(observed).toHaveLength(1);
    const delivery = observed[0];
    expect(delivery?.transition).not.toBeNull();
    expect(delivery?.transition).toMatchObject({
      schema: 'release-transition/v4',
      invocationId: concluded?.invocationId,
      command: 'deploy',
      outcome: 'verified',
      impact: 'new-version-serving',
      failedStage: null,
      stages: ['activated', 'verified'],
    });
    expect(delivery?.context).toEqual({
      environment: VERIFY_HOST_IDENTITY.environment,
      deploymentId: VERIFY_HOST_IDENTITY.deploymentId,
    });

    /* The transition delivered to the node matches the hook payload and resolves the open incident as Recovered. */
    const deliveredFiles = await readdir(
      path.join(host.runtimeRoot, 'state/runtime/release-transitions'),
    );
    expect(deliveredFiles).toEqual([`${concluded?.invocationId}.json`]);
    const written = ReleaseTransitionSchema.parse(
      JSON.parse(
        await readFile(
          path.join(
            host.runtimeRoot,
            `state/runtime/release-transitions/${concluded?.invocationId}.json`,
          ),
          'utf8',
        ),
      ),
    );
    if (!delivery?.transition) {
      throw new Error('expected deployObserver.terminal to receive a transition');
    }
    expect(written).toEqual(delivery.transition);

    const card = describeReleaseTransition(
      written,
      {
        project: 'Sample App',
        environment: 'production',
        timeZone: 'UTC',
        components: [{ id: 'api', label: 'API' }],
      },
      {
        invocationId: FAILED_DEPLOY_INVOCATION,
        at: '2026-12-22T06:00:00.000Z',
      },
    );
    expect(card.kind).toBe('recovered');
    expect(card.tone).toBe('success');
    expect(card.icon).toBe('🟢');
    expect(card.worthAnnouncing).toBe(true);
  });

  test('failed deploy verify never emits a green transition or invokes deployObserver.terminal', async () => {
    const host = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: '',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'failed',
        failureDetail: 'Probe failed: api (/health): ECONNREFUSED',
        invocationId: INVOCATION_PLACEHOLDER,
        previousSha: PREVIOUS_SHA,
        observation: VERIFY_HOST_IDENTITY,
      }),
    });

    const config = {
      ...host.config,
      releaseTransition: { stateDirectory: 'runtime/release-transitions' },
    };
    const observed: Array<ReleaseTransition | null> = [];
    const previousExitCode = process.exitCode;
    let concluded: ReleaseCommandResult | null;
    try {
      concluded = await runDeployVerify({
        config,
        executables: host.executables,
        suppressOutput: true,
        observer: {
          terminal: (_result, transition) => {
            observed.push(transition);
          },
        },
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }

    expect(concluded).toBeNull();
    expect(observed).toEqual([]);
    const transitionsDir = path.join(
      host.runtimeRoot,
      'state/runtime/release-transitions',
    );
    expect(await Bun.file(transitionsDir).exists()).toBe(false);
  });

  test('keeps deploy verify fail-open when deployObserver.terminal throws', async () => {
    const host = await createFakeVerifyHost({
      verifyExitCode: 0,
      verifyStderr: '',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'verified',
        failureDetail: null,
        invocationId: INVOCATION_PLACEHOLDER,
        previousSha: null,
        observation: VERIFY_HOST_IDENTITY,
      }),
    });

    const concluded = await runDeployVerify({
      config: host.config,
      executables: host.executables,
      suppressOutput: true,
      observer: {
        terminal: () => {
          throw new Error('release notification channel unavailable');
        },
      },
    });
    expect(concluded?.status).toBe('succeeded');
    expect(concluded?.transition?.outcome).toBe('verified');
    expect(concluded?.transition?.impact).toBe('new-version-serving');
    expect(concluded?.observers?.hook).toEqual({
      status: 'failed',
      detail: 'release notification channel unavailable',
    });
  });

  test('runDeployCli deploy verify forwards observer.terminal on success and skips it on failure', async () => {
    const deployModule = path.resolve(import.meta.dir, '../src/runner/deploy.ts');
    const deployConfigModule = path.resolve(
      import.meta.dir,
      '../src/contract/deploy-config.ts',
    );
    const fixtureModule = path.resolve(
      import.meta.dir,
      './fixtures/verify-host-project.ts',
    );

    const okHost = await createFakeVerifyHost({
      verifyExitCode: 0,
      verifyStderr: '',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'verified',
        failureDetail: null,
        invocationId: INVOCATION_PLACEHOLDER,
        previousSha: PREVIOUS_SHA,
        observation: VERIFY_HOST_IDENTITY,
      }),
    });
    const okRecord = path.join(okHost.root, 'observer-ok.json');
    const okDriver = path.join(okHost.root, 'drive-verify-ok.ts');
    await writeFile(
      okDriver,
      `import { writeFileSync } from 'node:fs';
import { runDeployCli } from ${JSON.stringify(deployModule)};
import { defineReleaseDeployConfig } from ${JSON.stringify(deployConfigModule)};
import { verifyHostProject } from ${JSON.stringify(fixtureModule)};
const config = defineReleaseDeployConfig({
  project: verifyHostProject(${JSON.stringify(okHost.runtimeRoot)}),
  projectRoot: ${JSON.stringify(okHost.projectRoot)},
  artifactRoot: ${JSON.stringify(path.join(okHost.projectRoot, '.release-artifacts'))},
  runnerEntrypoint: ${JSON.stringify(path.join(okHost.projectRoot, 'scripts/runner.ts'))},
  releaseTransition: { stateDirectory: 'runtime/release-transitions' },
});
const events = [];
await runDeployCli(config, ['verify'], {
  terminal: (result, transition, context) => {
    events.push({ status: result.status, outcome: transition?.outcome ?? null, impact: transition?.impact ?? null, context });
  },
});
writeFileSync(${JSON.stringify(okRecord)}, JSON.stringify(events));
`,
    );
    const okRun = await runProcess([process.execPath, okDriver], okHost.projectRoot, {
      timeoutMs: 30_000,
      environmentWith: { PATH: `${okHost.binRoot}:${Bun.env.PATH ?? ''}` },
    });
    expect(okRun.exitCode, okRun.stderr).toBe(0);
    const stdoutJson = JSON.parse(okRun.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(stdoutJson).toMatchObject({
      schema: 'release-serving-verification/v1',
      status: 'verified',
      sha: SHA,
    });
    expect(JSON.parse(await readFile(okRecord, 'utf8'))).toEqual([
      {
        status: 'succeeded',
        outcome: 'verified',
        impact: 'new-version-serving',
        context: {
          environment: VERIFY_HOST_IDENTITY.environment,
          deploymentId: VERIFY_HOST_IDENTITY.deploymentId,
        },
      },
    ]);

    const failHost = await createFakeVerifyHost({
      verifyExitCode: 1,
      verifyStderr: '',
      writeAttemptDuringVerify: true,
      attemptTemplate: buildAttemptTemplate({
        status: 'failed',
        failureDetail: 'Probe failed: api: 503',
        invocationId: INVOCATION_PLACEHOLDER,
        previousSha: PREVIOUS_SHA,
        observation: VERIFY_HOST_IDENTITY,
      }),
    });
    const failRecord = path.join(failHost.root, 'observer-fail.json');
    const failDriver = path.join(failHost.root, 'drive-verify-fail.ts');
    await writeFile(
      failDriver,
      `import { writeFileSync } from 'node:fs';
import { runDeployCli } from ${JSON.stringify(deployModule)};
import { defineReleaseDeployConfig } from ${JSON.stringify(deployConfigModule)};
import { verifyHostProject } from ${JSON.stringify(fixtureModule)};
const config = defineReleaseDeployConfig({
  project: verifyHostProject(${JSON.stringify(failHost.runtimeRoot)}),
  projectRoot: ${JSON.stringify(failHost.projectRoot)},
  artifactRoot: ${JSON.stringify(path.join(failHost.projectRoot, '.release-artifacts'))},
  runnerEntrypoint: ${JSON.stringify(path.join(failHost.projectRoot, 'scripts/runner.ts'))},
});
const events = [];
await runDeployCli(config, ['verify'], {
  terminal: (_result, transition) => {
    events.push(transition?.outcome ?? null);
  },
});
writeFileSync(${JSON.stringify(failRecord)}, JSON.stringify(events));
`,
    );
    const failRun = await runProcess(
      [process.execPath, failDriver],
      failHost.projectRoot,
      {
        timeoutMs: 30_000,
        environmentWith: { PATH: `${failHost.binRoot}:${Bun.env.PATH ?? ''}` },
      },
    );
    expect(failRun.exitCode).toBe(1);
    expect(JSON.parse(await readFile(failRecord, 'utf8'))).toEqual([]);
  }, 60_000);

  test('verifyCurrentRelease with invocationId preserves metadata previousSha/processActivation and appends verified lifecycle event to observation journal', async () => {
    const f = await createReleaseFixture();
    const stateRoot = path.join(f.runtimeRoot, 'state');
    const currentLink = path.join(f.runtimeRoot, 'current');
    const releaseRoot = path.join(f.runtimeRoot, 'releases', f.sha);
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    await mkdir(path.join(releaseRoot, 'web'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.passport.json'),
      `${JSON.stringify(
        {
          schema: 'devkit-passport/v1',
          identity: { repositoryId: 'example-org/sample-verify-app' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(path.join(releaseRoot, 'web/start.js'), 'console.log("ok");\n');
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
      observation: {
        enabled: true,
        deploymentId: VERIFY_HOST_IDENTITY.deploymentId,
        environment: VERIFY_HOST_IDENTITY.environment,
      },
      processSupervisor: supervisor,
      processes: [
        {
          name: VERIFY_FIXTURE_PROCESS,
          cwd: 'web',
          executable: 'web/start.js',
          outputs: ['web/start.js'],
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
    const identity = await verifyFixtureIdentity(context, 404);
    servingSnapshot = identity.snapshot;
    const activation = verifyFixtureActivation({
      sha: f.sha,
      binding: identity.binding,
      snapshot: identity.snapshot,
    });
    await verifyFixtureMetadata(context, activation);
    await symlink(releaseRoot, currentLink);

    await verifyCurrentRelease(
      project,
      'supervisor',
      undefined,
      {},
      f.sha,
      VERIFY_INVOCATION,
    );

    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(path.join(stateRoot, project.attemptReportFile), 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.invocationId).toBe(VERIFY_INVOCATION);
    expect(attempt.previousSha).toBeNull();
    expect(attempt.processActivation?.selectedProcesses).toEqual([
      VERIFY_FIXTURE_PROCESS,
    ]);
    expect(attempt.stages).toHaveLength(1);
    expect(attempt.stages[0]?.id).toBe('verify');

    const pointerFile = path.join(
      stateRoot,
      'runtime',
      'invocations',
      `${VERIFY_INVOCATION}.json`,
    );
    expect(await Bun.file(pointerFile).exists()).toBe(true);

    const journal = await readObservationJournal({ runtimeRoot: f.runtimeRoot });
    expect(journal.status).toBe('ok');
    if (journal.status !== 'ok') return;
    const lifecycleEvents = journal.records.filter(
      (record) =>
        record.eventType === 'release.lifecycle/v1' &&
        record.invocationId === VERIFY_INVOCATION,
    );
    expect(lifecycleEvents).toHaveLength(1);
    expect(lifecycleEvents[0]).toMatchObject({
      eventType: 'release.lifecycle/v1',
      invocationId: VERIFY_INVOCATION,
      sha: f.sha,
      payload: {
        phase: 'production',
        state: 'verified',
        productionStage: 'verify',
        command: 'deploy',
      },
    });
  });
});

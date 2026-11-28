import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { abandonedReleaseSha } from '../src/engine/run/finalize.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import type {
  ProcessActivationOperationTiming,
  ProcessActivationProgress,
} from '../src/process/process-activation-stop.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';
import { readReleaseTerminalResult } from '../src/release/terminal-result.ts';
import { readPublishedRuntimeManifestSha } from '../src/runtime/manifest-registry.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import { handoffCommands, runRelease } from './fixtures/release-without-pm2.ts';
import { createReleaseFixture } from './project-fixture.ts';

for (const phase of ['before-stop', 'partial-stop', 'after-start', 'post-readback'])
  test(`engine and API keep the actual activation failure boundary: ${phase}`, async () => {
    const f = await createReleaseFixture();
    const original = f.project.processSupervisor;
    let enabled = false;
    const supervisor: ReleaseProcessSupervisor = {
      ...original,
      async activate(context, input) {
        if (!enabled) return original.activate(context, input);
        const early = phase === 'before-stop' || phase === 'partial-stop';
        if (early) {
          const after =
            phase === 'before-stop'
              ? input.before
              : Object.fromEntries(
                  Object.entries(input.before).map(([name, row]) => [
                    name,
                    { ...row, pid: 0, status: 'stopped' },
                  ]),
                );
          throw new ProcessActivationFailure(`controlled ${phase}`, {
            actions: input.actions,
            after,
            observation: 'complete',
            operations: [
              { id: 'inspect', durationMs: 1 },
              ...(phase === 'partial-stop'
                ? [
                    {
                      id: 'delete',
                      durationMs: 2,
                      stops: [
                        {
                          name: 'fixture-api',
                          wave: 0,
                          pid: 100,
                          startedAt: new Date().toISOString(),
                          completedAt: new Date().toISOString(),
                          status: 'failed',
                          exitCode: 130,
                          journalExitCode: 130,
                          signal: 'SIGINT',
                          commandIssued: true,
                          observedStopped: true,
                          refusal: 'unclean-exit',
                        },
                      ],
                    } satisfies ProcessActivationOperationTiming,
                  ]
                : []),
            ],
            progress: {
              predecessorStop:
                early && phase === 'before-stop' ? 'not-attempted' : 'attempted',
              candidateStart: 'not-attempted',
              currentSwitch: 'not-attempted',
              activationCompleted: false,
            },
          });
        }
        const result = await original.activate(context, input);
        const progress: ProcessActivationProgress = {
          predecessorStop: 'attempted',
          candidateStart: 'observed',
          currentSwitch: 'completed',
          activationCompleted: false,
        };
        if (phase === 'post-readback')
          return { ...result, actions: { 'fixture-api': 'skip' }, progress };
        throw new ProcessActivationFailure(`controlled ${phase}`, {
          ...result,
          progress,
        });
      },
    };
    const project = defineReleaseProject({
      ...f.project,
      processSupervisor: supervisor,
      processActivation: { targetBindingStrategy: 'disruptive' },
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'manual',
          withDatabaseChanges: 'manual',
        },
      },
    });
    const initial = ReleaseOptionsSchema.parse({
      ...f.options,
      project,
      processMode: 'supervisor',
    });
    await runRelease(initial);
    const source = 'packages/backend/src/index.ts';
    await mkdir(path.dirname(path.join(f.publisherRoot, source)), { recursive: true });
    await writeFile(path.join(f.publisherRoot, source), 'export const next = true;\n');
    await git(f.publisherRoot, 'add', source);
    await git(f.publisherRoot, 'commit', '-m', 'next boundary');
    await git(f.publisherRoot, 'push', 'origin', 'main');
    const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
    const invocationId = randomUUID();
    if (!initial.plan) throw new Error('Missing fixture plan');
    const options = ReleaseOptionsSchema.parse({
      ...initial,
      command: 'auto',
      sha,
      invocationId,
      plan: { ...initial.plan, databaseImpact: false },
    });
    enabled = true;
    await expect(runRelease(options)).rejects.toThrow(
      phase === 'post-readback'
        ? 'Process activation did not complete'
        : `controlled ${phase}`,
    );
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    const activation = attempt.processActivation;
    if (!activation?.progress)
      throw new Error('Failed attempt lost its activation checkpoint');
    expect(attempt.status).toBe('failed');
    expect(attempt.database.mode).toBe('skipped-no-impact');
    expect(attempt.database.mutationPossible).toBeFalse();
    expect(attempt.stage).toBe('activate');
    expect(activation.progress.activationCompleted).toBeFalse();
    expect(activation.progress.candidateStart).toBe(
      phase === 'before-stop' || phase === 'partial-stop' ? 'not-attempted' : 'observed',
    );
    expect((await readReleaseMetadata(layout)).activatedAt).toBeNull();
    expect((await readReleaseMetadata(layout)).processActivationIntent).not.toBeNull();
    expect(attempt.recovery).toBe(
      phase === 'before-stop' ? 'not-needed' : 'manual-required',
    );
    expect(attempt.recoverySteps.join(' ')).not.toContain(
      'The release is activated and unverified',
    );
    expect(attempt.recoverySteps.join(' ')).not.toContain('rollback DB');
    if (phase === 'before-stop' || phase === 'partial-stop') {
      expect(await getActiveReleaseSha(layout)).toBe(f.sha);
      expect(await abandonedReleaseSha(options, layout)).toBeUndefined();
      await expect(verifyRelease(options, {})).rejects.toThrow(
        `Active release is ${f.sha}`,
      );
    }
    const { availability: _availability, ...withoutAvailability } = attempt;
    expect(ReleaseAttemptSchema.parse(withoutAvailability).availability.status).toBe(
      'unavailable',
    );
    expect(
      ReleaseAttemptSchema.parse({
        ...withoutAvailability,
        availability: {
          status: 'not-measured',
          targetBindingStrategy: 'disruptive',
          interruptionMs: null,
        },
      }).availability.status,
    ).toBe('not-measured');
    const foreign = failedReleaseResult({
      command: 'deploy',
      sha: 'f'.repeat(40),
      invocationId,
      transport: 'local',
      startedAt: new Date(attempt.startedAt),
      error: new ReleaseInvocationFailure('ambiguous', new Error('foreign attempt'), {
        attempt,
        reportPaths: [layout.attemptReportPath],
      }),
    });
    expect(foreign.processActivation).toBeNull();
    expect(foreign.serviceAvailability.status).toBe('unavailable');
    expect(foreign.reportPaths).toEqual([]);
    const nativeWithPartialSamples = ReleaseAttemptSchema.parse({
      ...attempt,
      availability: {
        status: 'incomplete',
        targetBindingStrategy: 'disruptive',
        sampleCount: 38,
        interruptionMs: null,
      },
    });
    const result = failedReleaseResult({
      command: 'deploy',
      sha,
      invocationId,
      transport: 'local',
      startedAt: new Date(attempt.startedAt),
      error: new ReleaseInvocationFailure(
        'ambiguous',
        new Error(attempt.failureDetail ?? 'failure'),
        { attempt: nativeWithPartialSamples, reportPaths: [layout.attemptReportPath] },
      ),
    });
    expect(result.processActivation).toEqual(activation);
    expect(result.activationOperations).toEqual(activation.operations);
    expect(result.recoverySteps).toEqual(attempt.recoverySteps);
    expect(result.candidate?.digest ?? null).toBe(attempt.candidateDigest);
    expect(result.serviceAvailability).toEqual(nativeWithPartialSamples.availability);
    expect(result.database?.mutationPossible).toBeFalse();
    expect(formatReleaseResult(result)).toContain('38 retained sample(s)');
    const config = defineReleaseDeployConfig({
      project,
      projectRoot: f.publisherRoot,
      artifactRoot: path.join(f.root, 'artifacts'),
      runnerEntrypoint: path.join(f.publisherRoot, 'runner.ts'),
    });
    const request = {
      sha,
      attemptId: attempt.attemptId,
      invocationId,
      mode: 'local',
    } satisfies Parameters<typeof readReleaseTerminalResult>[0]['request'];
    const archive = path.join(layout.attemptsRoot, `${sha}-${attempt.attemptId}.json`);
    const frozen = await readFile(archive, 'utf8');
    const terminal = await readReleaseTerminalResult({ config, request });
    expect(terminal.status).toBe('failed');
    expect(terminal.association).toBe('failed-attempt');
    expect(terminal.attempt.processActivation).toEqual(activation);
    expect(terminal.receipt).toBeNull();
    expect(terminal.verification).toBeNull();
    await expect(
      readReleaseTerminalResult({
        config,
        request: { ...request, invocationId: randomUUID() },
      }),
    ).rejects.toThrow('identity-mismatch');
    const foreignSha = 'f'.repeat(40);
    await writeFile(
      path.join(layout.attemptsRoot, `${foreignSha}-${attempt.attemptId}.json`),
      frozen,
    );
    await expect(
      readReleaseTerminalResult({ config, request: { ...request, sha: foreignSha } }),
    ).rejects.toThrow('identity-mismatch');
    expect(await readFile(archive, 'utf8')).toBe(frozen);
  }, 120000);

test('a receipt failure after publication retains the published target and a terminal failed attempt', async () => {
  const f = await createReleaseFixture();
  const project = defineReleaseProject({
    ...f.project,
    processActivation: { targetBindingStrategy: 'disruptive' },
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'pm2',
          id: 'api',
          processName: 'fixture-api',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 25 },
        },
      ],
      routes: [],
    },
  });
  const initial = ReleaseOptionsSchema.parse({
    ...f.options,
    project,
    processMode: 'supervisor',
  });
  await runRelease(initial);
  const source = 'packages/backend/src/index.ts';
  await mkdir(path.dirname(path.join(f.publisherRoot, source)), { recursive: true });
  await writeFile(path.join(f.publisherRoot, source), 'export const published = true;\n');
  await git(f.publisherRoot, 'add', source);
  await git(f.publisherRoot, 'commit', '-m', 'published target');
  await git(f.publisherRoot, 'push', 'origin', 'main');
  const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
  const options = ReleaseOptionsSchema.parse({
    ...initial,
    command: 'auto',
    sha,
    invocationId: randomUUID(),
  });
  const layout = createReleaseLayout(options);
  await mkdir(layout.lifecycleReceiptPath, { recursive: true });
  await expect(runRelease(options)).rejects.toThrow();
  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
  );
  /* One object, so a run that failed earlier than the receipt shows the refusal that stopped it. */
  expect({
    status: attempt.status,
    activationCompleted: attempt.processActivation?.progress?.activationCompleted,
    failure: attempt.failureDetail,
  }).toMatchObject({ status: 'failed', activationCompleted: true });
  /* The predecessor's PM2 target was handed off, answered by the fixture rather than a daemon. */
  expect(handoffCommands).toEqual([
    ['pm2', 'delete', 'fixture-api'],
    ['pm2', 'save', '--force'],
  ]);
  expect(attempt.finishedAt).not.toBeNull();
  expect(attempt.runtimePublication).toMatchObject({
    status: 'published',
    targetSha: sha,
    observedSha: sha,
  });
  expect(await getActiveReleaseSha(layout)).toBe(sha);
  expect(await readPublishedRuntimeManifestSha({ layout, project })).toBe(sha);
  expect(attempt.recovery).toBe('manual-required');
  expect(attempt.recoverySteps.join(' ')).toContain('failed after publication');
  expect(attempt.recoverySteps.join(' ')).not.toContain('activated and unverified');
}, 120000);

test('ambiguous missing attempts stay unavailable; a proven unlaunched operation is not measured', () => {
  const invocationId = crypto.randomUUID();
  const input = {
    command: 'deploy',
    sha: 'a'.repeat(40),
    transport: 'direct',
    startedAt: new Date(),
    invocationId,
  } satisfies Omit<Parameters<typeof failedReleaseResult>[0], 'error'>;
  const unknown = failedReleaseResult({
    ...input,
    error: new ReleaseInvocationFailure('ambiguous', new Error('lost transport')),
  });
  expect(unknown.serviceAvailability).toMatchObject({
    status: 'unavailable',
    interruptionMs: null,
  });
  expect(unknown.processActivation).toBeNull();
  expect(unknown.recovery).toBeNull();
  const unlaunched = failedReleaseResult({
    ...input,
    error: new ReleaseInvocationFailure(
      'launcher-not-invoked',
      new Error('source gate refused'),
      undefined,
      { invocationId, sha: input.sha, stage: 'candidate' },
    ),
  });
  expect(unlaunched.serviceAvailability).toMatchObject({
    status: 'not-measured',
    interruptionMs: null,
  });
});

import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { failedReleaseResult } from '../src/release/result.ts';
import { buildReleaseTransition } from '../src/release/transition-build.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import { concludeReleaseTransition } from '../src/transports/release-transition-conclude.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

test('packed direct refusal retains correlated terminal attempt instead of empty transport facts', async () => {
  const fixture = await createLoopbackDeployFixture({ failGate: true });
  const invocationId = randomUUID();
  const startedAt = new Date();
  const before = 'a'.repeat(40);
  try {
    await executeDeployTransport({
      config: fixture.config,
      sha: fixture.sha,
      invocationId,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'direct',
      startedAt,
      orchestration: [],
      executables: fixture.executables,
    });
    throw new Error('negative control unexpectedly accepted');
  } catch (error) {
    expect(error).toBeInstanceOf(ReleaseInvocationFailure);
    if (!(error instanceof ReleaseInvocationFailure)) throw error;
    const outcome = error.outcome;
    if (!outcome) throw new Error('Expected correlated failed attempt');
    expect(outcome.attempt.stage).toBe('prepare');
    const result = failedReleaseResult({
      command: 'deploy',
      sha: fixture.sha,
      invocationId,
      transport: 'direct',
      startedAt,
      error,
    });
    expect(result.status).toBe('failed');
    expect(result.failure?.stage).toBe('prepare');
    expect(result.attemptId).toBe(outcome.attempt.attemptId);
    expect(result.reportPaths.length).toBe(2);
    expect(result.stages).toEqual(outcome.attempt.stages);
    expect(result.stages.some((stage) => stage.id === 'cleanup')).toBe(true);
    const conclude = (
      result: Parameters<typeof concludeReleaseTransition>[0]['result'],
    ) =>
      concludeReleaseTransition({
        config: fixture.config,
        result,
        servingBefore: before,
        executables: fixture.executables,
      });
    expect((await conclude(result)).transition?.impact).toBe('previous-version-serving');
    const firstStage = result.stages[0];
    if (!firstStage) throw new Error('The failed attempt retained no route');
    const activatedStages: Array<'activate' | 'verify'> = ['activate', 'verify'];
    for (const stage of activatedStages) {
      expect(
        (
          await conclude({
            ...result,
            failure: { kind: 'command', stage, detail: 'activation observation lost' },
            stages: [...result.stages, { ...firstStage, id: stage }],
          })
        ).transition?.impact,
      ).toBe('unknown');
    }
  }
}, 300_000);

test('a local release that failed names the stage and the reason its attempt kept', async () => {
  const fixture = await createLoopbackDeployFixture({ failGate: true });
  const invocationId = randomUUID();
  const startedAt = new Date();
  const error = await executeDeployTransport({
    config: fixture.config,
    sha: fixture.sha,
    invocationId,
    activeSha: null,
    plan: loopbackReleasePlan,
    mode: 'local',
    startedAt,
    orchestration: [],
    executables: fixture.executables,
  }).then(
    () => null,
    (failure: unknown) => failure,
  );
  if (!(error instanceof ReleaseInvocationFailure)) throw error;
  const attempt = error.outcome?.attempt;
  if (!attempt?.failureDetail) throw new Error('Expected correlated failed attempt');
  const result = failedReleaseResult({
    command: 'deploy',
    sha: fixture.sha,
    invocationId,
    transport: 'local',
    startedAt,
    error,
  });
  expect(result.attemptId).toBe(attempt.attemptId);
  expect(result.failure).toMatchObject({
    stage: 'prepare',
    detail: `the release failed at prepare: ${attempt.failureDetail}`,
  });
  expect(result.failure?.detail).not.toContain('release-launcher.sh');
}, 300_000);

test('missing terminal identity never becomes negative activation or proved rollback', () => {
  const facts = {
    invocationId: 'unknown',
    command: 'deploy',
    status: 'failed',
    sha: 'b'.repeat(40),
    failedStage: 'activate',
    summary: { status: 'none' },
    serviceAvailability: {
      status: 'not-measured',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
    },
    processActions: {},
    processBeforeSha: {},
    components: [{ id: 'backend', processes: ['api'] }],
    servingBefore: 'a'.repeat(40),
    servingAfter: 'a'.repeat(40),
    versionOf: () => null,
    at: new Date(),
  } satisfies Parameters<typeof buildReleaseTransition>[0];
  const unknown = buildReleaseTransition(facts);
  expect(unknown.impact).toBe('unknown');
  expect(unknown.components[0]?.switched).toBeNull();
  expect(unknown.stages).toEqual(['failed']);
  const recovered = buildReleaseTransition({
    ...facts,
    processAfterSha: { api: facts.sha },
    recovery: 'rolled-back',
  });
  expect(recovered.stages).toEqual(['activated', 'rolled-back']);
  expect(recovered.components[0]).toMatchObject({
    switched: true,
    after: { sha: facts.servingBefore },
  });
  expect(buildReleaseTransition({ ...facts, servingAfter: null }).impact).toBe('unknown');
});

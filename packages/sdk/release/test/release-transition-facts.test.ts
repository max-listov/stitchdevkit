import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { ReleaseTransitionSchema } from '../../src/release-transition.ts';
import { summarizeAvailabilitySamples } from '../src/release/availability.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import { buildReleaseTransition } from '../src/release/transition-build.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import { concludeReleaseTransition } from '../src/transports/release-transition-conclude.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

const BEFORE = 'a'.repeat(40);
const AFTER = 'b'.repeat(40);
const facts = {
  invocationId: randomUUID(),
  command: 'deploy',
  status: 'failed',
  sha: AFTER,
  failedStage: 'candidate',
  summary: { status: 'none' },
  serviceAvailability: {
    status: 'not-measured',
    targetBindingStrategy: 'zero-downtime',
    interruptionMs: null,
  },
  processActions: {},
  processBeforeSha: {},
  components: [{ id: 'api', processes: ['api'] }],
  servingBefore: BEFORE,
  servingAfter: null,
  versionOf: (sha: string | null) => (sha === BEFORE ? '1.0.0' : null),
  at: new Date(),
} satisfies Parameters<typeof buildReleaseTransition>[0];

test('a failure before activation that left recovery open does not claim the predecessor serves', () => {
  const open: Array<'manual-required' | 'unavailable'> = [
    'manual-required',
    'unavailable',
  ];
  for (const recovery of open) {
    const transition = buildReleaseTransition({
      ...facts,
      failedStage: 'migrate',
      servingAfter: BEFORE,
      activationKnownAbsent: true,
      recovery,
    });
    expect(transition.impact).toBe('unknown');
  }
  expect(
    buildReleaseTransition({
      ...facts,
      failedStage: 'migrate',
      servingAfter: BEFORE,
      activationKnownAbsent: true,
      recovery: 'not-needed',
    }).impact,
  ).toBe('previous-version-serving');
});

test('a proven unstarted activation preserves predecessor while lost activation stays unknown', () => {
  const unchanged = buildReleaseTransition({ ...facts, activationKnownAbsent: true });
  expect(unchanged.impact).toBe('previous-version-serving');
  expect(unchanged.product).toEqual({ before: '1.0.0', after: '1.0.0' });
  expect(unchanged.components[0]?.after.sha).toBe(BEFORE);
  expect(unchanged.components[0]?.switched).toBe(false);
  expect(
    buildReleaseTransition({ ...facts, servingBefore: null, activationKnownAbsent: true })
      .impact,
  ).toBe('nothing-changed');
  expect(buildReleaseTransition(facts).impact).toBe('unknown');
  expect(
    buildReleaseTransition({ ...facts, failedStage: 'activate' }).product.after,
  ).toBeNull();
  expect(
    buildReleaseTransition({ ...facts, servingAfter: AFTER, activationKnownAbsent: true })
      .impact,
  ).toBe('new-version-serving-unverified');
  const third = 'c'.repeat(40);
  const concurrent = buildReleaseTransition({
    ...facts,
    servingAfter: third,
    activationKnownAbsent: true,
    versionOf: (sha) => (sha === third ? '3.0.0' : sha === BEFORE ? '1.0.0' : null),
  });
  expect(concurrent.impact).toBe('unknown');
  expect(concurrent.product).toEqual({ before: '1.0.0', after: '3.0.0' });
  expect(concurrent.components[0]).toMatchObject({
    switched: null,
    after: { sha: null },
  });
});

test('operator launch evidence is fenced by invocation and exact source, never by an adjacent attempt', () => {
  const invocationId = randomUUID();
  const error = new ReleaseInvocationFailure(
    'launcher-not-invoked',
    new Error('private gate cause'),
    undefined,
    { invocationId, sha: AFTER, stage: 'candidate' },
  );
  const input = {
    command: 'deploy',
    sha: AFTER,
    invocationId,
    transport: 'direct',
    startedAt: new Date(),
    error,
  } satisfies Parameters<typeof failedReleaseResult>[0];
  const own = failedReleaseResult(input);
  expect(own.failure?.stage).toBe('candidate');
  expect(own.launch).toEqual({ invocationId, sha: AFTER, state: 'launcher-not-invoked' });
  expect(own.serviceAvailability.status).toBe('not-measured');
  for (const different of [{ invocationId: randomUUID() }, { sha: BEFORE }]) {
    const foreign = failedReleaseResult({ ...input, ...different });
    expect(foreign.launch).toBeUndefined();
    expect(foreign.failure?.stage).toBeNull();
    expect(foreign.serviceAvailability.status).toBe('unavailable');
  }
  expect(
    failedReleaseResult({ ...input, error: new Error('stage not observed') }).failure
      ?.stage,
  ).toBeNull();
});

test('a real packed source gate failure delivers candidate and the predecessor, with identical measured availability', async () => {
  const fixture = await createLoopbackDeployFixture({ failGate: true, sourceGate: true });
  /* The plan is judged beside the source gates, so the release needs a predecessor Git knows. */
  const before = fixture.sha;
  await writeFile(path.join(fixture.projectRoot, 'NEXT'), 'next\n');
  await git(fixture.projectRoot, 'add', 'NEXT');
  await commit(fixture.projectRoot, 'next release');
  await git(fixture.projectRoot, 'push', '-q', 'origin', 'main');
  const sha = await git(fixture.projectRoot, 'rev-parse', 'HEAD');
  const invocationId = randomUUID();
  await mkdir(path.join(fixture.runtimeRoot, 'releases', before), { recursive: true });
  await symlink(path.join('releases', before), path.join(fixture.runtimeRoot, 'current'));
  let error: unknown;
  try {
    await executeDeployTransport({
      config: fixture.config,
      sha,
      invocationId,
      activeSha: before,
      plan: loopbackReleasePlan,
      mode: 'direct',
      startedAt: new Date(),
      orchestration: [],
      executables: fixture.executables,
    });
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(ReleaseInvocationFailure);
  if (!(error instanceof ReleaseInvocationFailure))
    throw new Error('source gate unexpectedly succeeded');
  expect(error.message).toBe(
    "Release gate wave 1 failed: service-gate: Command failed (1): bun -e throw new Error('fixture gate failed')",
  );
  expect(error.cause).toBeInstanceOf(AggregateError);
  if (error.cause instanceof AggregateError)
    expect(
      error.cause.errors.some(
        (cause: unknown) =>
          cause instanceof Error && cause.message.includes('fixture gate failed'),
      ),
    ).toBe(true);
  expect(error.outcome).toBeUndefined();
  const failed = failedReleaseResult({
    command: 'deploy',
    sha,
    invocationId,
    transport: 'direct',
    startedAt: new Date(),
    error,
  });
  const config = {
    ...fixture.config,
    releaseTransition: { stateDirectory: 'runtime/transitions' },
  };
  const concluded = await concludeReleaseTransition({
    config,
    result: failed,
    servingBefore: before,
    executables: fixture.executables,
  });
  expect(concluded.transition?.failedStage).toBe('candidate');
  expect(concluded.transition?.impact).toBe('previous-version-serving');
  expect(concluded.transition?.serviceAvailability).toEqual(failed.serviceAvailability);
  const measured = summarizeAvailabilitySamples({
    targetBindingStrategy: 'zero-downtime',
    complete: true,
    sampleIntervalMs: 100,
    samples: [
      { sampledAt: '2026-10-23T09:00:00.000Z', status: 'ready', durationMs: 5 },
      { sampledAt: '2026-10-23T09:00:00.100Z', status: 'unready', durationMs: 10 },
      { sampledAt: '2026-10-23T09:00:00.200Z', status: 'ready', durationMs: 5 },
    ],
  });
  expect(measured.status).toBe('measured');
  const measuredId = randomUUID();
  const delivered = await concludeReleaseTransition({
    config,
    result: { ...failed, invocationId: measuredId, serviceAvailability: measured },
    servingBefore: before,
    executables: fixture.executables,
  });
  expect(delivered.transition?.serviceAvailability).toEqual(measured);
  expect(
    ReleaseTransitionSchema.parse(
      JSON.parse(
        await readFile(
          path.join(
            fixture.runtimeRoot,
            'state/runtime/transitions',
            `${measuredId}.json`,
          ),
          'utf8',
        ),
      ),
    ).serviceAvailability,
  ).toEqual(measured);
  expect(JSON.stringify(delivered.transition)).not.toContain('fixture gate failed');
}, 120_000);

import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ApplicationSnapshotSchema } from 'stitchkit/application';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ManagedApplicationRuntimePassportSchema } from '../src/contract/managed-application-runtime.ts';
import {
  evaluateApplicationReadiness,
  isTerminalReadinessOutcome,
  managedApplicationStateProbe,
} from '../src/managed-application/managed-application-readiness.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { createManagedApplicationRuntimeSnapshotState } from '../src/managed-application/managed-application-runtime-snapshot-state.ts';

const tempRoot = temporaryRoots();

const passport = ManagedApplicationRuntimePassportSchema.parse({
  schema: 'managed-application-runtime-passport/v2',
  identity: {
    schemaVersion: 1,
    projectId: 'example-worker',
    deploymentId: 'primary',
    environment: 'production',
  },
  releaseSha: 'a'.repeat(40),
  declarationSha256: 'b'.repeat(64),
  declaration: {
    schema: 'managed-application-runtime-declaration/v1',
    applicationId: 'example-worker',
    componentId: 'worker',
    processName: 'example-worker',
    packageRoot: 'apps/worker',
    entrypoint: 'apps/worker/dist/main.js',
    artifactPaths: ['apps/worker/dist'],
    inputs: ['apps/worker'],
    runtime: { mode: 'systemd', targetId: 'worker' },
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    readinessProbeId: 'worker-ready',
    stateExporter: 'stitchkit-application-snapshot/v1',
    shutdown: { gracePeriodMs: 5_000, forceTimeoutMs: 10_000 },
  },
});

async function runtimeRootWith(state: unknown): Promise<string> {
  const root = await tempRoot('devkit-readiness-');
  if (state !== null) {
    const file = path.join(root, MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof state === 'string' ? state : JSON.stringify(state));
  }
  return root;
}

function published(input: { reportedAt: string; ready?: boolean; unhealthy?: boolean }) {
  return createManagedApplicationRuntimeSnapshotState({
    passport,
    reportedAt: input.reportedAt,
    snapshot: ApplicationSnapshotSchema.parse({
      id: 'example-worker',
      epoch: '00000000-0000-4000-8000-000000000003',
      revision: 3,
      lifecycle: input.ready === false ? 'starting' : 'ready',
      health: input.unhealthy ? 'unhealthy' : 'healthy',
      ready: input.ready !== false,
      capturedAt: input.reportedAt,
      changedAt: input.reportedAt,
      admission: { accepting: true, accepted: 3, completed: 3, pending: 0 },
      restarting: [],
      resources: [],
    }),
  });
}

/**
 * A verdict that depends on which path asked is not a verdict. This is the test
 * that makes the three paths one: the same evidence, the same answer.
 */
describe('one readiness evaluator', () => {
  test('gives the activation probe and the operator the same verdict', async () => {
    const cases: Array<{ state: unknown; expected: string; probeFails: boolean }> = [
      {
        state: published({ reportedAt: '2026-08-24T06:00:00.000Z' }),
        expected: 'ready',
        probeFails: false,
      },
      {
        state: published({ reportedAt: '2026-08-24T06:00:00.000Z', ready: false }),
        expected: 'not-yet',
        probeFails: true,
      },
      {
        state: published({ reportedAt: '2026-08-24T06:00:00.000Z', unhealthy: true }),
        expected: 'state-unhealthy',
        probeFails: true,
      },
      { state: '{ not json', expected: 'state-unreadable', probeFails: true },
      { state: null, expected: 'not-yet', probeFails: true },
    ];

    for (const scenario of cases) {
      const runtimeRoot = await runtimeRootWith(scenario.state);
      const outcome = await evaluateApplicationReadiness({ runtimeRoot, passport });
      expect(String(outcome)).toBe(scenario.expected);

      const probe = managedApplicationStateProbe({
        runtimeRoot,
        passport,
        timeoutMs: 5,
        pollIntervalMs: 1,
      });
      const verified = await probe.verify().then(
        () => 'passed',
        (error: Error) => error.message,
      );
      expect(verified === 'passed').toBe(!scenario.probeFails);
      if (scenario.probeFails && isTerminalReadinessOutcome(outcome)) {
        expect(verified).toContain(outcome);
      }
    }
  });

  test('does not wait out the clock on an answer waiting cannot change', async () => {
    const runtimeRoot = await runtimeRootWith('{ not json');
    let slept = 0;

    await managedApplicationStateProbe({
      runtimeRoot,
      passport,
      timeoutMs: 60_000,
      sleep: async () => {
        slept += 1;
      },
    })
      .verify()
      .catch(() => undefined);

    /* A damaged file is damaged now and in sixty seconds. */
    expect(slept).toBe(0);
  });

  test('counts a publication made after the marker and refuses one made before', async () => {
    const runtimeRoot = await runtimeRootWith(
      published({ reportedAt: '2026-08-24T06:00:05.000Z' }),
    );

    expect(
      await evaluateApplicationReadiness({
        runtimeRoot,
        passport,
        notBefore: '2026-08-24T06:00:00.000Z',
      }),
    ).toBe('ready');
    expect(
      await evaluateApplicationReadiness({
        runtimeRoot,
        passport,
        notBefore: '2026-08-24T06:00:10.000Z',
      }),
    ).toBe('not-yet');
  });

  test('calls a state older than its bound stale, and unbounded state fresh', async () => {
    const runtimeRoot = await runtimeRootWith(
      published({ reportedAt: '2026-08-24T06:00:00.000Z' }),
    );
    const nowMs = () => Date.parse('2026-08-24T07:00:00.000Z');

    expect(
      await evaluateApplicationReadiness({
        runtimeRoot,
        passport,
        maxStateAgeMs: 60_000,
        nowMs,
      }),
    ).toBe('state-stale');
    expect(await evaluateApplicationReadiness({ runtimeRoot, passport, nowMs })).toBe(
      'ready',
    );
  });
});

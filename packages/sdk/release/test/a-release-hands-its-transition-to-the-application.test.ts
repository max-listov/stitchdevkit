import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { ReleaseTransitionSchema } from 'stitchdevkit/release-transition';
import { failedReleaseResult } from '../src/release/result.ts';
import { buildReleaseTransition } from '../src/release/transition-build.ts';
import { concludeReleaseTransition } from '../src/transports/release-transition-conclude.ts';
import { deliverReleaseTransition } from '../src/transports/release-transition-delivery.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const components = [
  { id: 'frontend', processes: ['nje-frontend'] },
  { id: 'backend', processes: ['nje-backend'] },
];
const versions = new Map([
  [A, '2026.09.22.2'],
  [B, '2026.09.23.1'],
]);
const versionOf = (sha: string | null) => (sha ? (versions.get(sha) ?? null) : null);

describe('a release transition', () => {
  test('a selective release of the frontend switches it and names the backend unchanged', () => {
    const transition = buildReleaseTransition({
      invocationId: 'selective',
      command: 'deploy',
      status: 'succeeded',
      sha: B,
      failedStage: null,
      summary: { status: 'none' },
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      processActions: { 'nje-frontend': 'reconcile', 'nje-backend': 'skip' },
      processBeforeSha: { 'nje-frontend': A, 'nje-backend': A },
      components,
      servingBefore: A,
      servingAfter: B,
      versionOf,
      at: new Date('2026-09-23T10:00:00.000Z'),
    });
    expect(transition).toMatchObject({
      outcome: 'verified',
      impact: 'new-version-serving',
      product: { before: '2026.09.22.2', after: '2026.09.23.1' },
      stages: ['activated', 'verified'],
    });
    expect(transition.components).toEqual([
      {
        id: 'frontend',
        switched: true,
        before: { sha: A, version: '2026.09.22.2' },
        after: { sha: B, version: '2026.09.23.1' },
      },
      {
        id: 'backend',
        switched: false,
        before: { sha: A, version: '2026.09.22.2' },
        after: { sha: A, version: '2026.09.22.2' },
      },
    ]);
  });

  test('a failure after activation says the new version serves and nothing has proven it', () => {
    const transition = buildReleaseTransition({
      invocationId: 'unverified',
      command: 'deploy',
      status: 'failed',
      sha: B,
      failedStage: 'verify',
      summary: { status: 'none' },
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      processActions: { 'nje-frontend': 'reconcile', 'nje-backend': 'reconcile' },
      processBeforeSha: { 'nje-frontend': A, 'nje-backend': A },
      processAfterSha: { 'nje-frontend': B, 'nje-backend': B },
      recovery: 'manual-required',
      components,
      servingBefore: A,
      servingAfter: B,
      versionOf,
      at: new Date('2026-09-23T10:19:50.000Z'),
    });
    expect(transition).toMatchObject({
      outcome: 'failed',
      impact: 'new-version-serving-unverified',
      failedStage: 'verify',
      summary: { status: 'none' },
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      stages: ['activated', 'failed'],
    });
    /* Negative control: the same failure after recovery serves the previous release. */
    expect(
      buildReleaseTransition({
        invocationId: 'recovered',
        processAfterSha: { 'nje-frontend': B },
        recovery: 'rolled-back',
        command: 'deploy',
        status: 'failed',
        sha: B,
        failedStage: 'verify',
        summary: { status: 'none' },
        serviceAvailability: {
          status: 'not-measured',
          targetBindingStrategy: 'disruptive',
          interruptionMs: null,
        },
        processActions: {},
        processBeforeSha: {},
        components,
        servingBefore: A,
        servingAfter: A,
        versionOf,
        at: new Date('2026-09-23T10:19:50.000Z'),
      }),
    ).toMatchObject({
      impact: 'previous-version-serving',
      stages: ['activated', 'rolled-back'],
    });
  });

  test('delivering the same transition twice writes one file and does not fail; another one under its name is refused', async () => {
    const fixture = await createLoopbackDeployFixture();
    const transition = buildReleaseTransition({
      invocationId: 'delivered-once',
      command: 'deploy',
      status: 'succeeded',
      sha: B,
      failedStage: null,
      summary: { status: 'none' },
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      processActions: {},
      processBeforeSha: {},
      components: [],
      servingBefore: A,
      servingAfter: B,
      versionOf,
      at: new Date('2026-09-23T10:00:00.000Z'),
    });
    const deliver = (value: typeof transition) =>
      deliverReleaseTransition({
        config: fixture.config,
        directory: 'runtime/release-transitions',
        transition: value,
        executables: fixture.executables,
      });
    expect((await deliver(transition)).status).toBe('delivered');
    expect((await deliver(transition)).status).toBe('replayed');
    const directory = path.join(fixture.runtimeRoot, 'state/runtime/release-transitions');
    expect(await readdir(directory)).toEqual(['delivered-once.json']);
    expect(
      ReleaseTransitionSchema.parse(
        JSON.parse(await readFile(path.join(directory, 'delivered-once.json'), 'utf8')),
      ),
    ).toEqual(transition);
    await expect(deliver({ ...transition, outcome: 'failed' })).rejects.toThrow(
      'release-transition-conflict',
    );
  });

  test('a failure after activation reaches the hook and the node, and a throwing hook is recorded, not raised', async () => {
    const fixture = await createLoopbackDeployFixture();
    /* The node as a run that activated B and then failed its verification leaves it. */
    await mkdir(path.join(fixture.runtimeRoot, 'releases', B), { recursive: true });
    await rm(path.join(fixture.runtimeRoot, 'current'), { force: true });
    await symlink(path.join('releases', B), path.join(fixture.runtimeRoot, 'current'));
    const failed = failedReleaseResult({
      command: 'deploy',
      sha: B,
      transport: 'direct',
      startedAt: new Date('2026-09-23T10:13:55.000Z'),
      error: new Error('Probe wave failed in post-activation'),
      invocationId: '60e6c3e7-c8ef-450e-a2a8-cf077f23dacb',
    });
    const heard: unknown[] = [];
    const concluded = await concludeReleaseTransition({
      config: {
        ...fixture.config,
        releaseTransition: { stateDirectory: 'runtime/release-transitions' },
      },
      result: {
        ...failed,
        failure: failed.failure && { ...failed.failure, stage: 'verify' },
      },
      servingBefore: A,
      executables: fixture.executables,
      terminal: (_result, transition) => {
        heard.push(transition?.stages);
        throw new Error('the project channel is down');
      },
    });

    expect(heard).toEqual([['failed']]);
    expect(concluded.transition).toMatchObject({
      outcome: 'failed',
      impact: 'new-version-serving-unverified',
    });
    expect(concluded.observers).toEqual({
      transition: {
        status: 'delivered',
        detail: path.join(
          fixture.runtimeRoot,
          'state/runtime/release-transitions/60e6c3e7-c8ef-450e-a2a8-cf077f23dacb.json',
        ),
      },
      hook: { status: 'failed', detail: 'the project channel is down' },
    });
  });
});

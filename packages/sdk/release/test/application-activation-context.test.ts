import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { preparePm2ApplicationActivation } from '../src/adapters/pm2-activation-context.ts';
import type { ReleaseProcessActivationInput } from '../src/contract/adapters.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  type ReleaseActivationAttempt,
  ReleaseActivationAttemptSchema,
} from '../src/managed-application/application-activation-attempt.ts';
import {
  APPLICATION_ACTIVATION_CONTEXT_ENV,
  ApplicationActivationContextSchema,
} from '../src/managed-application/application-activation-context.ts';
import {
  createApplicationLifecycleCapture,
  readApplicationActivationContext,
} from './fixtures/application-activation-producer.ts';
import { writeApplicationManifest } from './fixtures/application-manifest.fixture.ts';
import { createReleaseFixture } from './project-fixture.ts';

const sha = 'a'.repeat(40);
const attempt = () =>
  ReleaseActivationAttemptSchema.parse({
    invocationId: randomUUID(),
    attemptId: randomUUID(),
    activationId: randomUUID(),
    sha,
    purpose: 'activation',
  });
const epoch = {
  id: 'process-epoch',
  pid: process.pid,
  startTime: { status: 'known', value: 1000, domain: 'unix-epoch', unit: 'milliseconds' },
};

test('capture is armed before the boundary; same-SHA attempts cannot overwrite each other', () => {
  const activation = attempt();
  const context = ApplicationActivationContextSchema.parse({
    schema: 'application-activation-context/v1',
    activation,
    kind: 'admission-stopped',
    applicationId: 'example',
    processName: 'api',
    role: 'api',
    releaseSha: sha,
    declarationSha256: 'a'.repeat(64),
    passportSha256: 'b'.repeat(64),
    runtimeManifestSha256: 'c'.repeat(64),
    expectedEpoch: { pid: epoch.pid, startTime: epoch.startTime },
  });
  let time = 10;
  const expectedEpoch = context.expectedEpoch;
  if (!expectedEpoch) throw new Error('fixture epoch required');
  const capture = createApplicationLifecycleCapture({
    processName: 'api',
    releaseSha: sha,
    producerId: 'app',
    epoch: () => ({ ...epoch, startTime: expectedEpoch.startTime }),
    clock: () => ({
      domain: 'host-monotonic/v1',
      bootId: '00000000-0000-4000-8000-000000000001',
      milliseconds: time,
    }),
  });
  expect(() => capture.capture()).toThrow('not-armed');
  capture.arm(context);
  expect(Object.isFrozen(context)).toBeTrue();
  expect(() => capture.arm({ ...context, activation: attempt() })).toThrow('conflict');
  time = 25;
  const boundary = capture.capture();
  expect(boundary.clock.milliseconds).toBe(25);
  expect(boundary.attemptId).toBe(activation.attemptId);
  expect(boundary.epoch.pid).toBe(process.pid);
  expect(() => capture.capture()).toThrow('not-armed');
  const next = { ...context, activation: attempt() };
  capture.arm(next);
  expect(capture.capture().attemptId).toBe(next.activation.attemptId);
  expect(() =>
    capture.arm({
      ...context,
      expectedEpoch: { pid: process.pid + 1, startTime: expectedEpoch.startTime },
    }),
  ).toThrow('epoch-mismatch');
  capture.arm({ ...context, activation: { ...attempt(), purpose: 'recovery' } });
  expect(() => capture.capture()).toThrow('independent-evidence');
});

test('PM2 preparation supplies exact manifests before mutation, skips unselected roles, bounds waiting', async () => {
  const fixture = await createReleaseFixture();
  try {
    const root = path.join(fixture.root, 'candidate');
    const manifest = await writeApplicationManifest(root, sha, 'fixture-api');
    const context = {
      project: fixture.project,
      sha,
      releaseRoot: root,
      stateRoot: path.join(fixture.root, 'state'),
      currentLink: path.join(fixture.root, 'current'),
      activation: attempt(),
    };
    const input: ReleaseProcessActivationInput = {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      before: {},
      bindings: { 'fixture-api': { sha, releaseRoot: root, outputs: {} } },
      switchCurrent: async () => {},
    };
    let count = 0;
    const coordinator = {
      timeoutMs: 100,
      prepare: async (
        request: Parameters<
          NonNullable<Parameters<typeof preparePm2ApplicationActivation>[2]>['prepare']
        >[0],
      ) => {
        count++;
        expect(request.predecessor).toBeNull();
        expect(request.successor?.runtimeManifestSha256).toBe(canonicalDigest(manifest));
        expect(request.activation.attemptId).toBe(context.activation.attemptId);
      },
    };
    const env = await preparePm2ApplicationActivation(context, input, coordinator);
    expect(
      readApplicationActivationContext(
        env[APPLICATION_ACTIVATION_CONTEXT_ENV],
        'fixture-api',
      )?.activation.attemptId,
    ).toBe(context.activation.attemptId);
    expect(readApplicationActivationContext(undefined, 'fixture-api')).toBeNull();
    expect(() =>
      readApplicationActivationContext('x'.repeat(65537), 'fixture-api'),
    ).toThrow('oversized');
    await preparePm2ApplicationActivation(
      context,
      { ...input, actions: { 'fixture-api': 'skip' } },
      coordinator,
    );
    expect(count).toBe(1);
    await expect(
      preparePm2ApplicationActivation(context, input, {
        timeoutMs: 5,
        prepare: () => new Promise(() => {}),
      }),
    ).rejects.toThrow('timeout');
    expect(
      await preparePm2ApplicationActivation(
        { ...context, activation: null },
        input,
        coordinator,
      ),
    ).toEqual({ [APPLICATION_ACTIVATION_CONTEXT_ENV]: '{}' });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

/*
 * This is a two-transaction filesystem integration test. The release gate already gives
 * integration tests a 300 s bound so they remain deterministic under parallel I/O load;
 * a local 30 s wall-clock override made this one contradict that policy and time out while
 * the same path completed in under a second in isolation.
 */
test('pre-stop preparation authenticates the live predecessor epoch and retains only the successor context', async () => {
  const fixture = await createReleaseFixture();
  const oldSha = 'b'.repeat(40);
  const oldRoot = path.join(fixture.root, 'predecessor');
  const root = path.join(fixture.root, 'candidate');
  await writeApplicationManifest(oldRoot, oldSha, 'fixture-api');
  await writeApplicationManifest(root, sha, 'fixture-api');
  const activation = attempt();
  let observed = false;
  const environment = await preparePm2ApplicationActivation(
    {
      project: fixture.project,
      sha,
      releaseRoot: root,
      stateRoot: path.join(fixture.root, 'state'),
      currentLink: path.join(fixture.root, 'current'),
      activation,
    },
    {
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      bindings: { 'fixture-api': { sha, releaseRoot: root, outputs: {} } },
      before: {
        'fixture-api': {
          pid: epoch.pid,
          restartCount: 0,
          startedAt: 1000,
          startTime: {
            status: 'known',
            value: 1000,
            domain: 'unix-epoch',
            unit: 'milliseconds',
          },
          status: 'online',
          cwd: oldRoot,
          executable: path.join(oldRoot, 'app'),
          releaseSha: oldSha,
          releaseRoot: oldRoot,
          definitionCanonical: true,
        },
      },
      async switchCurrent() {
        throw new Error('Preparation cannot switch current');
      },
    },
    {
      timeoutMs: 1000,
      async prepare(request) {
        expect(request.activation).toEqual(activation);
        expect(request.predecessor).toMatchObject({
          kind: 'admission-stopped',
          releaseSha: oldSha,
          expectedEpoch: { pid: epoch.pid, startTime: { status: 'known', value: 1000 } },
        });
        expect(request.successor).toMatchObject({
          kind: 'ready',
          releaseSha: sha,
          expectedEpoch: null,
        });
        observed = true;
      },
    },
  );
  expect(observed).toBeTrue();
  const delivered = readApplicationActivationContext(
    environment[APPLICATION_ACTIVATION_CONTEXT_ENV],
    'fixture-api',
  );
  expect(delivered?.activation).toEqual(activation);
  expect(delivered?.releaseSha).toBe(sha);
  expect(delivered?.expectedEpoch).toBeNull();
});

test('the canonical engine hands each same-SHA activation its own immutable attempt', async () => {
  const fixture = await createReleaseFixture();
  const contexts: ReleaseActivationAttempt[] = [];
  try {
    const project = defineReleaseProject({
      ...fixture.project,
      processSupervisor: {
        ...fixture.project.processSupervisor,
        activate: async (context) => {
          if (!context.activation) throw new Error('context missing');
          contexts.push(context.activation);
          throw new Error('fixture stops before mutation');
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      processMode: 'supervisor',
      invocationId: randomUUID(),
    });
    await expect(runRelease(options)).rejects.toThrow('fixture stops before mutation');
    await expect(runRelease({ ...options, invocationId: randomUUID() })).rejects.toThrow(
      'fixture stops before mutation',
    );
    expect(contexts).toHaveLength(2);
    expect(contexts[0]?.attemptId).not.toBe(contexts[1]?.attemptId);
    expect(contexts[0]?.activationId).not.toBe(contexts[1]?.activationId);
    expect(contexts[0]?.sha).toBe(contexts[1]?.sha);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

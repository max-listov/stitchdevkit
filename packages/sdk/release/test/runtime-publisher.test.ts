import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import {
  bindReleasedApplication,
  createApplicationStatePublisher,
} from 'stitchdevkit/runtime';
import { createApplication } from 'stitchkit/application';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { RELEASE_STATE_ROOT_ENV } from '../../src/application-state-root.ts';
import {
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  RELEASE_IDENTITY_FILE_ENV,
  RELEASE_ROOT_ENV,
  RELEASE_SHA_ENV,
} from '../src/contract/environment.ts';
import type { ManagedApplicationRuntimeDeclaration } from '../src/contract/managed-application-runtime.ts';
import { evaluateApplicationReadiness } from '../src/managed-application/managed-application-readiness.ts';
import {
  MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
  MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH,
} from '../src/managed-application/managed-application-runtime-constants.ts';
import {
  createManagedApplicationRuntimePassport,
  readManagedApplicationRuntimeProjection,
} from '../src/managed-application/managed-application-runtime-preset.ts';

const tempRoot = temporaryRoots();

const releaseSha = 'a'.repeat(40);
const declaration: ManagedApplicationRuntimeDeclaration = {
  schema: 'managed-application-runtime-declaration/v1',
  roles: [],
  applicationId: 'fixture-service',
  componentId: 'service',
  processName: 'fixture-api',
  packageRoot: '.',
  entrypoint: 'build-output',
  artifactPaths: ['build-output'],
  inputs: ['src/**'],
  runtime: { mode: 'pm2', targetId: 'api', processName: 'fixture-api' },
  scripts: {
    check: 'check',
    test: 'test',
    lifecycle: 'test:lifecycle',
    build: 'build',
  },
  readinessProbeId: 'health',
  stateExporter: 'stitchkit-application-snapshot/v1',
  shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
};

async function publisherFixture(input: { identitySymlink?: boolean } = {}) {
  const root = await tempRoot('devkit-runtime-publisher-');
  const releaseRoot = path.join(root, 'releases', releaseSha);
  const stateRoot = path.join(root, 'state');
  const identityFile = path.join(
    releaseRoot,
    MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  );
  await mkdir(path.dirname(identityFile), { recursive: true });
  const passport = createManagedApplicationRuntimePassport({
    identity: {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha,
    declaration,
  });
  if (input.identitySymlink) {
    const external = path.join(root, 'external-passport.json');
    await writeFile(external, JSON.stringify(passport));
    await symlink(external, identityFile);
  } else {
    await writeFileExactMode(identityFile, JSON.stringify(passport), { mode: 0o444 });
  }
  return {
    root,
    releaseRoot,
    stateRoot,
    identityFile,
    passport,
    environment: {
      [RELEASE_SHA_ENV]: releaseSha,
      [RELEASE_ROOT_ENV]: releaseRoot,
      [RELEASE_STATE_ROOT_ENV]: stateRoot,
      [RELEASE_IDENTITY_FILE_ENV]: identityFile,
    },
  };
}

describe('StitchKit application-state runtime publisher', () => {
  test('a failing diagnostic cannot reject close or hide its original failure', async () => {
    const fixture = await publisherFixture();
    const application = createApplication({ id: 'fixture-service' });
    for (const asynchronous of [false, true]) {
      const failures: unknown[] = [];
      const binding = bindReleasedApplication(application, {
        environment: fixture.environment,
        onError(error) {
          failures.push(error);
          if (asynchronous) return Promise.reject(new Error('diagnostics-failed'));
          throw new Error('diagnostics-failed');
        },
      });
      await binding.close();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(Error);
      const failure = failures[0];
      if (!(failure instanceof Error))
        throw new Error('diagnostic did not receive the original failure');
      expect(failure.message).toBe('application-state-publisher-not-started');
    }
  });

  test('refreshes an unchanged snapshot while the process remains alive', async () => {
    const fixture = await publisherFixture();
    const application = createApplication({ id: 'fixture-service' });
    await application.start();
    const publisher = createApplicationStatePublisher({
      application,
      environment: fixture.environment,
      heartbeatIntervalMs: 15,
    });
    await publisher.start();
    const stateFile = path.join(
      fixture.stateRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH,
    );
    const first = JSON.parse(await readFile(stateFile, 'utf8'));
    const refreshed = await untilRead(
      async () => JSON.parse(await readFile(stateFile, 'utf8')),
      (state) => Date.parse(state.reportedAt) > Date.parse(first.reportedAt),
      1_000,
      'the publisher refreshed its reportedAt',
    );
    expect(refreshed.snapshot.revision).toBe(first.snapshot.revision);
    expect(Date.parse(refreshed.reportedAt)).toBeGreaterThan(
      Date.parse(first.reportedAt),
    );
    await publisher.close();
    const final = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(
      await evaluateApplicationReadiness({
        runtimeRoot: fixture.root,
        passport: fixture.passport,
        maxStateAgeMs: 90_000,
        nowMs: () => Date.parse(final.reportedAt) + 89_999,
      }),
    ).toBe('ready');
    expect(
      await evaluateApplicationReadiness({
        runtimeRoot: fixture.root,
        passport: fixture.passport,
        maxStateAgeMs: 90_000,
        nowMs: () => Date.parse(final.reportedAt) + 90_001,
      }),
    ).toBe('state-stale');
    await application.shutdown();
  });

  test('publishes the initial and final snapshots through the fixed bounded state file', async () => {
    const fixture = await publisherFixture();
    const application = createApplication({ id: 'fixture-service' });
    const failures: unknown[] = [];
    const publisher = createApplicationStatePublisher({
      application,
      environment: fixture.environment,
      onPublisherError: ({ error }) => {
        failures.push(error);
      },
    });

    const started = await publisher.start();
    expect(started.accepted).toBe(1);
    const canonicalStateFile = path.join(
      fixture.stateRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH,
    );
    expect(canonicalStateFile).toBe(
      path.join(fixture.root, MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH),
    );
    expect(await Bun.file(canonicalStateFile).exists()).toBeTrue();
    const projection = await readManagedApplicationRuntimeProjection({
      runtimeRoot: fixture.root,
      passport: fixture.passport,
    });
    expect(projection.state.status).toBe('observed');
    await application.start();
    await application.shutdown();
    const closed = await publisher.close();

    const state = JSON.parse(await readFile(canonicalStateFile, 'utf8'));
    expect(state).toMatchObject({
      schema: 'managed-application-runtime-snapshot-state/v1',
      applicationId: 'fixture-service',
      releaseSha,
      identity: {
        projectId: 'fixture',
        deploymentId: 'primary',
        environment: 'production',
        targetId: 'api',
      },
      snapshot: { id: 'fixture-service', lifecycle: 'stopped', ready: false },
    });
    expect(state.declarationSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(closed.lastDeliveredSnapshotRevision).toBe(application.getSnapshot().revision);
    expect(failures).toEqual([]);
  });

  test('fails closed when release identity does not match the active process', async () => {
    const fixture = await publisherFixture();
    const application = createApplication({ id: 'fixture-service' });
    const publisher = createApplicationStatePublisher({
      application,
      environment: { ...fixture.environment, [RELEASE_SHA_ENV]: 'b'.repeat(40) },
    });
    await expect(publisher.start()).rejects.toThrow(
      'release identity does not match the active application process',
    );
    expect(
      await Bun.file(
        path.join(
          fixture.stateRoot,
          MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH,
        ),
      ).exists(),
    ).toBeFalse();
  });

  test('rejects missing runtime handoff and malformed identity before subscribing', async () => {
    const application = createApplication({ id: 'fixture-service' });
    await expect(
      createApplicationStatePublisher({ application, environment: {} }).start(),
    ).rejects.toThrow();

    const fixture = await publisherFixture();
    const malformedIdentity = `${fixture.identityFile}.malformed`;
    await writeFile(malformedIdentity, '{not-json');
    await rename(malformedIdentity, fixture.identityFile);
    await expect(
      createApplicationStatePublisher({
        application,
        environment: fixture.environment,
      }).start(),
    ).rejects.toThrow();
  });

  test('refuses a symlinked identity instead of following a caller-controlled file', async () => {
    const fixture = await publisherFixture({ identitySymlink: true });
    const publisher = createApplicationStatePublisher({
      application: createApplication({ id: 'fixture-service' }),
      environment: fixture.environment,
    });
    await expect(publisher.start()).rejects.toThrow(
      'release identity file is not a bounded regular file',
    );
  });

  test('refuses an existing symlink at the fixed state target', async () => {
    const fixture = await publisherFixture();
    const target = path.join(
      fixture.stateRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH,
    );
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(path.join(fixture.root, 'outside.json'), target);
    const publisher = createApplicationStatePublisher({
      application: createApplication({ id: 'fixture-service' }),
      environment: fixture.environment,
    });
    await expect(publisher.start()).rejects.toThrow(
      'application state target is not a regular file',
    );
  });
});

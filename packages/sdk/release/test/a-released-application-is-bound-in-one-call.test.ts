import { describe, expect, test } from 'bun:test';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import {
  assertApplicationMatchesRelease,
  bindReleasedApplication,
} from 'stitchdevkit/runtime';
import { createApplication } from 'stitchkit/application';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { RELEASE_STATE_ROOT_ENV } from '../../src/application-state-root.ts';
import {
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  RELEASE_IDENTITY_FILE_ENV,
  RELEASE_ROOT_ENV,
  RELEASE_SHA_ENV,
} from '../src/contract/environment.ts';
import type { ManagedApplicationRuntimeDeclaration } from '../src/contract/managed-application-runtime.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { createManagedApplicationRuntimePassport } from '../src/managed-application/managed-application-runtime-preset.ts';

const tempRoot = temporaryRoots();

const releaseSha = 'b'.repeat(40);
const declaration: ManagedApplicationRuntimeDeclaration = {
  schema: 'managed-application-runtime-declaration/v1',
  roles: [],
  applicationId: 'fixture-service',
  componentId: 'fixture-service',
  processName: 'fixture-api',
  packageRoot: '.',
  entrypoint: 'build-output',
  artifactPaths: ['build-output'],
  inputs: ['src/**'],
  runtime: { mode: 'systemd', targetId: 'api' },
  scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
  readinessProbeId: 'api-readiness',
  stateExporter: 'stitchkit-application-snapshot/v1',
  shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
};

async function managedRelease() {
  const root = await tempRoot('stitchdevkit-released-application-');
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
  await writeFileExactMode(identityFile, JSON.stringify(passport), { mode: 0o444 });
  return {
    root,
    stateFile: path.join(stateRoot, MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH),
    environment: {
      [RELEASE_SHA_ENV]: releaseSha,
      [RELEASE_ROOT_ENV]: releaseRoot,
      [RELEASE_STATE_ROOT_ENV]: stateRoot,
      [RELEASE_IDENTITY_FILE_ENV]: identityFile,
    },
  };
}

describe('a released application is bound in one call', () => {
  test('under a release it publishes on start and on close', async () => {
    const release = await managedRelease();
    const application = createApplication({ id: 'fixture-service' });
    const errors: unknown[] = [];
    const bound = bindReleasedApplication(application, {
      environment: release.environment,
      onError: (error) => errors.push(error),
    });
    expect(bound.mode).toBe('managed');
    await bound.start();
    await application.start();
    expect(JSON.parse(await readFile(release.stateFile, 'utf8')).snapshot.id).toBe(
      'fixture-service',
    );
    await application.shutdown();
    await bound.close();
    expect(JSON.parse(await readFile(release.stateFile, 'utf8')).snapshot.lifecycle).toBe(
      'stopped',
    );
    expect(errors).toEqual([]);
  });

  test('outside a release it does nothing and says so', async () => {
    const bound = bindReleasedApplication(createApplication({ id: 'anything' }), {
      environment: {},
      onError: () => {
        throw new Error('nothing should fail');
      },
    });
    expect(bound.mode).toBe('local');
    await bound.start();
    await bound.close();
  });

  test('a partial release identity is refused before anything starts', () => {
    expect(() =>
      bindReleasedApplication(createApplication({ id: 'fixture-service' }), {
        environment: { [RELEASE_SHA_ENV]: releaseSha },
        onError: () => {},
      }),
    ).toThrow(/release identity is incomplete/);
  });

  /* Measured on a node: the passport named one id, the application another, and start refused. */
  test('an application named differently from its release refuses to start', async () => {
    const release = await managedRelease();
    const bound = bindReleasedApplication(createApplication({ id: 'fixture-bot' }), {
      environment: release.environment,
      onError: () => {},
    });
    await expect(bound.start()).rejects.toThrow();
  });
});

describe('the declaration names the application', () => {
  test('a matching id passes, a different one is refused with both names', () => {
    assertApplicationMatchesRelease({ id: 'fixture-service' }, declaration);
    expect(() =>
      assertApplicationMatchesRelease({ id: 'fixture-bot' }, declaration),
    ).toThrow(
      'application-id-mismatch: the application is "fixture-bot", its release declares "fixture-service"',
    );
  });
});

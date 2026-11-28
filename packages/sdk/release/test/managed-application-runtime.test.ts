import { describe, expect, test } from 'bun:test';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { ApplicationSnapshotSchema } from 'stitchkit/application';
import { ShutdownStatusSchema } from 'stitchkit/server';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { checkManagedApplicationRuntime } from '../src/adapters/managed-application-runtime-check.ts';
import { ApplicationRuntimeSnapshotSchema } from '../src/contract/application-snapshot-protocol.ts';
import {
  getReleaseProcessEnvironment,
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  RELEASE_IDENTITY_FILE_ENV,
} from '../src/contract/environment.ts';
import {
  type ManagedApplicationRuntimeDeclaration,
  ManagedApplicationRuntimeDeclarationSchema,
} from '../src/contract/managed-application-runtime.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import {
  createManagedApplicationRuntimeComponentPreset,
  createManagedApplicationRuntimePassport,
  readManagedApplicationRuntimeProjection,
} from '../src/managed-application/managed-application-runtime-preset.ts';
import { createManagedApplicationRuntimeSnapshotState } from '../src/managed-application/managed-application-runtime-snapshot-state.ts';
import { assertProductionRuntimeManifestForActivation } from '../src/runtime/manifest.ts';
import {
  createProductionRuntimeManifest,
  materializeProductionRuntimeManifest,
} from '../src/runtime/manifest-build.ts';
import { createManagedApplicationRuntimeServerState } from './fixtures/managed-application-runtime-state.ts';
import {
  createReleaseFixture,
  FIXTURE_REPOSITORY_ID,
  prepareDeclaredReleaseRoot,
} from './project-fixture.ts';

const tempRoot = temporaryRoots();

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
  stateExporter: 'stitchkit-managed-server/v1',
  shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
};

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'fixture',
  deploymentId: 'primary',
  environment: 'production',
};

const applicationSnapshot = ApplicationSnapshotSchema.parse({
  id: 'fixture-service',
  epoch: '00000000-0000-4000-8000-000000000001',
  revision: 7,
  lifecycle: 'ready',
  health: 'healthy',
  ready: true,
  capturedAt: '2026-08-24T00:00:00.000Z',
  changedAt: '2026-08-24T00:00:00.000Z',
  admission: { accepting: true, accepted: 12, completed: 11, pending: 1 },
  restarting: [],
  resources: [
    {
      id: 'telegram',
      required: true,
      dependsOn: [],
      state: 'ready',
      health: 'healthy',
      ready: true,
    },
  ],
});

describe('managed-application-runtime operational preset', () => {
  test('observes the exact live verify candidate without forgiving a missing or unrelated exporter', async () => {
    const root = await tempRoot('application-verify-');
    const published = createManagedApplicationRuntimePassport({
      identity,
      releaseSha: 'a'.repeat(40),
      declaration,
    });
    const candidate = createManagedApplicationRuntimePassport({
      identity,
      releaseSha: 'b'.repeat(40),
      declaration,
    });
    const candidateRoot = path.join(root, 'releases', candidate.releaseSha);
    const candidateFile = path.join(
      candidateRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
    const controlFile = path.join(root, 'state/runtime/control/active.json');
    const stateFile = path.join(root, MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(candidateFile), { recursive: true });
    await mkdir(path.dirname(controlFile), { recursive: true });
    await mkdir(path.dirname(stateFile), { recursive: true });
    await symlink(candidateRoot, path.join(root, 'current'));
    await writeFile(candidateFile, JSON.stringify(candidate));
    const control = {
      schemaVersion: 1,
      attemptId: crypto.randomUUID(),
      sha: candidate.releaseSha,
      command: 'deploy',
      stage: 'verify',
      pid: process.pid,
      transportRunId: null,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const state = createManagedApplicationRuntimeServerState({
      passport: candidate,
      reportedAt: new Date().toISOString(),
      readiness: 'ready',
      shutdownStatus: ShutdownStatusSchema.parse({
        state: 'running',
        acceptedRequests: 0,
        completedRequests: 0,
        pendingRequests: 0,
        pendingWebSockets: 0,
      }),
    });
    const project = () =>
      readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport: published });
    await writeFile(stateFile, JSON.stringify(state));
    expect((await project()).state).toEqual({
      status: 'unknown',
      reason: 'identity-mismatch',
    });
    await writeFile(controlFile, JSON.stringify(control));
    expect((await project()).state.status).toBe('observed');
    for (const changed of [
      { ...control, stage: 'prepare' },
      { ...control, sha: 'c'.repeat(40) },
      { ...control, pid: 2147483647 },
    ]) {
      await writeFile(controlFile, JSON.stringify(changed));
      expect((await project()).state).toEqual({
        status: 'unknown',
        reason: 'identity-mismatch',
      });
    }
    await writeFile(controlFile, JSON.stringify(control));
    await writeFile(
      candidateFile,
      JSON.stringify({ ...candidate, declarationSha256: 'f'.repeat(64) }),
    );
    expect((await project()).state).toEqual({
      status: 'unknown',
      reason: 'identity-mismatch',
    });
    await writeFile(candidateFile, JSON.stringify(candidate));
    await rm(stateFile);
    expect((await project()).state).toEqual({ status: 'unknown', reason: 'missing' });
    await writeFile(
      stateFile,
      JSON.stringify({
        ...state,
        releaseSha: published.releaseSha,
        declarationSha256: published.declarationSha256,
      }),
    );
    expect((await project()).state.status).toBe('observed');
  });
  test('rejects the retired size-based declaration, project field and adoption file', async () => {
    const retiredPrefix = ['small', 'service'].join('-');
    const retiredProjectField = ['small', 'Service'].join('');
    expect(
      ManagedApplicationRuntimeDeclarationSchema.safeParse({
        ...declaration,
        schema: `${retiredPrefix}-declaration/v1`,
      }).success,
    ).toBeFalse();

    const fixture = await createReleaseFixture();
    expect(
      ReleaseProjectSchema.safeParse({
        ...fixture.project,
        [retiredProjectField]: declaration,
      }).success,
    ).toBeFalse();
  });

  test('builds deterministic component commands without shell composition', () => {
    const preset = createManagedApplicationRuntimeComponentPreset(declaration);
    expect(preset.component).toEqual({
      id: 'service',
      inputs: ['src/**'],
      dependencies: [],
      gates: ['service-check', 'service-lifecycle', 'service-test'],
      builds: ['service-build'],
      outputs: ['build-output'],
      processes: ['fixture-api'],
      probes: ['health'],
    });
    expect(preset.commands.gates['service-check']).toMatchObject({
      executable: 'bun',
      args: ['run', 'check'],
      cwd: '.',
    });
    expect(JSON.stringify(preset)).not.toContain('sh -c');
  });

  test('projects only bounded StitchKit lifecycle fields and preserves unknown', async () => {
    const root = await tempRoot('devkit-managed-application-runtime-');
    const passport = createManagedApplicationRuntimePassport({
      identity,
      releaseSha: 'a'.repeat(40),
      declaration,
    });
    expect(
      (await readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport }))
        .state,
    ).toEqual({ status: 'unknown', reason: 'missing' });

    const state = createManagedApplicationRuntimeServerState({
      passport,
      reportedAt: '2026-08-23T00:00:00.000Z',
      readiness: 'ready',
      shutdownStatus: ShutdownStatusSchema.parse({
        state: 'running',
        acceptedRequests: 9,
        completedRequests: 8,
        pendingRequests: 1,
        pendingWebSockets: 0,
      }),
    });
    const stateFile = path.join(root, MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(state));
    const projection = await readManagedApplicationRuntimeProjection({
      runtimeRoot: root,
      passport,
    });
    expect(projection.state.status).toBe('observed');
    if (
      projection.state.status === 'observed' &&
      projection.state.value.schema === 'managed-application-runtime-server-state/v1'
    ) {
      expect(projection.state.value.readiness).toBe('ready');
      expect(projection.state.value.lifecycle).toMatchObject({
        status: 'observed',
        value: { pendingRequests: 1 },
      });
    }

    await writeFile(stateFile, JSON.stringify({ ...state, releaseSha: 'b'.repeat(40) }));
    expect(
      (await readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport }))
        .state,
    ).toEqual({ status: 'unknown', reason: 'identity-mismatch' });
  });

  test('accepts a provider-neutral StitchKit ApplicationSnapshot without HTTP counters', async () => {
    const root = await tempRoot('devkit-managed-application-runtime-');
    const passport = createManagedApplicationRuntimePassport({
      identity,
      releaseSha: 'a'.repeat(40),
      declaration: {
        ...declaration,
        stateExporter: 'stitchkit-application-snapshot/v1',
      },
    });
    const state = createManagedApplicationRuntimeSnapshotState({
      passport,
      snapshot: applicationSnapshot,
      reportedAt: '2026-08-24T00:00:01.000Z',
    });
    const stateFile = path.join(root, MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(state));

    const projection = await readManagedApplicationRuntimeProjection({
      runtimeRoot: root,
      passport,
    });
    expect(projection.state.status).toBe('observed');
    if (
      projection.state.status === 'observed' &&
      projection.state.value.schema === 'managed-application-runtime-snapshot-state/v1'
    ) {
      expect(projection.state.value.snapshot).toEqual(
        ApplicationRuntimeSnapshotSchema.parse(applicationSnapshot),
      );
      expect(projection.state.value.snapshot.restarting).toEqual(
        applicationSnapshot.restarting,
      );
      expect(projection.state.value.snapshot.admission.pending).toBe(1);
    }

    await writeFile(
      stateFile,
      JSON.stringify({
        ...state,
        identity: { ...state.identity, deploymentId: 'different' },
      }),
    );
    expect(
      (await readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport }))
        .state,
    ).toEqual({ status: 'unknown', reason: 'identity-mismatch' });

    await writeFile(stateFile, JSON.stringify({ ...state, releaseSha: 'b'.repeat(40) }));
    expect(
      (await readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport }))
        .state,
    ).toEqual({ status: 'unknown', reason: 'identity-mismatch' });

    await writeFile(
      stateFile,
      JSON.stringify({ ...state, applicationId: 'different-service' }),
    );
    expect(
      (await readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport }))
        .state,
    ).toEqual({ status: 'unknown', reason: 'invalid' });

    await writeFile(
      stateFile,
      JSON.stringify({
        ...state,
        snapshot: { ...applicationSnapshot, id: 'different-service' },
      }),
    );
    expect(
      (await readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport }))
        .state,
    ).toEqual({ status: 'unknown', reason: 'invalid' });

    await writeFile(stateFile, `${JSON.stringify(state)}${' '.repeat(65_536)}`);
    expect(
      (await readManagedApplicationRuntimeProjection({ runtimeRoot: root, passport }))
        .state,
    ).toEqual({ status: 'unknown', reason: 'oversized' });
  });

  test('the adoption check proves the Bun lock and the four package scripts and writes nothing', async () => {
    const root = await tempRoot('devkit-managed-application-runtime-check-');
    await writeFile(path.join(root, 'bun.lock'), 'lock');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          check: 'tsc --noEmit',
          test: 'bun test',
          'test:lifecycle': 'bun test lifecycle',
          build: 'bun build src/index.ts --outdir dist',
        },
      }),
    );
    const check = await checkManagedApplicationRuntime({
      projectRoot: root,
      declaration,
    });
    expect(check).toMatchObject({
      schema: 'managed-application-runtime-check/v1',
      applicationId: 'fixture-service',
      runtimeMode: 'pm2',
      rollback: 'previous-immutable-release',
    });
    expect(check.declarationSha256).toMatch(/^[0-9a-f]{64}$/);
    /* Nothing of the declaration is kept in the checkout: the check leaves the directory as it found it. */
    expect((await readdir(root)).sort()).toEqual(['bun.lock', 'package.json']);
    /* The negative control: a script the declaration names but the package lacks is refused. */
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { check: 'x', test: 'x', build: 'x' } }),
    );
    await expect(
      checkManagedApplicationRuntime({ projectRoot: root, declaration }),
    ).rejects.toThrow('package script is missing: test:lifecycle');
  });

  test('binds the passport to one exact runtime target, process and release SHA', async () => {
    const fixture = await createReleaseFixture();
    const preset = createManagedApplicationRuntimeComponentPreset(declaration);
    const project = defineReleaseProject({
      ...fixture.project,
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
      probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
      componentCommands: preset.commands,
      managedApplicationRuntime: declaration,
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
            id: 'api',
            kind: 'pm2',
            processName: 'fixture-api',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['health'],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          },
        ],
      },
    });
    const manifest = createProductionRuntimeManifest({
      placements: [],
      notApplicable: {},
      project,
      repositoryId: 'owner/consumer',
      releaseSha: fixture.sha,
      previousSha: null,
    });
    expect(manifest?.managedApplicationRuntime?.releaseSha).toBe(fixture.sha);
    expect(manifest?.managedApplicationRuntime?.declaration.runtime.mode).toBe('pm2');
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    const layout = createReleaseLayout(options);
    await prepareDeclaredReleaseRoot(layout.releaseRoot);
    const materialized = await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    const identityFile = path.join(
      layout.releaseRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
    expect(JSON.parse(await readFile(identityFile, 'utf8'))).toEqual(
      materialized?.managedApplicationRuntime,
    );
    expect(
      getReleaseProcessEnvironment(project, {
        sha: fixture.sha,
        releaseRoot: layout.releaseRoot,
        stateRoot: layout.stateRoot,
      })[RELEASE_IDENTITY_FILE_ENV],
    ).toBe(identityFile);
    await assertProductionRuntimeManifestForActivation({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    const tamperedIdentity = `${identityFile}.tampered`;
    await writeFile(tamperedIdentity, '{}');
    await rename(tamperedIdentity, identityFile);
    await expect(
      assertProductionRuntimeManifestForActivation({
        issuedPorts: undefined,
        placements: [],
        notApplicable: {},
        layout,
        project,
        repositoryId: FIXTURE_REPOSITORY_ID,
        previousSha: null,
      }),
    ).rejects.toThrow('runtime identity differs from the exact passport');

    expect(() =>
      defineReleaseProject({
        ...project,
        managedApplicationRuntime: {
          ...declaration,
          runtime: {
            mode: 'pm2',
            targetId: 'api',
            processName: 'another-process',
          },
        },
      }),
    ).toThrow('exact declared PM2 target');

    const managedSystemdDeclaration: ManagedApplicationRuntimeDeclaration = {
      ...declaration,
      runtime: { mode: 'systemd', targetId: 'worker' },
    };
    const managedSystemdPreset = createManagedApplicationRuntimeComponentPreset(
      managedSystemdDeclaration,
    );
    const fixtureProcess = fixture.project.processes[0];
    if (!fixtureProcess) throw new Error('Fixture process is missing');
    expect(() =>
      defineReleaseProject({
        ...fixture.project,
        observation: {
          enabled: true,
          deploymentId: 'primary',
          environment: 'production',
        },
        probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
        componentCommands: managedSystemdPreset.commands,
        managedApplicationRuntime: managedSystemdDeclaration,
        processes: [fixtureProcess, { ...fixtureProcess, name: 'other-worker' }],
        processSupervisor: {
          ...fixture.project.processSupervisor,
          runtimeBindings: {
            kind: 'systemd',
            processes: {
              'fixture-api': { unit: 'fixture-api.service' },
              'other-worker': { unit: 'other-worker.service' },
            },
          },
        },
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
              id: 'api',
              kind: 'systemd',
              unit: 'fixture-api.service',
              lifecycle: 'continuous',
              criticality: 'critical',
              probes: ['health'],
              resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            },
            {
              id: 'worker',
              kind: 'systemd',
              unit: 'other-worker.service',
              lifecycle: 'continuous',
              criticality: 'critical',
              probes: ['health'],
              resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            },
          ],
        },
      }),
    ).toThrow('exact declared process and systemd target');
  });
});

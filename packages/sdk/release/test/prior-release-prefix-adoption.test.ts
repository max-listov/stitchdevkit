import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  hasProvenPm2BootDefinition,
  isCanonicalPm2App,
  isEngineBoundPm2App,
  isStructurallyCanonical,
  parseManagedPm2Apps,
  pm2ReleaseBinding,
} from '../src/adapters/pm2-definition.ts';
import {
  parsePm2StopRow,
  pm2StopRowReleaseRoot,
  pm2StopRowReleaseSha,
  stopInstanceDigest,
} from '../src/adapters/pm2-stop-instance.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { SystemdSupervisorDriver } from '../src/adapters/systemd-host-driver.ts';
import {
  assertReleaseProcessBindingEnvironment,
  captureReleaseProcessBindingEnvironment,
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
} from '../src/contract/environment.ts';
import type { ManagedApplicationRuntimeDeclaration } from '../src/contract/managed-application-runtime.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import {
  readObservedReleaseBinding,
  readPriorReleaseEnvironmentPrefix,
} from '../src/contract/release-environment-prefix.ts';
import { readWireKit, resolveProcessWireServices } from '../src/contract/wire-kit.ts';
import { wireServiceSocketPath } from '../src/node/service/wire-service-socket.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { exactEnvironment, readBoundGeneration } from '../src/runtime/generation-read.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

const MANAGED_RUNTIME_DECLARATION: ManagedApplicationRuntimeDeclaration = {
  schema: 'managed-application-runtime-declaration/v1',
  roles: [],
  applicationId: 'example-app',
  componentId: 'example-api',
  processName: 'example-api',
  packageRoot: 'services/api',
  entrypoint: 'services/api/dist/index.js',
  artifactPaths: ['services/api/dist'],
  inputs: ['services/api/src/**'],
  runtime: { mode: 'systemd', targetId: 'example-api' },
  scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
  readinessProbeId: 'example-api-readiness',
  stateExporter: 'stitchkit-managed-server/v1',
  shutdown: { gracePeriodMs: 30_000, forceTimeoutMs: 5_000 },
};

const PRIOR_KIT_MANIFEST = {
  serviceSuffix: 'campaigns',
  endpointPath: '/wire',
  socketEnvironment: 'PRIOR_WIRE_SOCKET',
  descriptor: {
    bin: 'fixture-kit',
    args: ['descriptor', '{projectId}', '--out', '{out}'],
  },
};

async function installPriorKit(
  releaseRoot: string,
  pkgFields: Record<string, unknown>,
): Promise<void> {
  const kitRoot = path.join(releaseRoot, 'node_modules', 'fixture-kit');
  await mkdir(path.join(kitRoot, 'bin'), { recursive: true });
  await writeFile(path.join(kitRoot, 'bin', 'kit.js'), 'process.exit(0);\n');
  await writeFile(
    path.join(kitRoot, 'package.json'),
    JSON.stringify({
      name: 'fixture-kit',
      version: '1.0.0',
      bin: { 'fixture-kit': './bin/kit.js' },
      ...pkgFields,
    }),
  );
}

describe('prior release environment prefix resolution', () => {
  const sha = 'a'.repeat(40);
  const releaseRoot = `/srv/example-service/releases/${sha}`;
  const stateRoot = '/srv/example-service/state';

  test('detects a complete non-canonical triplet and keeps partial or canonical environments distinct', () => {
    expect(
      readPriorReleaseEnvironmentPrefix({
        PRIOR_RELEASE_SHA: sha,
        PRIOR_RELEASE_ROOT: releaseRoot,
        PRIOR_RELEASE_STATE_ROOT: stateRoot,
      }),
    ).toBe('PRIOR');
    expect(
      readObservedReleaseBinding({
        PRIOR_RELEASE_SHA: sha,
        PRIOR_RELEASE_ROOT: releaseRoot,
        PRIOR_RELEASE_STATE_ROOT: stateRoot,
      }),
    ).toEqual({
      prefix: 'PRIOR',
      canonical: false,
      sha,
      releaseRoot,
      stateRoot,
    });

    // A stray single *_RELEASE_SHA variable in an unmanaged app stays unbound.
    expect(readPriorReleaseEnvironmentPrefix({ APP_RELEASE_SHA: sha })).toBeNull();
    expect(readObservedReleaseBinding({ APP_RELEASE_SHA: sha })).toBeNull();

    // Canonical names always win over any other variable; mixed canonical/prior never falls back.
    expect(
      readPriorReleaseEnvironmentPrefix({
        DEVKIT_RELEASE_SHA: sha,
        PRIOR_RELEASE_SHA: sha,
        PRIOR_RELEASE_ROOT: releaseRoot,
        PRIOR_RELEASE_STATE_ROOT: stateRoot,
      }),
    ).toBeNull();

    expect(() =>
      readPriorReleaseEnvironmentPrefix({
        ALPHA_RELEASE_SHA: sha,
        ALPHA_RELEASE_ROOT: releaseRoot,
        ALPHA_RELEASE_STATE_ROOT: stateRoot,
        BETA_RELEASE_SHA: sha,
        BETA_RELEASE_ROOT: releaseRoot,
        BETA_RELEASE_STATE_ROOT: stateRoot,
      }),
    ).toThrow('Ambiguous prior release binding environment prefixes');
  });

  test('reads a prior wire-kit manifest key only when explicitly allowed for a historical release', async () => {
    const root = await tempRoot('prior-wire-kit-');
    await mkdir(path.join(root, 'services/api/dist'), { recursive: true });
    await installPriorKit(root, { 'prior-devkit': { wireService: PRIOR_KIT_MANIFEST } });
    const processDecl = {
      name: 'example-api',
      cwd: 'services/api',
      executable: 'services/api/dist/index.js',
      outputs: ['services/api/dist'],
      wireServices: [{ kit: 'fixture-kit', projectId: 'acme' }],
    };

    // New candidates must declare `stitchdevkit.wireService`.
    expect(() => resolveProcessWireServices({ releaseRoot: root }, processDecl)).toThrow(
      'wire-kit-manifest-absent',
    );
    expect(
      resolveProcessWireServices(
        { releaseRoot: root, allowPriorManifestKey: true },
        processDecl,
      ),
    ).toEqual([
      {
        id: 'acme.campaigns',
        descriptor: 'services/api/dist/.wire/acme.campaigns.json',
        endpointPath: '/wire',
        socketEnvironment: 'PRIOR_WIRE_SOCKET',
      },
    ]);

    // Multiple prior namespace keys are refused as ambiguous.
    const ambiguous = await tempRoot('prior-wire-kit-ambiguous-');
    await mkdir(path.join(ambiguous, 'services/api/dist'), { recursive: true });
    await installPriorKit(ambiguous, {
      'first-devkit': { wireService: PRIOR_KIT_MANIFEST },
      'second-devkit': { wireService: PRIOR_KIT_MANIFEST },
    });
    expect(() =>
      readWireKit('fixture-kit', path.join(ambiguous, 'services/api'), ambiguous, {
        allowPriorManifestKey: true,
      }),
    ).toThrow('wire-kit-manifest-ambiguous');
  });

  test('validates prior-prefix binding environment and wire socket only when opted in', async () => {
    const root = await tempRoot('prior-binding-env-');
    const relRoot = path.join(root, 'releases', sha);
    const stRoot = '/srv/example-service/state';
    await mkdir(path.join(relRoot, 'services/api/dist'), { recursive: true });
    await installPriorKit(relRoot, {
      'prior-devkit': { wireService: PRIOR_KIT_MANIFEST },
    });
    const firstProcess = portableProject.processes[0];
    if (!firstProcess) throw new Error('Portable fixture process missing');
    const baseProject = defineReleaseProject({
      ...portableProject,
      runtimeRoot: root,
      processes: [
        {
          ...firstProcess,
          wireServices: [{ kit: 'fixture-kit', projectId: 'acme' }],
        },
      ],
    });
    const project = {
      ...baseProject,
      managedApplicationRuntime: MANAGED_RUNTIME_DECLARATION,
    };
    const socket = wireServiceSocketPath({
      sha,
      stateRoot: stRoot,
      process: 'example-api',
      service: {
        id: 'acme.campaigns',
        descriptor: 'services/api/dist/.wire/acme.campaigns.json',
        endpointPath: '/wire',
        socketEnvironment: 'PRIOR_WIRE_SOCKET',
      },
    });
    const identityFile = path.join(
      relRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
    const priorEnv = {
      PRIOR_RELEASE_SHA: sha,
      PRIOR_RELEASE_ROOT: relRoot,
      PRIOR_RELEASE_STATE_ROOT: stRoot,
      PRIOR_RELEASE_IDENTITY_FILE: identityFile,
      RUNTIME_DATA_ROOT: stRoot,
      PRIOR_WIRE_SOCKET: socket,
    };

    // Default (canonical) mode refuses prior-prefix environments.
    expect(() =>
      assertReleaseProcessBindingEnvironment(
        project,
        'example-api',
        { sha, releaseRoot: relRoot, stateRoot: stRoot },
        priorEnv,
      ),
    ).toThrow();

    expect(
      assertReleaseProcessBindingEnvironment(
        project,
        'example-api',
        { sha, releaseRoot: relRoot, stateRoot: stRoot },
        priorEnv,
        { allowPriorReleasePrefix: true },
      ),
    ).toEqual(priorEnv);
    expect(
      captureReleaseProcessBindingEnvironment(
        project,
        'example-api',
        { sha, releaseRoot: relRoot, stateRoot: stRoot },
        { ...priorEnv, UNRELATED_SECRET: 'hidden' },
        { allowPriorReleasePrefix: true },
      ),
    ).toEqual(priorEnv);
  });

  test('parses prior-prefix PM2 rows, refuses canonical target claims, and tracks prior binding in stop digests', async () => {
    const root = await tempRoot('prior-pm2-row-');
    const relRoot = path.join(root, 'releases', sha);
    const stRoot = path.join(root, 'state');
    await mkdir(relRoot, { recursive: true });
    const project = defineReleaseProject({ ...portableProject, runtimeRoot: root });
    const context = {
      project,
      sha,
      releaseRoot: relRoot,
      currentLink: path.join(root, 'current'),
      stateRoot: stRoot,
    };
    const generation = createRuntimeGeneration(context, 'example-api');
    const priorEnv = {
      PRIOR_RELEASE_SHA: sha,
      PRIOR_RELEASE_ROOT: relRoot,
      PRIOR_RELEASE_STATE_ROOT: stRoot,
      RUNTIME_DATA_ROOT: stRoot,
    };
    const rawRow = {
      name: 'example-api',
      pm_id: 4,
      pid: 4242,
      pm2_env: {
        status: 'online',
        restart_time: 0,
        pm_uptime: 1000,
        pm_cwd: generation.boot.cwd,
        pm_exec_path: generation.boot.executable,
        exec_interpreter: 'none',
        exec_mode: 'fork_mode',
        log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
        args: [],
        pm_out_log_path: path.join(stRoot, generation.process.logs.out),
        pm_err_log_path: path.join(stRoot, generation.process.logs.error),
        pm_log_path: path.join(stRoot, generation.process.logs.combined),
        ...priorEnv,
      },
    };

    const [parsed] = parseManagedPm2Apps(project, [rawRow]);
    expect(parsed).toBeDefined();
    if (!parsed) throw new Error('Parsed PM2 row missing');
    expect(isEngineBoundPm2App(parsed)).toBe(true);
    expect(pm2ReleaseBinding(parsed)).toEqual({
      prefix: 'PRIOR',
      canonical: false,
      sha,
      releaseRoot: relRoot,
      stateRoot: stRoot,
    });

    // A prior-prefix row is never structurally canonical or canonical against a new DEVKIT target.
    expect(isStructurallyCanonical(context, parsed)).toBe(false);
    expect(isCanonicalPm2App(context, parsed)).toBe(false);
    expect(
      hasProvenPm2BootDefinition(context, parsed, {
        sha,
        releaseRoot: relRoot,
        runtimeGeneration: generation,
        outputs: {},
      }),
    ).toBe(false);

    // Against its authenticated retained prior-prefix binding, its boot definition IS proven.
    expect(
      isCanonicalPm2App(context, parsed, {
        sha,
        releaseRoot: relRoot,
        runtimeGeneration: generation,
        releaseEnvironment: priorEnv,
        outputs: {},
      }),
    ).toBe(true);

    // Partial DEVKIT metadata beside a prior prefix is still refused as partial DevKit metadata.
    expect(() =>
      parseManagedPm2Apps(project, [
        {
          ...rawRow,
          pm2_env: { ...rawRow.pm2_env, DEVKIT_RELEASE_SHA: sha },
        },
      ]),
    ).toThrow('Partial DevKit release binding metadata');

    // Stop row preserves prior release binding and changes digest when prior SHA/root changes.
    const stopRow = parsePm2StopRow(rawRow);
    expect(pm2StopRowReleaseSha(stopRow)).toBe(sha);
    expect(pm2StopRowReleaseRoot(stopRow)).toBe(relRoot);
    const alteredStopRow = parsePm2StopRow({
      ...rawRow,
      pm2_env: { ...rawRow.pm2_env, PRIOR_RELEASE_SHA: 'b'.repeat(40) },
    });
    expect(stopInstanceDigest(stopRow)).not.toBe(stopInstanceDigest(alteredStopRow));

    // Without a retained `.release.json`, a prior prefix is refused even for the current SHA.
    await expect(
      readBoundGeneration(
        context,
        'example-api',
        { sha, releaseRoot: relRoot },
        undefined,
        { priorReleasePrefix: 'PRIOR' },
      ),
    ).rejects.toThrow('Historical runtime generation is unproven');

    // A retained `.release.json` carrying canonical DEVKIT_RELEASE_* refuses a mismatched prior prefix.
    await writeFile(
      path.join(relRoot, '.release.json'),
      JSON.stringify({
        sha,
        runtimeGenerations: { 'example-api': generation },
        processActivation: {
          bindings: {
            'example-api': {
              sha,
              releaseRoot: relRoot,
              outputs: {},
              runtimeGeneration: generation,
              releaseEnvironment: {
                DEVKIT_RELEASE_SHA: sha,
                DEVKIT_RELEASE_ROOT: relRoot,
                DEVKIT_RELEASE_STATE_ROOT: stRoot,
                RUNTIME_DATA_ROOT: stRoot,
              },
            },
          },
        },
      }),
    );
    await expect(
      readBoundGeneration(
        context,
        'example-api',
        { sha, releaseRoot: relRoot },
        undefined,
        { priorReleasePrefix: 'PRIOR' },
      ),
    ).rejects.toThrow('Historical release binding prefix is unproven');

    // When `.release.json` authenticates the same prior prefix, readBoundGeneration and exactEnvironment accept it.
    await writeFile(
      path.join(relRoot, '.release.json'),
      JSON.stringify({
        sha,
        runtimeGenerations: { 'example-api': generation },
        processActivation: {
          bindings: {
            'example-api': {
              sha,
              releaseRoot: relRoot,
              outputs: {},
              runtimeGeneration: generation,
              releaseEnvironment: priorEnv,
            },
          },
        },
      }),
    );
    const bound = await readBoundGeneration(
      context,
      'example-api',
      { sha, releaseRoot: relRoot },
      undefined,
      { priorReleasePrefix: 'PRIOR' },
    );
    expect(bound.bindingEnvironment).toEqual(priorEnv);
    expect(
      await exactEnvironment(context, 'example-api', {
        sha,
        releaseRoot: relRoot,
        runtimeGeneration: generation,
        releaseEnvironment: priorEnv,
      }),
    ).toEqual(priorEnv);
  });

  test('systemd supervisor observes an authenticated prior-prefix predecessor and forces reconcile to DEVKIT_RELEASE_*', async () => {
    const root = await tempRoot('prior-systemd-');
    const oldSha = '1'.repeat(40);
    const newSha = '2'.repeat(40);
    const oldRoot = path.join(root, 'releases', oldSha);
    const newRoot = path.join(root, 'releases', newSha);
    const stRoot = path.join(root, 'state');
    await mkdir(path.join(oldRoot, 'services/api/dist'), { recursive: true });
    await mkdir(path.join(newRoot, 'services/api/dist'), { recursive: true });
    await mkdir(stRoot, { recursive: true });

    let liveEnv: Record<string, string> = {};
    let liveCwd = '';
    let liveExec = '';
    let livePid = 1111;
    const written: { env: Record<string, string> | null } = { env: null };

    const driver: SystemdSupervisorDriver = {
      async observe(unit) {
        return {
          unit,
          loadState: 'loaded',
          activeState: 'active',
          state: 'active',
          subState: 'running',
          pid: livePid,
          restartCount: 0,
          startedAt: 1000,
          startTime: {
            status: 'known',
            value: 1000,
            domain: 'unix-epoch',
            unit: 'milliseconds',
          },
          runtime: {
            cwd: liveCwd,
            executable: liveExec,
            argv: [liveExec],
            environment: liveEnv,
          },
        };
      },
      async writeBinding(_context, _name, environment) {
        written.env = { ...environment };
      },
      async stop() {},
      async start() {
        livePid += 1;
        if (written.env) {
          liveEnv = { ...written.env };
          liveCwd = path.join(written.env.DEVKIT_RELEASE_ROOT ?? '', 'services/api');
          liveExec = path.join(
            written.env.DEVKIT_RELEASE_ROOT ?? '',
            'services/api/dist/index.js',
          );
        }
      },
      async restart() {
        await this.start?.('example-api.service');
      },
    };

    const supervisor = createSystemdSupervisor({
      processes: { 'example-api': { unit: 'example-api.service' } },
      driver,
      stabilityWindowMs: 10,
      pollIntervalMs: 5,
    });
    const firstProcess = portableProject.processes[0];
    if (!firstProcess) throw new Error('Portable fixture process missing');
    const project = {
      ...defineReleaseProject({
        ...portableProject,
        runtimeRoot: root,
        processes: [firstProcess],
        processSupervisor: supervisor,
      }),
      managedApplicationRuntime: MANAGED_RUNTIME_DECLARATION,
    };
    const oldContext = {
      project,
      sha: oldSha,
      releaseRoot: oldRoot,
      currentLink: path.join(root, 'current'),
      stateRoot: stRoot,
    };
    const newContext = {
      project,
      sha: newSha,
      releaseRoot: newRoot,
      currentLink: path.join(root, 'current'),
      stateRoot: stRoot,
    };
    const oldGeneration = createRuntimeGeneration(oldContext, 'example-api');
    const newGeneration = createRuntimeGeneration(newContext, 'example-api');
    const oldIdentity = path.join(
      oldRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
    const oldEnv = {
      PRIOR_RELEASE_SHA: oldSha,
      PRIOR_RELEASE_ROOT: oldRoot,
      PRIOR_RELEASE_STATE_ROOT: stRoot,
      PRIOR_RELEASE_IDENTITY_FILE: oldIdentity,
      RUNTIME_DATA_ROOT: stRoot,
    };
    await writeFile(
      path.join(oldRoot, '.release.json'),
      JSON.stringify({
        sha: oldSha,
        runtimeGenerations: { 'example-api': oldGeneration },
        processActivation: {
          bindings: {
            'example-api': {
              sha: oldSha,
              releaseRoot: oldRoot,
              outputs: {},
              runtimeGeneration: oldGeneration,
              releaseEnvironment: oldEnv,
            },
          },
        },
      }),
    );

    liveEnv = { ...oldEnv };
    liveCwd = oldGeneration.boot.cwd;
    liveExec = oldGeneration.boot.executable;

    const before = await supervisor.inspect(newContext);
    expect(before['example-api']?.definitionCanonical).toBe(true);
    expect(before['example-api']?.releaseSha).toBe(oldSha);
    expect(before['example-api']?.releaseEnvironment).toEqual(oldEnv);

    // Even for sameRelease on the old SHA, plan must force reconcile off the prior prefix.
    const samePlan = await supervisor.plan(oldContext, {
      sameRelease: true,
      previouslyVerified: true,
      selectedProcesses: ['example-api'],
      bindings: {
        'example-api': {
          sha: oldSha,
          releaseRoot: oldRoot,
          outputs: {},
          runtimeGeneration: oldGeneration,
        },
      },
    });
    expect(samePlan['example-api']).toEqual({
      action: 'reconcile',
      reason: 'definition-drift',
    });

    const newIdentity = path.join(
      newRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
    const newEnv = {
      DEVKIT_RELEASE_SHA: newSha,
      DEVKIT_RELEASE_ROOT: newRoot,
      DEVKIT_RELEASE_STATE_ROOT: stRoot,
      DEVKIT_RELEASE_IDENTITY_FILE: newIdentity,
      RUNTIME_DATA_ROOT: stRoot,
    };
    let switched = false;
    const result = await supervisor.activate(newContext, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api'],
      actions: { 'example-api': 'reconcile' },
      before,
      bindings: {
        'example-api': {
          sha: newSha,
          releaseRoot: newRoot,
          outputs: {},
          runtimeGeneration: newGeneration,
          releaseEnvironment: newEnv,
        },
      },
      async switchCurrent() {
        switched = true;
      },
    });
    expect(switched).toBe(true);
    expect(written.env).toEqual(newEnv);
    expect(result.after['example-api']?.releaseEnvironment).toEqual(newEnv);
    expect(result.after['example-api']?.definitionCanonical).toBe(true);
  });
});

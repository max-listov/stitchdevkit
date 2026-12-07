import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { operationalChecks } from '../../src/doctor-operational-checks.ts';
import { canonicalJson } from '../../src/index.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import type { SystemdSupervisorDriver } from '../src/adapters/systemd-host-driver.ts';
import { observeAll } from '../src/adapters/systemd-observation.ts';
import { assertDeclaredEnvironmentIsRead } from '../src/build/hermetic-build.ts';
import { MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH } from '../src/contract/environment.ts';
import { barePortEnvironmentName } from '../src/contract/port-variable.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import {
  declaredNodePortsByVariable,
  deploymentPortRequests,
} from '../src/deployment/placement.ts';
import { installActivationRoutes } from '../src/engine/stages/activate-routes.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';

const tempRoot = temporaryRoots();
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');

async function createTwoProcessNextStartRepo(mode: 'pm2' | 'systemd') {
  const root = await tempRoot(`managed-next-start-${mode}-`);
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await mkdir(path.join(root, 'apps/api'), { recursive: true });
  await mkdir(path.join(root, 'apps/web'), { recursive: true });
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));

  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'two-role-next', version: '1.0.0', private: true }),
  );
  await writeFile(path.join(root, 'bun.lock'), '{ "lockfileVersion": 1 }\n');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      identity: {
        project: 'two-role-next',
        repositoryId: 'example/two-role-next',
      },
    }),
  );

  const runtimeBlock =
    mode === 'systemd'
      ? `{
          mode: 'systemd',
          runtimeRoot: '/srv/two-role-next',
          environmentFile: '/etc/two-role-next.env',
          unit: 'two-role-next-api.service',
          launcher: '/usr/local/bin/bun',
          user: 'svc',
          group: 'svc',
          probe: { kind: 'http', url: 'http://127.0.0.1:4010/health', timeoutMs: 10000 },
        }`
      : `{
          mode: 'pm2',
          runtimeRoot: '/srv/two-role-next',
          environmentFile: '/etc/two-role-next.env',
        }`;

  await writeFile(
    path.join(root, 'scripts/release/project-config.ts'),
    [
      `import { bunApiRole, defineManagedApplicationRelease, nextAppRole } from ${JSON.stringify(RELEASE_INDEX)};`,
      'export const managedApplicationRelease = defineManagedApplicationRelease({',
      '  application: {',
      "    id: 'two-role-next',",
      "    entrypoint: 'apps/api/dist/index.js',",
      "    inputs: ['apps/**'],",
      "    outputs: ['apps/api/dist', 'apps/web/.next'],",
      "    scripts: { check: 'check', test: 'test', build: 'build' },",
      '    resourceBudget: { memoryMb: 1024, cpuPercent: 200 },',
      '    roles: [',
      '      bunApiRole({',
      "        id: 'api',",
      "        dir: 'apps/api',",
      '        port: 4010,',
      `        mode: '${mode}',`,
      ...(mode === 'systemd' ? ["        unit: 'two-role-next-api.service',"] : []),
      '      }),',
      '      nextAppRole({',
      "        id: 'web',",
      "        dir: 'apps/web',",
      '        port: 3010,',
      `        mode: '${mode}',`,
      ...(mode === 'pm2' ? ["        interpreter: '/usr/local/bin/bun',"] : []),
      "        interpreterArgs: ['--bun'],",
      ...(mode === 'systemd' ? ["        unit: 'two-role-next-web.service',"] : []),
      '      }),',
      '    ],',
      `    runtime: ${runtimeBlock},`,
      '  },',
      '  project: {',
      "    branch: 'main',",
      "    sshHost: 'prod.example.invalid',",
      "    githubWorkflow: 'deploy.yml',",
      "    repositoryRoot: '/srv/two-role-next/repo.git',",
      "    stateDirectories: ['logs', 'runtime'],",
      "    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\\\bReferenceError\\\\b'] },",
      '  },',
      '});',
      '',
    ].join('\n'),
  );
  return root;
}

describe('Task 1 end-to-end devkit-release explain, devkit-doctor, placement, routes, systemd observation & restart timeout', () => {
  test('two-process bunApiRole + nextAppRole (bun --bun next start, no standalone) passes devkit-release explain and devkit-doctor in both pm2 and systemd modes', async () => {
    const realDevkitRoot = await realpath(devkitPackageRoot);
    const version = devkitVersion();
    const modes: ReadonlyArray<'pm2' | 'systemd'> = ['pm2', 'systemd'];
    for (const mode of modes) {
      const root = await createTwoProcessNextStartRepo(mode);
      const explainLines: string[] = [];
      const logSpy = spyOn(console, 'log').mockImplementation((...items: unknown[]) => {
        explainLines.push(items.map(String).join(' '));
      });
      try {
        await runDevkitRelease({
          cwd: root,
          program: path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts'),
          args: ['explain'],
          devkit: {
            verify: async () => ({
              source: 'npm',
              version,
              installedPaths: [realDevkitRoot],
            }),
          },
        });
      } finally {
        logSpy.mockRestore();
      }
      const explained = JSON.parse(explainLines.join('\n'));
      expect(explained.id).toBe('two-role-next');
      expect(explained.environmentNames.ports).toEqual(['api:PORT', 'web:PORT']);
      expect(explained.processes[1].executable).toBe('apps/web/node_modules/.bin/next');
      if (mode === 'pm2') {
        expect(explained.processes[1].args).toEqual(['start']);
        expect(explained.processes[1].interpreterArgs).toEqual(['--bun']);
      } else {
        const webBoot =
          explained.processSupervisor.runtimeBindings.processes['two-role-next-web'].boot;
        expect(webBoot.args).toEqual(['start']);
        expect(webBoot.launcherArgs).toEqual(['--bun']);
      }

      const checks = await operationalChecks(root, undefined);
      const nextjsCheck = checks.find((check) => check.id === 'nextjs-runtime-contract');
      expect(nextjsCheck?.status).toBe('passed');
    }
  }, 60_000);

  test('placement.ts and activate-routes.ts resolve shared PORT via target-scoped <roleId>:PORT and refuse colliding ports', async () => {
    const managed = defineManagedApplicationRelease({
      application: {
        id: 'shared-port-app',
        entrypoint: 'apps/api/dist/index.js',
        inputs: ['apps/**'],
        outputs: ['apps/api/dist', 'apps/web/.next'],
        scripts: { check: 'check', test: 'test', build: 'build' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        roles: [
          bunApiRole({ id: 'api', dir: 'apps/api', port: 4100 }),
          nextAppRole({ id: 'web', dir: 'apps/web', port: 3100 }),
        ],
        runtime: {
          mode: 'pm2',
          runtimeRoot: '/srv/shared-port-app',
          environmentFile: '/etc/shared-port-app.env',
        },
      },
      project: {
        branch: 'main',
        sshHost: 'prod.example.invalid',
        githubWorkflow: 'deploy.yml',
        repositoryRoot: '/srv/shared-port-app/repo.git',
        stateDirectories: ['logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
    });

    const placements = [
      {
        domain: 'api.example.invalid',
        environment: 'production',
        target: 'api',
        port: 4100,
      },
      {
        domain: 'web.example.invalid',
        environment: 'production',
        target: 'web',
        port: 3100,
      },
    ];
    const ports = declaredNodePortsByVariable({
      project: managed.project,
      placements,
      environment: 'production',
    });
    expect([...ports.entries()]).toEqual([
      ['api:PORT', 4100],
      ['web:PORT', 3100],
    ]);
    expect(
      deploymentPortRequests({
        project: managed.project,
        placements,
        environment: 'production',
      }),
    ).toEqual({ 'api:PORT': 4100, 'web:PORT': 3100 });

    // Negative control: same port assigned to both roles refuses
    expect(() =>
      declaredNodePortsByVariable({
        project: managed.project,
        placements: [
          {
            domain: 'api.example.invalid',
            environment: 'production',
            target: 'api',
            port: 4100,
          },
          {
            domain: 'web.example.invalid',
            environment: 'production',
            target: 'web',
            port: 4100,
          },
        ],
        environment: 'production',
      }),
    ).toThrow('runtime-placement-conflicting-variables');

    // activate-routes.ts resolves target-scoped `api:PORT` / `web:PORT` when route declares bare `upstreamPortEnvironmentName: 'PORT'`
    const routeRoot = await tempRoot('activate-routes-scoped-port-');
    const includeRoot = path.join(routeRoot, 'nginx');
    const stateRoot = path.join(routeRoot, 'state');
    await mkdir(includeRoot, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    const writtenFragments: string[] = [];
    const routeIdentity: Parameters<
      typeof registerHostAppsDeployment
    >[0]['manifest']['identity'] = {
      schemaVersion: 1,
      projectId: 'shared-port-app',
      deploymentId: 'primary',
      environment: 'production',
    };
    const outcomes = await installActivationRoutes({
      identity: routeIdentity,
      manifest: {
        routes: [
          {
            id: 'api-route',
            targetId: 'api',
            domains: ['api.example.invalid'],
            pathPrefix: '/',
            exposure: 'public',
            tls: { owner: 'none' },
            listeners: [{ port: 80, tls: false }],
            upstream: 'http://127.0.0.1:4100',
            upstreamPortEnvironmentName: 'PORT',
          },
          {
            id: 'web-route',
            targetId: 'web',
            domains: ['web.example.invalid'],
            pathPrefix: '/',
            exposure: 'public',
            tls: { owner: 'none' },
            listeners: [{ port: 80, tls: false }],
            upstream: 'http://127.0.0.1:3100',
            upstreamPortEnvironmentName: 'PORT',
          },
        ],
      },
      stateRoot,
      issuedPorts: { 'api:PORT': '4910', 'web:PORT': '3910' },
      ownership: {
        includeRoot,
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({
            identity: routeIdentity,
            domains: ['api.example.invalid'],
          }),
          NodeRouteDomainPolicySchema.parse({
            identity: routeIdentity,
            domains: ['web.example.invalid'],
          }),
        ],
        exposureAddresses: { public: '0.0.0.0' },
        credentialRoots: [],
      },
      driver: {
        async readFragment() {
          return null;
        },
        async writeFragment(_file: string, contents: string) {
          writtenFragments.push(contents);
        },
        async removeFragment() {},
        async effectiveConfig() {
          return { status: 'ok', text: '', files: new Map() };
        },
        async test() {
          return { ok: true };
        },
        async reload() {},
      },
    });
    expect(outcomes).toHaveLength(2);
    expect(writtenFragments.join('\n')).toContain('127.0.0.1:4910');
    expect(writtenFragments.join('\n')).toContain('127.0.0.1:3910');
  });

  test('systemd-observation.ts enforces boot.interpreterArgs (--bun) in expectedArgv and executableCanonical', async () => {
    const root = await tempRoot('systemd-obs-preargs-');
    const sha = 'a'.repeat(40);
    const releaseRoot = path.join(root, 'releases', sha);
    await mkdir(path.join(releaseRoot, 'apps/web/node_modules/.bin'), {
      recursive: true,
    });
    await mkdir(path.join(releaseRoot, 'apps/web/.next'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, 'apps/web/node_modules/.bin/next'),
      '#!/bin/sh\n',
    );
    await writeFile(path.join(releaseRoot, 'apps/web/.next/BUILD_ID'), 'build-1\n');

    const managed = defineManagedApplicationRelease({
      application: {
        id: 'obs-next',
        entrypoint: 'apps/web/node_modules/.bin/next',
        inputs: ['apps/web/**'],
        outputs: ['apps/web/.next'],
        scripts: { check: 'check', test: 'test', build: 'build' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        roles: [
          nextAppRole({
            id: 'web',
            dir: 'apps/web',
            port: 3200,
            mode: 'systemd',
            unit: 'obs-next-web.service',
            interpreterArgs: ['--bun'],
          }),
        ],
        runtime: {
          mode: 'systemd',
          runtimeRoot: root,
          environmentFile: '/etc/obs-next.env',
          unit: 'obs-next-web.service',
          launcher: '/usr/local/bin/bun',
          user: 'svc',
          group: 'svc',
          probe: {
            kind: 'http',
            url: 'http://127.0.0.1:3200/api/health',
            timeoutMs: 10_000,
          },
        },
      },
      project: {
        branch: 'main',
        sshHost: 'prod.example.invalid',
        githubWorkflow: 'deploy.yml',
        repositoryRoot: path.join(root, 'repo.git'),
        stateDirectories: ['logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
    });

    const proc = managed.project.processes[0];
    if (!proc) throw new Error('expected web process');
    const ctx = {
      project: managed.project,
      sha,
      releaseRoot,
      currentLink: path.join(root, 'current'),
      stateRoot: path.join(root, 'state'),
    };
    const generation = createRuntimeGeneration(ctx, proc.name);

    const makeDriver = (argv: string[]): SystemdSupervisorDriver => ({
      async observe(unit) {
        return {
          unit,
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          state: 'active',
          pid: 9999,
          restartCount: 0,
          startedAt: 1000,
          runtime: {
            executable: '/usr/local/bin/bun',
            argv,
            cwd: generation.boot.cwd,
            environment: {
              DEVKIT_RELEASE_SHA: sha,
              DEVKIT_RELEASE_ROOT: releaseRoot,
              DEVKIT_RELEASE_PROCESS: proc.name,
              DEVKIT_RELEASE_GENERATION: generation.digest,
              DEVKIT_RELEASE_STATE_ROOT: path.join(root, 'state'),
              DEVKIT_RELEASE_IDENTITY_FILE: path.join(
                releaseRoot,
                MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
              ),
              NODE_ENV: 'production',
            },
          },
        };
      },
      async installUnit() {
        return {
          unit: 'obs-next-web.service',
          previousContents: null,
          wasEnabled: false,
        };
      },
      async commitUnits() {},
      async restoreUnit() {},
      async writeBinding() {},
      async start() {},
      async restart() {},
      async stop() {},
    });

    const bindings = { [proc.name]: { unit: 'obs-next-web.service' } };

    // Positive control: argv includes --bun before next binary
    const good = await observeAll(
      ctx,
      bindings,
      makeDriver(['/usr/local/bin/bun', '--bun', generation.boot.executable, 'start']),
    );
    expect(good.definitionMismatches[proc.name]).toEqual([]);

    // Negative control: argv missing --bun reports executable + arguments mismatch
    const bad = await observeAll(
      ctx,
      bindings,
      makeDriver(['/usr/local/bin/bun', generation.boot.executable, 'start']),
    );
    expect(bad.definitionMismatches[proc.name]).toContain('executable');
    expect(bad.definitionMismatches[proc.name]).toContain('arguments');
  });

  test('external process.executable outside outputs satisfies barePortEnvironmentName scan and fails closed when unread', async () => {
    const root = await tempRoot('env-scan-external-exec-');
    await mkdir(path.join(root, 'apps/web/.next'), { recursive: true });
    await mkdir(path.join(root, 'apps/web/node_modules/.bin'), { recursive: true });
    await writeFile(path.join(root, 'apps/web/.next/manifest.json'), '{}');
    await writeFile(
      path.join(root, 'apps/web/node_modules/.bin/next'),
      'const port = process.env.PORT;\n',
    );

    const names = [barePortEnvironmentName('web:PORT')];
    expect(names).toEqual(['PORT']);

    // Positive control: scanning outputs + external executable finds PORT
    const found = await assertDeclaredEnvironmentIsRead({
      outputs: [
        { root, output: 'apps/web/.next' },
        { root, output: 'apps/web/node_modules/.bin/next' },
      ],
      names,
    });
    expect(found.status).toBe('read');

    // Negative control: scanning only outputs (without external executable) fails closed
    const missing = await assertDeclaredEnvironmentIsRead({
      outputs: [{ root, output: 'apps/web/.next' }],
      names,
    });
    expect(missing.status).toBe('refused');
  });

  test('host-apps restart honors per-role boot.stopTimeoutMs (+30s margin) when invoking driver.restart', async () => {
    const root = await tempRoot('host-apps-restart-timeout-');
    const runtimeRoot = path.join(root, 'runtime');
    const catalogFile = path.join(root, 'catalog.json');
    const sha = 'b'.repeat(40);
    const releaseRoot = path.join(runtimeRoot, 'releases', sha);
    await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });

    const manifest = ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'slow-stop-app',
        deploymentId: 'primary',
        environment: 'production',
      },
      repositoryId: 'example/slow-stop-app',
      releaseSha: sha,
      rollbackIdentity: null,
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
          unit: 'slow-stop-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 100 },
          operator: {
            app: 'slow-stop-app',
            process: 'api',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'c'.repeat(64),
              executable: 'dist/index.js',
              cwd: '.',
              environmentFile: 'runtime/api.env',
              stopTimeoutMs: 120_000,
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:4200/health',
                timeoutMs: 5_000,
              },
            },
          },
        },
      ],
      routes: [],
    });
    const manifestJson = canonicalJson(manifest);
    await writeFile(
      path.join(releaseRoot, '.release/runtime-manifest.json'),
      manifestJson,
    );
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: manifest.identity,
            releaseSha: sha,
            manifestSha256: createHash('sha256').update(manifestJson).digest('hex'),
            activatedAt: '2026-12-07T18:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot,
      manifest,
      registeredAt: '2026-12-07T18:00:00.000Z',
    });

    const restartTimeouts: Array<number | undefined> = [];
    const obs: HostAppsSystemdObservation = {
      unit: 'slow-stop-api.service',
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      result: 'success',
      pid: 3333,
      invocationId: '0123456789abcdef0123456789abcdef',
      restarts: 0,
      activeEnterTimestampMonotonic: 10_000_000,
      cpuUsageNSec: 100_000_000n,
      memoryCurrentBytes: 32 * 1024 * 1024,
      memoryPeakBytes: 32 * 1024 * 1024,
      memoryHighBytes: null,
      memoryLimitBytes: 256 * 1024 * 1024,
      memorySwapLimitBytes: 0,
      cpuQuotaPercent: 100,
      tasksCurrent: 4,
      tasksMax: 64,
      oomPolicy: 'stop',
      killMode: 'control-group',
      restart: 'on-failure',
      workingDirectory: releaseRoot,
      restartDelayMs: 1_000,
      startLimitIntervalMs: 10_000,
      startLimitBurst: 5,
    };
    const driver: HostAppsDriver = {
      async observe() {
        return obs;
      },
      async observeMany(units) {
        return new Map(units.map((unit) => [unit, obs]));
      },
      async restart(_unit, options) {
        restartTimeouts.push(options?.timeoutMs);
      },
      async journal() {
        return { status: 'ok', lines: [], cursor: '' };
      },
      async proveBoot() {
        return true;
      },
      async start() {},
      async probe() {
        return true;
      },
    };
    const operator = createHostAppsOperator({
      catalogFile,
      driver,
      now: () => new Date('2026-12-07T18:00:01.000Z'),
      readUptimeSeconds: async () => 500,
    });
    const before = await operator.snapshot();
    const row = before.rows[0];
    if (!row?.instance) throw new Error('expected observed systemd row with instance');
    const res = await operator.restart(
      row.selector,
      {
        selector: row.selector,
        catalogRevision: before.catalogRevision,
        revisionSha256: before.revisionSha256,
        releaseSha: row.releaseSha,
        instance: row.instance,
      },
      { timeoutMs: 30_000 },
    );
    expect(res.status).toBe('restarted');
    expect(restartTimeouts).toEqual([150_000]);
  });
});

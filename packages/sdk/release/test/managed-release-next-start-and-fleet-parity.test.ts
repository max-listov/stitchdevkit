import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { pm2Launch } from '../src/adapters/pm2-launch.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { getReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { resolveNodeBinding } from '../src/engine/node-binding.ts';
import {
  adoptManagedApplicationRelease,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';

const tempRoot = temporaryRoots();

const PM2 = {
  mode: 'pm2',
  runtimeRoot: '/srv/fleet-app',
  environmentFile: '/etc/fleet-app.env',
} satisfies { mode: 'pm2'; runtimeRoot: string; environmentFile: string };

const SYSTEMD = {
  mode: 'systemd',
  runtimeRoot: '/srv/fleet-app',
  environmentFile: '/etc/fleet-app.env',
  launcher: '/usr/local/bin/bun',
  user: 'appuser',
  group: 'appuser',
} satisfies {
  mode: 'systemd';
  runtimeRoot: string;
  environmentFile: string;
  launcher: string;
  user: string;
  group: string;
};

const PROJECT = {
  branch: 'main',
  sshHost: 'prod.example.invalid',
  githubWorkflow: 'deploy.yml',
  repositoryRoot: '/srv/fleet-app/repo.git',
  stateDirectories: ['logs', 'runtime'],
  runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
};

const SCRIPTS = {
  check: 'check',
  test: 'test',
  build: 'build',
};

async function writeJson(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

describe('managed release next-start, launcherArgs, shared PORT, and fleet role parity', () => {
  test('two-process bunApiRole + nextAppRole (next start, --bun, shared PORT) works in both PM2 and systemd', async () => {
    const sharedRoles = (mode: 'pm2' | 'systemd') => [
      bunApiRole({
        id: 'backend',
        dir: 'apps/backend',
        port: 4_001,
        portEnvironmentName: 'PORT',
        mode,
        ...(mode === 'systemd' ? { unit: 'fleet-backend.service' } : {}),
        interpreter: '/usr/local/bin/bun',
        resourceBudget: { memoryMb: 1024, cpuPercent: 200 },
        stopTimeoutMs: 45_000,
        statePathsEnv: { DATA_DIR: '/var/lib/fleet-app/backend-data' },
      }),
      nextAppRole({
        id: 'frontend',
        dir: 'apps/frontend',
        port: 3_001,
        portEnvironmentName: 'PORT',
        mode,
        ...(mode === 'systemd' ? { unit: 'fleet-frontend.service' } : {}),
        interpreter: '/usr/local/bin/bun',
        interpreterArgs: ['--bun'],
        dependsOn: ['backend'],
        resourceBudget: { memoryMb: 2048, cpuPercent: 250 },
        stopTimeoutMs: 310_000,
        statePathsEnv: { DATA_DIR: '/var/lib/fleet-app/frontend-data' },
      }),
    ];

    const pm2 = defineManagedApplicationRelease({
      application: {
        id: 'fleet-app',
        scripts: SCRIPTS,
        runtime: PM2,
        resourceBudget: { memoryMb: 512, cpuPercent: 200 },
        roles: sharedRoles('pm2'),
      },
      project: PROJECT,
    });

    expect(pm2.project.environmentNames?.ports).toEqual([
      'backend:PORT',
      'frontend:PORT',
    ]);
    expect(pm2.project.managedApplicationRuntime?.scripts.lifecycle).toBeUndefined();
    expect(pm2.project.componentCommands?.gates['fleet-app-lifecycle']).toBeUndefined();

    const pm2Frontend = pm2.project.processes.find(
      (p) => p.name === 'fleet-app-frontend',
    );
    expect(pm2Frontend).toMatchObject({
      executable: 'apps/frontend/node_modules/.bin/next',
      args: ['start'],
      interpreter: '/usr/local/bin/bun',
      interpreterArgs: ['--bun'],
      portEnv: ['PORT'],
      stopTimeoutMs: 310_000,
      statePathsEnv: { DATA_DIR: '/var/lib/fleet-app/frontend-data' },
    });
    const pm2Backend = pm2.project.processes.find((p) => p.name === 'fleet-app-backend');
    expect(pm2Backend?.stopTimeoutMs).toBe(45_000);
    expect(pm2Backend?.stopExitPolicy).toBeUndefined();

    const pm2Gen = createRuntimeGeneration(
      {
        project: pm2.project,
        sha: 'a'.repeat(40),
        releaseRoot: '/srv/fleet-app/releases/a',
        currentLink: '/srv/fleet-app/current',
        stateRoot: '/srv/fleet-app/state',
      },
      'fleet-app-frontend',
    );
    expect(pm2Launch(pm2Gen.boot)).toEqual({
      script: '/usr/local/bin/bun',
      args: [
        '--bun',
        '/srv/fleet-app/releases/a/apps/frontend/node_modules/.bin/next',
        'start',
      ],
      interpreter: 'none',
      interpreterArgs: [],
    });

    const sysd = defineManagedApplicationRelease({
      application: {
        id: 'fleet-app',
        scripts: SCRIPTS,
        runtime: SYSTEMD,
        resourceBudget: { memoryMb: 512, cpuPercent: 200 },
        roles: sharedRoles('systemd'),
      },
      project: PROJECT,
    });
    expect(sysd.project.environmentNames?.ports).toEqual([
      'backend:PORT',
      'frontend:PORT',
    ]);

    const sha = 'b'.repeat(40);
    const units = createRevisionBoundSystemdUnits({
      project: sysd.project,
      releaseSha: sha,
      issuedPorts: { 'backend:PORT': '4001', 'frontend:PORT': '3001' },
    });
    const backendUnit = units.find((u) => u.unit === 'fleet-backend.service');
    const frontendUnit = units.find((u) => u.unit === 'fleet-frontend.service');
    expect(backendUnit?.contents).toContain('Environment="PORT=4001"');
    expect(backendUnit?.contents).toContain(
      'Environment="DATA_DIR=/var/lib/fleet-app/backend-data"',
    );
    expect(backendUnit?.contents).toContain('CPUQuota=200%');
    expect(backendUnit?.contents).toContain('TimeoutStopSec=45000ms');

    expect(frontendUnit?.contents).toContain(
      `ExecStart="/usr/local/bin/bun" "--bun" "/srv/fleet-app/releases/${sha}/apps/frontend/node_modules/.bin/next" "start"`,
    );
    expect(frontendUnit?.contents).toContain('Environment="PORT=3001"');
    expect(frontendUnit?.contents).toContain(
      'Environment="DATA_DIR=/var/lib/fleet-app/frontend-data"',
    );
    expect(frontendUnit?.contents).toContain('CPUQuota=250%');
    expect(frontendUnit?.contents).toContain('TimeoutStopSec=310000ms');

    const sysdGen = createRuntimeGeneration(
      {
        project: sysd.project,
        sha,
        releaseRoot: `/srv/fleet-app/releases/${sha}`,
        currentLink: '/srv/fleet-app/current',
        stateRoot: '/srv/fleet-app/state',
      },
      'fleet-app-frontend',
    );
    expect(sysdGen.boot.interpreterArgs).toEqual(['--bun']);
    expect(sysdGen.boot.args).toEqual(['start']);

    const backendEnv = getReleaseProcessBindingEnvironment(
      sysd.project,
      'fleet-app-backend',
      {
        sha,
        releaseRoot: `/srv/fleet-app/releases/${sha}`,
        stateRoot: '/srv/fleet-app/state',
        issuedPorts: { 'backend:PORT': '4001', 'frontend:PORT': '3001' },
      },
    );
    expect(backendEnv.PORT).toBe('4001');
    expect(backendEnv.DATA_DIR).toBe('/var/lib/fleet-app/backend-data');

    // Negative control: shared PORT without nodeStateRoot fails closed
    await expect(
      resolveNodeBinding({
        project: sysd.project,
        placements: [],
        sha,
      }),
    ).rejects.toThrow(/node-binding-shared-port-requires-node-state/);

    // Positive control: shared PORT with nodeStateRoot reserves distinct per-role ports
    const nodeStateRoot = await tempRoot('shared-port-node-state-');
    const binding = await resolveNodeBinding({
      project: sysd.project,
      placements: [],
      sha,
      nodeStateRoot,
    });
    expect(binding.reservations.map((r) => r.variable).sort()).toEqual([
      'backend:PORT',
      'frontend:PORT',
    ]);
    const ports = binding.reservations.map((r) => r.port);
    expect(new Set(ports).size).toBe(2);

    // Optional scripts.lifecycle passes adoption without lifecycle script
    const repo = await tempRoot('adopt-no-lifecycle-');
    await writeFile(path.join(repo, 'bun.lock'), '{}\n');
    await writeJson(path.join(repo, 'package.json'), {
      scripts: { check: 'true', test: 'true', build: 'true' },
    });
    await writeJson(path.join(repo, 'apps/backend/package.json'), {
      scripts: { check: 'true', test: 'true', build: 'true' },
    });
    await writeJson(path.join(repo, 'apps/frontend/package.json'), {
      scripts: { check: 'true', test: 'true', build: 'true' },
    });
    const adopted = await adoptManagedApplicationRelease({
      release: pm2,
      projectRoot: repo,
    });
    expect(adopted.verifiedScripts).toEqual(['build', 'check', 'test']);
  });

  test('bunApiRole exclusive/mode, CPU cap 400%, PM2 wireServices/restart/logs, runtimeStatePaths replace, universalGates & selective probes', async () => {
    const repo = await tempRoot('fleet-full-parity-');
    await writeFile(path.join(repo, 'bun.lock'), '{}\n');
    await writeJson(path.join(repo, 'package.json'), {
      scripts: {
        check: 'true',
        test: 'true',
        build: 'true',
        'check:schema': 'true',
      },
    });
    await writeJson(path.join(repo, 'apps/api/package.json'), {
      scripts: { check: 'true', test: 'true', build: 'true' },
    });
    await writeJson(path.join(repo, 'apps/web/package.json'), {
      scripts: { check: 'true', test: 'true', build: 'true' },
    });
    await writeJson(path.join(repo, 'packages/shared/package.json'), {
      scripts: { build: 'true' },
    });

    const apiExtraProbe = {
      id: 'api-contract-probe',
      phase: 'post-activation',
      verify: async () => undefined,
    } satisfies {
      id: string;
      phase: 'post-activation';
      verify: () => Promise<undefined>;
    };
    const depProbe = {
      id: 'shared-prereq-probe',
      phase: 'post-activation',
      verify: async () => undefined,
    } satisfies {
      id: string;
      phase: 'post-activation';
      verify: () => Promise<undefined>;
    };
    const webPublicProbe = {
      id: 'web-public-probe',
      phase: 'public',
      dependsOn: ['shared-prereq-probe'],
      verify: async () => undefined,
    } satisfies {
      id: string;
      phase: 'public';
      dependsOn: string[];
      verify: () => Promise<undefined>;
    };
    const partProbe = {
      id: 'shared-part-probe',
      phase: 'public',
      verify: async () => undefined,
    } satisfies { id: string; phase: 'public'; verify: () => Promise<undefined> };

    const pm2 = defineManagedApplicationRelease({
      application: {
        id: 'mono',
        scripts: SCRIPTS,
        resourceLimits: {
          gates: { memoryMb: 2048, cpuPercent: 100 },
          builds: { memoryMb: 4096, cpuPercent: 200 },
        },
        universalGates: [
          {
            id: 'schema-check',
            script: 'check:schema',
            execution: 'source',
            resourceLimits: { memoryMb: 1024, cpuPercent: 100 },
          },
        ],
        universalProbes: ['web-public-probe'],
        runtime: {
          ...PM2,
          wireServices: [
            {
              id: 'mono.api',
              role: 'api',
              endpointPath: '/rpc',
              descriptor: 'apps/api/dist/wire.json',
              socketEnvironment: 'WIRE_SOCKET',
            },
          ],
        },
        resourceBudget: { memoryMb: 1024, cpuPercent: 400 },
        statePathsEnv: { SHARED_DATA: '/var/lib/mono/shared' },
        parts: [
          {
            id: 'shared',
            packageRoot: 'packages/shared',
            inputs: ['packages/shared/**'],
            outputs: ['packages/shared/dist'],
            scripts: { build: 'build' },
            resourceLimits: { builds: { memoryMb: 1536, cpuPercent: 100 } },
            componentProbes: ['shared-part-probe'],
          },
        ],
        roles: [
          bunApiRole({
            id: 'api',
            dir: 'apps/api',
            port: 4000,
            portEnvironmentName: 'API_PORT',
            mode: 'pm2',
            exclusive: {
              resource: 'mono:bot-polling',
              stopExit: { kind: 'signal-exit-code', codes: [130, 143] },
            },
            restart: { maxRestarts: 5, minUptimeMs: 10_000, backoffMs: 2_000 },
            logs: {
              out: 'logs/api/out.log',
              error: 'logs/api/err.log',
              combined: 'logs/api/combined.log',
            },
            resourceLimits: { builds: { memoryMb: 3072, cpuPercent: 150 } },
            componentProbes: ['api-contract-probe'],
          }),
          nextAppRole({
            id: 'web',
            dir: 'apps/web',
            port: 3000,
            portEnvironmentName: 'WEB_PORT',
            mode: 'pm2',
            entrypoint: 'node_modules/.bin/next',
            runtimeStatePaths: [
              'apps/web/.next/cache/images',
              'apps/web/.next/cache/fetch-cache',
            ],
            logs: {
              out: 'logs/web/out.log',
              error: 'logs/web/err.log',
              combined: 'logs/web/combined.log',
            },
          }),
        ],
      },
      project: {
        ...PROJECT,
        probes: [apiExtraProbe, depProbe, webPublicProbe, partProbe],
      },
    });

    expect(pm2.project.componentCommands?.gates['schema-check']).toMatchObject({
      args: ['run', 'check:schema'],
      execution: 'source',
      buildResourceLimits: { memoryMb: 1024, cpuPercent: 100 },
    });
    expect(pm2.componentGraph.universalGates).toEqual(['schema-check']);
    expect(pm2.componentGraph.universalProbes).toEqual(['web-public-probe']);
    const apiComp = pm2.componentGraph.components.find((c) => c.id === 'api');
    const webComp = pm2.componentGraph.components.find((c) => c.id === 'web');
    const sharedComp = pm2.componentGraph.components.find((c) => c.id === 'shared');
    expect(apiComp?.probes).toEqual(['api-contract-probe', 'api-readiness']);
    expect(webComp?.probes).toEqual(['web-readiness']);
    expect(sharedComp?.probes).toEqual(['shared-part-probe']);
    expect(
      pm2.project.componentCommands?.builds['api-build']?.buildResourceLimits,
    ).toEqual({ memoryMb: 3072, cpuPercent: 150 });
    expect(
      pm2.project.componentCommands?.builds['shared-build']?.buildResourceLimits,
    ).toEqual({ memoryMb: 1536, cpuPercent: 100 });

    const apiProc = pm2.project.processes.find((p) => p.name === 'mono-api');
    expect(apiProc?.exclusiveResource).toBe('mono:bot-polling');
    expect(apiProc?.restart).toEqual({
      maxRestarts: 5,
      minUptimeMs: 10_000,
      backoffMs: 2_000,
    });
    expect(apiProc?.wireServices).toHaveLength(1);
    expect(apiProc?.statePathsEnv).toEqual({ SHARED_DATA: '/var/lib/mono/shared' });
    expect(apiProc?.logs).toEqual({
      out: 'logs/api/out.log',
      error: 'logs/api/err.log',
      combined: 'logs/api/combined.log',
    });

    const webProc = pm2.project.processes.find((p) => p.name === 'mono-web');
    expect(webProc?.executable).toBe('node_modules/.bin/next');
    expect(webProc?.args).toEqual(['start']);
    expect(webProc?.runtimeStatePaths).toEqual([
      'apps/web/.next/cache/images',
      'apps/web/.next/cache/fetch-cache',
    ]);
    expect(pm2.project.stateDirectories).toContain('logs/api');
    expect(pm2.project.stateDirectories).toContain('logs/web');

    expect(() =>
      defineReleaseDeployConfig({
        project: pm2.project,
        projectRoot: '/srv/mono',
        artifactRoot: '/srv/mono/.release-artifacts',
        runnerEntrypoint: '/srv/mono/scripts/release/runner.ts',
        componentGraph: pm2.componentGraph,
      }),
    ).not.toThrow();

    await adoptManagedApplicationRelease({ release: pm2, projectRoot: repo });

    // Negative controls
    expect(() =>
      bunApiRole({
        id: 'api',
        dir: 'apps/api',
        port: 4000,
        portEnvironmentName: 'API_PORT',
        mode: 'systemd',
        exclusive: { resource: 'a:b' },
        exclusiveResource: 'a:b',
      }),
    ).toThrow(/accepts exclusive or exclusiveResource, not both/);
    expect(() =>
      bunApiRole({
        id: 'api',
        dir: 'apps/api',
        port: 4000,
        portEnvironmentName: 'API_PORT',
        mode: 'systemd',
        restart: { maxRestarts: 3 },
      }),
    ).toThrow(/cannot declare restart under systemd/);
    expect(() =>
      defineManagedApplicationRelease({
        application: {
          id: 'cpu-over',
          entrypoint: 'dist/index.js',
          inputs: ['src/**'],
          outputs: ['dist'],
          scripts: SCRIPTS,
          runtime: PM2,
          resourceBudget: { memoryMb: 512, cpuPercent: 401 },
        },
        project: PROJECT,
      }),
    ).toThrow();
    expect(() =>
      defineManagedApplicationRelease({
        application: {
          id: 'orphan-probe',
          scripts: SCRIPTS,
          runtime: PM2,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          universalProbes: ['probe-a'],
          roles: [
            bunApiRole({
              id: 'api',
              dir: 'apps/api',
              port: 4001,
              portEnvironmentName: 'API_PORT',
            }),
          ],
        },
        project: {
          ...PROJECT,
          probes: [
            { id: 'probe-a', phase: 'public', verify: async () => undefined },
            { id: 'probe-orphan', phase: 'public', verify: async () => undefined },
          ],
        },
      }),
    ).toThrow(/not assigned to universalProbes or any component: probe-orphan/);
    expect(() =>
      defineManagedApplicationRelease({
        application: {
          id: 'dup-logs',
          scripts: SCRIPTS,
          runtime: PM2,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          roles: [
            bunApiRole({
              id: 'api',
              dir: 'apps/api',
              port: 4001,
              portEnvironmentName: 'API_PORT',
              logs: {
                out: 'logs/shared.log',
                error: 'logs/a.err',
                combined: 'logs/a.all',
              },
            }),
            bunApiRole({
              id: 'worker',
              dir: 'apps/worker',
              port: 4002,
              portEnvironmentName: 'WORKER_PORT',
              logs: {
                out: 'logs/shared.log',
                error: 'logs/b.err',
                combined: 'logs/b.all',
              },
            }),
          ],
        },
        project: PROJECT,
      }),
    ).toThrow(/declared by both api and worker/);
  });
});

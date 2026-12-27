import { describe, expect, test } from 'bun:test';
import { replayedAppTree } from '../src/app/app-tree.ts';
import { bunApi, bunWorker, defineApp, nextApp } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import type { ReleaseProbe } from '../src/contract/adapters.ts';
import type { DeploymentRouteLoggingPolicy } from '../src/contract/route-logging.ts';
import type { RouteTlsDeclaration } from '../src/contract/routing.ts';

const sites = [
  { domain: 'api.example.com', environment: 'production', target: 'api' },
  { domain: 'example.com', environment: 'production', target: 'web' },
];
const manifest = JSON.stringify({
  scripts: { check: 'true', test: 'true', build: 'true' },
});
const tree = replayedAppTree(
  {
    schema: 'app-tree/v1',
    files: {
      'package.json': manifest,
      'packages/api/package.json': manifest,
      'packages/web/package.json': manifest,
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'sample', repositoryId: 'example/sample' },
        domain: { sites },
      }),
    },
    globs: { 'CHANGELOG.md': [] },
    shippingPaths: ['packages'],
  },
  import.meta.dir,
);

function probe(id: string, fields: Partial<ReleaseProbe> = {}): ReleaseProbe {
  return { id, phase: 'post-activation', verify: async () => undefined, ...fields };
}

const tls: RouteTlsDeclaration = {
  owner: 'external',
  certificateFile: '/etc/tls/example.crt',
  keyFile: '/etc/tls/example.key',
};
const logging: DeploymentRouteLoggingPolicy = {
  owner: 'node-owned',
  ordinary: { errorLevel: 'error' },
  security: 'node-owned',
};
const state = [
  'packages/web/.next/cache/images',
  'packages/web/.next/server/route-cache',
];
const logs = {
  out: 'logs/serve.out',
  error: 'logs/serve.err',
  combined: 'logs/serve.log',
};
const local = probe('local-api');
const api = bunApi({
  dir: 'packages/api',
  health: '/ping',
  tls,
  routes: [
    { id: 'rest', logging },
    { id: 'events', pathPrefix: '/stream/', logging },
  ],
  probes: [probe('public-api', { dependsOn: ['local-api'] }), local],
  readiness: 'local-api',
});
const web = nextApp({
  dir: 'packages/web',
  health: '/login',
  tls,
  routes: [{ id: 'pages', logging }],
  launcher: '/usr/bin/node',
  unit: 'pages.service',
  runtimeStatePaths: state,
  budget: { memoryMb: 1024, cpuPercent: 50 },
  logs,
  probes: [probe('local-web'), probe('public-web', { dependsOn: ['local-web'] })],
  readiness: 'local-web',
});
function expand(fields: Partial<Parameters<typeof defineApp>[0]> = {}) {
  const app = defineApp({ id: 'sample', roles: { api, web }, ...fields });
  return expandApp(app, tree.root, { tree });
}

describe('the short declaration preserves a production role and its public paths', () => {
  test('each path keeps its id, target, prefix, logging and external certificate', async () => {
    const { project } = await expand();
    expect(project.runtimeManifest?.routes).toEqual([
      { id: 'rest', targetId: 'api', pathPrefix: '/', exposure: null, tls, logging },
      {
        id: 'events',
        targetId: 'api',
        pathPrefix: '/stream/',
        exposure: null,
        tls,
        logging,
      },
      { id: 'pages', targetId: 'web', pathPrefix: '/', exposure: null, tls, logging },
    ]);
    expect(project.availabilityMeasurement?.probeId).toBe('local-api');
  });

  test('readiness selects an existing probe and leaves the systemd boot checks intact', async () => {
    const { project, componentGraph } = await expand({
      runtime: { user: 'service', launcher: '/opt/runtime/bun' },
      universalProbes: ['local-api'],
    });
    expect(project.managedApplicationRuntime?.readinessProbeId).toBe('local-api');
    expect(project.probes.map(({ id, process }) => [id, process])).toEqual([
      ['public-api', 'sample-api'],
      ['local-api', 'sample-api'],
      ['local-web', 'sample-web'],
      ['public-web', 'sample-web'],
    ]);
    expect(project.probes.find((p) => p.id === 'local-api')?.verify).toBe(local.verify);
    expect(componentGraph.universalProbes).toEqual(['local-api']);
    expect(componentGraph.components.map(({ id, probes }) => [id, probes])).toEqual([
      ['api', ['public-api']],
      ['web', ['local-web', 'public-web']],
    ]);
    expect(project.runtimeManifest?.targets).toMatchObject([
      { id: 'api', probes: ['local-api', 'public-api'] },
      {
        id: 'web',
        unit: 'pages.service',
        probes: ['local-web', 'public-web'],
        resourceBudget: { memoryMb: 1024, cpuPercent: 50 },
      },
    ]);
    expect(
      project.processes.find((process) => process.name === 'sample-web'),
    ).toMatchObject({
      runtimeStatePaths: state,
      logs,
    });
    expect(project.processSupervisor.runtimeBindings).toMatchObject({
      kind: 'systemd',
      processes: {
        'sample-api': {
          boot: { launcher: '/opt/runtime/bun', probe: { kind: 'http', path: '/ping' } },
        },
        'sample-web': {
          boot: {
            launcher: '/usr/bin/node',
            args: ['start'],
            probe: { kind: 'http', path: '/login' },
          },
        },
      },
    });
  });

  test('custom availability and release settings override their own defaults only', async () => {
    const sample = async (): Promise<'ready'> => 'ready';
    const measurement = {
      probeId: 'public-web',
      sampleIntervalMs: 1500,
      preWindowMs: 1500,
      postWindowMs: 3000,
      timeoutMs: 300000,
      sample,
    };
    const { project } = await expand({
      availabilityMeasurement: measurement,
      retainedReleases: 2,
      lockWaitSeconds: 1200,
      candidate: { identityFiles: ['bun.lock', 'checks.json'] },
      releaseTarget: 'linux-x64',
    });
    expect(project.availabilityMeasurement).toEqual(measurement);
    expect(await project.availabilityMeasurement?.sample()).toBe('ready');
    expect(project.availabilityMeasurementNotApplicable).toBeUndefined();
    expect(project.retainedReleases).toBe(2);
    expect(project.lockWaitSeconds).toBe(1200);
    expect(project.candidate).toEqual({
      ttlSeconds: 86400,
      identityFiles: ['bun.lock', 'checks.json'],
    });
    expect(project.productRelease).toMatchObject({
      target: 'linux-x64',
      unit: { targets: ['linux-x64'] },
    });
    await expect(
      expand({ availabilityMeasurement: { ...measurement, probeId: 'absent' } }),
    ).rejects.toThrow('availability measurement probe is unknown: absent');
  });

  test('a readiness id must resolve to one required post-activation probe on the same role', async () => {
    const withProbe = (candidate: ReleaseProbe) =>
      expand({
        roles: {
          api: bunApi({
            dir: 'packages/api',
            probes: [candidate],
            readiness: 'local-api',
          }),
          web,
        },
      });
    for (const invalid of [
      probe('other'),
      probe('local-api', { phase: 'public' }),
      probe('local-api', { phase: 'pre-activation' }),
      probe('local-api', {
        availability: {
          environmentNames: ['MODE'],
          requirement: 'optional',
          remediation: 'set MODE',
        },
      }),
    ])
      await expect(withProbe(invalid)).rejects.toThrow(
        'role api readiness must name a required post-activation probe',
      );
    await expect(
      withProbe(probe('local-api', { process: 'sample-web' })),
    ).rejects.toThrow(
      'role api probe local-api names process sample-web, expected sample-api',
    );
    await expect(expand({ readiness: probe('another') })).rejects.toThrow(
      'role api already names readiness probe local-api',
    );
    await expect(expand({ universalProbes: ['api-readiness'] })).rejects.toThrow(
      'universalProbes references unknown probe: api-readiness',
    );
  });

  test('ambiguous routes and writable paths outside the role outputs are refused', async () => {
    await expect(expand({ roles: { missing: api, web } })).rejects.toThrow(
      'role missing declares routes but no passport site targets it',
    );
    await expect(
      expand({
        roles: { api, web: nextApp({ dir: 'packages/web', routes: [{ id: 'rest' }] }) },
      }),
    ).rejects.toThrow('route rest is declared twice');
    await expect(
      expand({
        roles: {
          api: bunApi({ dir: 'packages/api', routes: [{ id: 'rest' }, { id: 'other' }] }),
          web,
        },
      }),
    ).rejects.toThrow('role api declares route prefix / twice');
    await expect(
      expand({
        roles: {
          api,
          web: nextApp({
            dir: 'packages/web',
            runtimeStatePaths: ['packages/api/dist/cache'],
          }),
        },
      }),
    ).rejects.toThrow('must be strictly nested inside that role');
    expect(() => bunApi({ routes: [{ id: 'rest', pathPrefix: 'relative' }] })).toThrow(
      'route path prefix must be an absolute path',
    );
    expect(() => nextApp({ launcher: 'node' })).toThrow();
  });

  test('a single worker keeps its launcher, writable paths and resource budget', async () => {
    const { project } = await expand({
      roles: {
        sample: bunWorker({
          launcher: '/opt/bin/bun',
          runtimeStatePaths: ['dist/state'],
          budget: { memoryMb: 256, cpuPercent: 100 },
          probes: [probe('sample-readiness')],
          logs,
        }),
      },
    });
    expect(project.processes[0]).toMatchObject({
      runtimeStatePaths: ['dist/state'],
      logs,
    });
    expect(project.runtimeManifest?.targets[0]).toMatchObject({
      kind: 'systemd',
      resourceBudget: { memoryMb: 256, cpuPercent: 100 },
    });
    expect(project.processSupervisor.runtimeBindings).toMatchObject({
      processes: { sample: { boot: { launcher: '/opt/bin/bun' } } },
    });
  });
});

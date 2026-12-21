import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  DEPLOYMENT_TRAFFIC_READ_V1,
  DEPLOYMENT_TRAFFIC_READ_V2,
  readThisNodeDeploymentTraffic,
} from '../src/deployment/deployment-traffic.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { readNodeTrafficSwitch } from '../src/node/read/traffic-switch-read.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import { readNodeSwitchRoutes } from '../src/traffic-switch/node-routes.ts';
import { readExpectedSwitchServices } from '../src/traffic-switch/node-services.ts';
import {
  CANONICAL_PORTS,
  HandoffSystemdDriver,
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  seedStandbyUnits,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const roots = temporaryRoots();
const LISTEN = '127.0.0.1:8080';
const STANDBY_PORTS = { API_PORT: '4901', WEB_PORT: '3901' };
const APPS_CLI = path.resolve(import.meta.dir, '../src/apps/cli.ts');
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'storefront',
  deploymentId: 'primary',
  environment: 'stage',
};

function wrapNginx(inner: string): string {
  return `# configuration file /etc/nginx/nginx.conf:\nhttp {\n${inner}\n}\n`;
}

class StandbyDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;
  override async start(unit: string): Promise<void> {
    if (unit === 'web-standby.service' && this.standbyContext) {
      seedStandbyUnits({
        driver: this,
        ...this.standbyContext,
        standbyPorts: STANDBY_PORTS,
        targets: [['web', 'WEB_PORT', 8102]],
        startedAt: 500_000,
      });
      return;
    }
    await super.start(unit);
  }
}

async function writeCatalogAndRoutes(
  stateRoot: string,
  options: { routesJson?: unknown[] } = {},
) {
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    path.join(stateRoot, 'catalog.json'),
    JSON.stringify({
      schema: 'host-apps-catalog/v1',
      revision: 1,
      deployments: [
        {
          identity: IDENTITY,
          runtimeRoot: '/srv/storefront-stage',
          registeredAt: '2026-12-16T00:00:00.000Z',
          targets: [
            {
              id: 'web',
              kind: 'systemd',
              unit: 'storefront-stage-web.service',
              lifecycle: 'continuous',
              criticality: 'critical',
              probes: [],
              resourceBudget: { memoryMb: 128, cpuPercent: 25 },
            },
          ],
          routes: [
            {
              id: 'web',
              targetId: 'web',
              domains: ['app.example.invalid'],
              pathPrefix: '/',
              listeners: [{ port: 443, tls: true }],
              exposure: 'public',
              tls: { owner: 'none' },
              upstream: 'http://127.0.0.1:3295',
            },
          ],
          releases: [],
        },
      ],
    }),
  );
  if (options.routesJson) {
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    await writeFile(
      path.join(stateRoot, 'runtime', 'routes.json'),
      JSON.stringify({
        schema: 'node-routes/v1',
        revision: 1,
        routes: options.routesJson,
      }),
    );
  }
}

describe('project-owned vhost wiring across handoff, CLI, readNodeTrafficSwitch, and readNodeSwitchRoutes', () => {
  test('createSwitchTargetBindingHandoff preflight, run, and prepareDisruptivePause honor effectiveNginx', async () => {
    const runtimeRoot = await roots('vhost-handoff-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const driver = new StandbyDriver();
    const routing = switchInMemory({
      'zero-downtime-systemd-primary-production-web': '127.0.0.1:3000',
      'zero-downtime-systemd-primary-production-api': '127.0.0.1:4000',
    });
    let currentUpstream = 'http://127.0.0.1:8080';
    const profileFile = path.join(runtimeRoot, 'apps-profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'test',
        stateRoot: path.join(runtimeRoot, 'node-state'),
      }),
    );
    const through = createSwitchTargetBindingHandoff({
      client: routing.client,
      installedRoutes: async () => [],
      effectiveNginx: async () => ({
        status: 'ok',
        text: wrapNginx(`
          server {
            listen 443 ssl;
            server_name web.example.invalid api.example.invalid;
            location / { proxy_pass ${currentUpstream}; proxy_http_version 1.1; proxy_set_header Host $host; }
          }
        `),
      }),
    });
    const routes = [
      { id: 'api', targetId: 'api' },
      { id: 'web', targetId: 'web' },
    ];
    const project = makeHandoffProject(runtimeRoot, driver, through.handoff, {
      probe: { kind: 'http', url: 'http://127.0.0.1:3000/ready', timeoutMs: 2_000 },
      routes,
      singleInstance: { api: true },
    });
    const prev = await seedHandoffReleaseTree(
      runtimeRoot,
      PREVIOUS_SHA,
      project,
      CANONICAL_PORTS,
    );
    const next = await seedHandoffReleaseTree(
      runtimeRoot,
      TARGET_SHA,
      project,
      CANONICAL_PORTS,
    );
    const manifest = createProductionRuntimeManifest({
      project,
      repositoryId: 'owner/app',
      placements: placementsFromPassport(
        {
          domain: {
            sites: [
              {
                domain: 'api.example.invalid',
                environment: 'production',
                target: 'api',
                port: 4000,
              },
              {
                domain: 'web.example.invalid',
                environment: 'production',
                target: 'web',
                port: 3000,
              },
            ],
          },
        },
        '.passport.json',
      ),
      issuedPorts: CANONICAL_PORTS,
      releaseSha: TARGET_SHA,
      previousSha: PREVIOUS_SHA,
    });
    await mkdir(path.join(next.releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(next.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
      JSON.stringify(manifest),
    );
    driver.standbyContext = { releaseRoot: next.releaseRoot, stateRoot };
    seedActiveCanonicalUnits({
      driver,
      sha: PREVIOUS_SHA,
      releaseRoot: prev.releaseRoot,
      stateRoot,
      ports: CANONICAL_PORTS,
      unitShaByProcess: prev.unitShaByProcess,
    });
    const context: ReleaseProcessContext = {
      project,
      sha: TARGET_SHA,
      releaseRoot: next.releaseRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
      nodeProfileFile: profileFile,
      issuedPorts: CANONICAL_PORTS,
      issuedStandbyPorts: STANDBY_PORTS,
    };
    const bindings = project.processSupervisor.runtimeBindings;
    if (bindings?.kind !== 'systemd') throw new Error('expected systemd runtime');
    const runtime = {
      driver,
      processes: bindings.processes,
      schedules: {},
      stabilityWindowMs: 100,
      pollIntervalMs: 10,
    };

    /* Direct port refuses preflight. */
    currentUpstream = 'http://127.0.0.1:3000';
    await expect(
      through.handoff.preflight?.(
        context,
        {
          targetBindingStrategy: 'zero-downtime',
          actions: { api: 'skip', worker: 'skip', web: 'reconcile' },
        },
        runtime,
      ),
    ).rejects.toThrow('traffic-switch-routes-not-behind-switch');

    /* Switched project-owned vhost passes preflight, completes zero-downtime overlap, and enables disruptive pause. */
    currentUpstream = 'http://127.0.0.1:8080';
    await through.handoff.preflight?.(
      context,
      {
        targetBindingStrategy: 'zero-downtime',
        actions: { api: 'skip', worker: 'skip', web: 'reconcile' },
      },
      runtime,
    );
    const before = await project.processSupervisor.inspect(context);
    const prevBindings = makeHandoffBindings({
      sha: PREVIOUS_SHA,
      releaseRoot: prev.releaseRoot,
      unitShaByProcess: prev.unitShaByProcess,
    });
    const nextBindings = makeHandoffBindings({
      sha: TARGET_SHA,
      releaseRoot: next.releaseRoot,
      unitShaByProcess: next.unitShaByProcess,
    });
    const result = await project.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: ['web'],
      bindings: {
        ...prevBindings,
        ...(nextBindings.web ? { web: nextBindings.web } : {}),
      },
      actions: { api: 'skip', worker: 'skip', web: 'reconcile' },
      before,
      async switchCurrent() {},
    });
    expect(result.timeline?.trafficSwitches.length).toBe(2);

    const pauseSession = await through.handoff.prepareDisruptivePause?.(
      context,
      { actions: { api: 'reconcile', worker: 'skip', web: 'skip' } },
      runtime,
    );
    expect(pauseSession).not.toBeNull();
    await pauseSession?.pause();
    await pauseSession?.resume();
  });

  test('catalog.json default v1 vs v2, apps CLI, readNodeTrafficSwitch, readNodeSwitchRoutes, and routes.json precedence', async () => {
    const dir = await roots.shortRoot('vhost-wire-');
    const stateRoot = path.join(dir, 'var/lib/stitchdevkit/apps');
    const profileFile = path.join(dir, 'etc/stitchdevkit/apps-profile.json');
    await mkdir(path.dirname(profileFile), { recursive: true });
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'wire-node',
        environment: 'test',
        stateRoot,
      }),
    );
    await writeCatalogAndRoutes(stateRoot);
    const goodNginx = wrapNginx(
      'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } }',
    );
    const answering: () => Promise<{
      status: 'answering';
      listen: string;
      version: string;
      services: string[];
    }> = async () => ({
      status: 'answering',
      listen: LISTEN,
      version: '0.317.0',
      services: ['storefront-primary-stage-web'],
    });

    /* Default read returns exact v1 4-key payload; v2 adds routeWriters and hasNodeRouteGrants from catalog.json. */
    const v1 = await readThisNodeDeploymentTraffic({
      identity: IDENTITY,
      targetRoot: dir,
      observe: answering,
      installed: async () => [],
      effectiveNginx: async () => ({ status: 'ok', text: goodNginx }),
    });
    expect(Object.keys(v1).sort()).toEqual([
      'identity',
      'routesThroughSwitch',
      'schema',
      'switch',
    ]);
    expect(v1.schema).toBe(DEPLOYMENT_TRAFFIC_READ_V1);
    expect(v1.routesThroughSwitch).toEqual(['web']);

    const v2 = await readThisNodeDeploymentTraffic({
      identity: IDENTITY,
      targetRoot: dir,
      schema: DEPLOYMENT_TRAFFIC_READ_V2,
      observe: answering,
      installed: async () => [],
      effectiveNginx: async () => ({ status: 'ok', text: goodNginx }),
    });
    expect(v2.schema).toBe(DEPLOYMENT_TRAFFIC_READ_V2);
    if (v2.schema === DEPLOYMENT_TRAFFIC_READ_V2) {
      expect(v2.routeWriters).toEqual({ web: 'project' });
      expect(v2.hasNodeRouteGrants).toBe(false);
    }

    /* Real Unix-socket switch + readNodeTrafficSwitch (memoized nginx) + readNodeSwitchRoutes. */
    const baseLayout = trafficSwitchNodeLayout({ targetRoot: dir });
    const layout = { ...baseLayout, controlSocket: path.join(dir, 'run/control.sock') };
    await mkdir(path.dirname(layout.policyFile), { recursive: true });
    await writeFile(
      layout.policyFile,
      JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: LISTEN }),
    );
    await mkdir(path.dirname(layout.serviceUnitFile), { recursive: true });
    await writeFile(layout.serviceUnitFile, '[Service]\n');
    await mkdir(path.dirname(layout.controlSocket), { recursive: true });
    const status = await switchInMemory({
      'storefront-primary-stage-web': '127.0.0.1:3295',
    }).client.status();
    const server = Bun.serve({
      unix: layout.controlSocket,
      fetch: () => Response.json({ ...status, listen: LISTEN }),
    });
    try {
      let nginxCalls = 0;
      const report = await readNodeTrafficSwitch({
        profileFile,
        layout,
        socketState: async () => 'active',
        serviceState: async () => ({ activeState: 'active', restarts: 0, mainPid: 12 }),
        effectiveNginx: async () => {
          nginxCalls += 1;
          return { status: 'ok', text: goodNginx };
        },
      });
      expect(nginxCalls).toBe(1);
      expect(report.routes).toMatchObject({
        status: 'observed',
        items: [
          { service: 'storefront-primary-stage-web', route: 'web', slot: 'canonical' },
        ],
      });

      const nodeRoutes = await readNodeSwitchRoutes({
        stateRoot,
        layout,
        includeRoot: null,
        effectiveNginx: async () => ({ status: 'ok', text: goodNginx }),
      });
      expect(nodeRoutes).toMatchObject({
        status: 'observed',
        views: [
          { service: 'storefront-primary-stage-web', route: 'web', slot: 'canonical' },
        ],
      });
    } finally {
      server.stop(true);
    }

    /* Real apps CLI subprocess: v1 default (4 keys) and --trafficSchema v2 (6 keys). */
    const cliDir = await roots('vhost-cli-');
    const cliV1 = await runProcess(
      [
        process.execPath,
        APPS_CLI,
        'deployment-traffic',
        'storefront',
        'primary',
        'stage',
        '--json',
      ],
      cliDir,
    );
    expect(cliV1.exitCode, cliV1.stderr).toBe(0);
    expect(Object.keys(JSON.parse(cliV1.stdout)).sort()).toEqual([
      'identity',
      'routesThroughSwitch',
      'schema',
      'switch',
    ]);
    const cliV2 = await runProcess(
      [
        process.execPath,
        APPS_CLI,
        'deployment-traffic',
        'storefront',
        'primary',
        'stage',
        '--trafficSchema',
        DEPLOYMENT_TRAFFIC_READ_V2,
        '--json',
      ],
      cliDir,
    );
    expect(cliV2.exitCode, cliV2.stderr).toBe(0);
    expect(Object.keys(JSON.parse(cliV2.stdout)).sort()).toEqual([
      'devBuild',
      'hasNodeRouteGrants',
      'identity',
      'routeWriters',
      'routesThroughSwitch',
      'schema',
      'switch',
    ]);
    const cliBadSchema = await runProcess(
      [
        process.execPath,
        APPS_CLI,
        'deployment-traffic',
        'storefront',
        'primary',
        'stage',
        '--trafficSchema',
        'deployment-traffic-read/v99',
        '--json',
      ],
      cliDir,
    );
    expect(cliBadSchema.exitCode).not.toBe(0);

    /* registeredKeys deduplication/priority + granted-but-uninstalled exclusion in readExpectedSwitchServices. */
    const makeFragment = (upstream: string) => ({
      schema: 'node-route-fragment/v1',
      identity: IDENTITY,
      routeId: 'web',
      file: '/etc/nginx/conf.d/web.conf',
      sha256: '0'.repeat(64),
      exposure: 'public',
      bindAddress: '0.0.0.0',
      domains: ['app.example.invalid'],
      listeners: [{ port: 443, tls: true }],
      upstream,
      certificate: null,
    });
    const dedupState = await roots('vhost-dedup-');
    await writeCatalogAndRoutes(dedupState, {
      routesJson: [makeFragment('http://127.0.0.1:3295')],
    });
    expect(
      await readExpectedSwitchServices({
        stateRoot: dedupState,
        listen: LISTEN,
        includeRoot: null,
        effectiveNginx: async () => ({ status: 'ok', text: goodNginx }),
      }),
    ).toEqual([]);
    const dedupSwitchedState = await roots('vhost-dedup-sw-');
    await writeCatalogAndRoutes(dedupSwitchedState, {
      routesJson: [makeFragment('http://127.0.0.1:8080')],
    });
    expect(
      (
        await readExpectedSwitchServices({
          stateRoot: dedupSwitchedState,
          listen: LISTEN,
          includeRoot: null,
          effectiveNginx: async () => ({ status: 'ok', text: goodNginx }),
        })
      ).length,
    ).toBe(1);

    expect(
      await readExpectedSwitchServices({
        stateRoot,
        listen: LISTEN,
        includeRoot: '/etc/nginx/conf.d',
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({
            identity: IDENTITY,
            domains: ['app.example.invalid'],
          }),
        ],
        effectiveNginx: async () => ({ status: 'ok', text: goodNginx }),
      }),
    ).toEqual([]);
  });
});

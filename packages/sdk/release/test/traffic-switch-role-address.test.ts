import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { stopProcessGroup } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  buildTrafficSwitch,
  startTrafficSwitch,
} from '../../../../test/fixtures/traffic-switch-binary.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createBunRuntimeAdapter } from '../src/adapters/bun-runtime.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { withResolvedNodeTrafficSwitchAddress } from '../src/engine/node-traffic-switch.ts';
import { withReleaseRoleAddresses } from '../src/engine/role-addresses.ts';
import type { LaunchDefinition } from '../src/launch-diff/contract.ts';
import { extractDesiredLaunchDefinitions } from '../src/launch-diff/desired.ts';
import { diffLaunchDefinitions } from '../src/launch-diff/diff.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { httpAvailabilityMeasurement } from '../src/release/availability-http.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnitsOf } from '../src/supervisor/systemd-schedule-units.ts';
import { createStandbySystemdUnits } from '../src/supervisor/systemd-standby-units.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';
import { TRAFFIC_SWITCH_ADDRESS_ENV } from '../src/traffic-switch/node-layout.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const roots = temporaryRoots({ lifetime: 'file' });
const SHA = 'a'.repeat(40);
let builtSwitch: Promise<string> | undefined;
const switchBinary = async () => {
  builtSwitch ??= roots('switch-role-addr-bin-').then((root) => buildTrafficSwitch(root));
  return builtSwitch;
};

function makeProject(root: string, extraWebEnv?: Record<string, string>) {
  return boundReleaseProject({
    id: 'role-switch-demo',
    branch: 'main',
    githubWorkflow: 'deploy.yml',
    repositoryRoot: path.join(root, 'repo'),
    runtimeRoot: path.join(root, 'runtime'),
    environmentFile: path.join(root, 'runtime.env'),
    environmentLink: '.env',
    verificationReportFile: 'runtime/verification.json',
    attemptReportFile: 'runtime/attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
    stateDirectories: ['logs', 'runtime'],
    retainedReleases: 3,
    lockWaitSeconds: 60,
    environmentNames: {
      required: [],
      ports: ['WEB_PORT', 'API_PORT'],
      database: [],
    },
    runtime: createBunRuntimeAdapter({
      packageFile: 'package.json',
      lockfile: 'bun.lock',
    }),
    processSupervisor: createSystemdSupervisor({
      processes: {
        web: {
          unit: 'role-switch-web.service',
          boot: {
            launcher: '/usr/bin/env',
            args: [],
            user: 'app',
            group: 'app',
            probe: { kind: 'http', path: '/health', timeoutMs: 2_000 },
          },
        },
        api: {
          unit: 'role-switch-api.service',
          boot: {
            launcher: '/usr/bin/env',
            args: [],
            user: 'app',
            group: 'app',
            probe: { kind: 'http', path: '/health', timeoutMs: 2_000 },
          },
        },
        worker: {
          unit: 'role-switch-worker.service',
          boot: {
            launcher: '/usr/bin/env',
            args: [],
            user: 'app',
            group: 'app',
            probe: { kind: 'process', timeoutMs: 2_000 },
          },
        },
      },
      schedules: {
        cleanup: {
          unit: 'role-switch-cleanup.service',
          launcher: '/usr/bin/env',
          entrypoint: 'dist/cleanup.js',
          user: 'app',
          memoryMb: 128,
          cpuPercent: 50,
          run: { schedule: { everyMs: 60_000 }, timeoutMs: 30_000 },
        },
      },
    }),
    processActivation: { targetBindingStrategy: 'zero-downtime' },
    availabilityMeasurement: httpAvailabilityMeasurement({
      probeId: 'public-web',
      sampleIntervalMs: 500,
      preWindowMs: 500,
      postWindowMs: 500,
      timeoutMs: 5_000,
      requestTimeoutMs: 500,
      targets: [{ id: 'public-web', url: 'https://web.example.invalid/health' }],
    }),
    observation: {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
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
          id: 'web',
          kind: 'systemd',
          unit: 'role-switch-web.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          resourceBudget: { memoryMb: 256, cpuPercent: 100 },
          operator: { app: 'role-switch-demo', process: 'web' },
        },
        {
          id: 'api',
          kind: 'systemd',
          unit: 'role-switch-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          resourceBudget: { memoryMb: 256, cpuPercent: 100 },
          operator: { app: 'role-switch-demo', process: 'api' },
        },
        {
          id: 'worker',
          kind: 'systemd',
          unit: 'role-switch-worker.service',
          lifecycle: 'continuous',
          criticality: 'non-critical',
          resourceBudget: { memoryMb: 256, cpuPercent: 100 },
          operator: { app: 'role-switch-demo', process: 'worker' },
        },
        {
          id: 'cleanup',
          kind: 'systemd',
          unit: 'role-switch-cleanup.service',
          lifecycle: 'scheduled',
          criticality: 'non-critical',
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        },
      ],
      routes: [
        { id: 'web', targetId: 'web' },
        { id: 'api', targetId: 'api' },
      ],
    },
    commands: {
      gates: { executable: 'bun', args: ['run', 'check'] },
      install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
      build: { executable: 'bun', args: ['run', 'build'] },
    },
    candidate: { ttlSeconds: 600, identityFiles: ['bun.lock'] },
    runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    processes: [
      {
        name: 'web',
        cwd: '.',
        executable: 'dist/web.js',
        outputs: ['dist/web.js'],
        stateRootEnv: [],
        portEnv: ['WEB_PORT'],
        ...(extraWebEnv ? { environment: extraWebEnv } : {}),
        logs: { out: 'logs/web.log', error: 'logs/web.log', combined: 'logs/web.log' },
      },
      {
        name: 'api',
        cwd: '.',
        executable: 'dist/api.js',
        outputs: ['dist/api.js'],
        stateRootEnv: [],
        portEnv: ['API_PORT'],
        singleInstance: true,
        logs: { out: 'logs/api.log', error: 'logs/api.log', combined: 'logs/api.log' },
      },
      {
        name: 'worker',
        cwd: '.',
        executable: 'dist/worker.js',
        outputs: ['dist/worker.js'],
        stateRootEnv: [],
        portEnv: [],
        logs: {
          out: 'logs/worker.log',
          error: 'logs/worker.log',
          combined: 'logs/worker.log',
        },
      },
    ],
    probes: [
      {
        id: 'public-web',
        phase: 'post-activation',
        async verify() {
          return { responseStatus: 200 };
        },
      },
    ],
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  });
}

function readUnitEnv(contents: string, name: string): string | null {
  const match = contents.match(new RegExp(`^Environment="${name}=([^"]+)"$`, 'm'));
  return match?.[1] ?? null;
}

function httpGet(
  address: string,
  requestPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const parsed = new URL(`http://${address}`);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: Number(parsed.port),
        path: requestPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('the addresses of the roles in a release', () => {
  const issuedPorts = { WEB_PORT: '4101', API_PORT: '4102' };
  const site = (domain: string, target: string, environment = 'production') => ({
    domain,
    target,
    environment,
    servedPort: null,
  });
  const unitsOf = (project: ReturnType<typeof makeProject>) => [
    ...createRevisionBoundSystemdUnits({ project, releaseSha: SHA, issuedPorts }),
    ...createStandbySystemdUnits({
      project,
      releaseSha: SHA,
      issuedPorts,
      standbyPorts: { WEB_PORT: '4103' },
    }),
    ...createScheduledSystemdUnitsOf({ project, releaseSha: SHA }).map(
      (entry) => entry.service,
    ),
  ];

  test('every unit is told the canonical ports and the names of its environment, and a value of the project stays', async () => {
    const root = await roots('role-addresses-');
    const project = withReleaseRoleAddresses(
      makeProject(root, { API_URL: 'https://elsewhere.example.invalid' }),
      {
        placements: [
          site('example.invalid', 'web'),
          site('www.example.invalid', 'web'),
          site('stage.example.invalid', 'api', 'staging'),
        ],
        issuedPorts,
      },
    );
    const told = Object.fromEntries(
      unitsOf(project).map((unit) => [
        unit.unit,
        [
          'PUBLIC_URL',
          'WEB_URL',
          'WEB_PUBLIC_URL',
          'API_URL',
          'API_PUBLIC_URL',
          'WORKER_URL',
        ].map((name) => readUnitEnv(unit.contents, name)),
      ]),
    );
    const web = ['http://127.0.0.1:4101', 'https://example.invalid'];
    const others = [null, ...web, 'http://127.0.0.1:4102', null, null];
    const own = [
      'https://example.invalid',
      ...web,
      'https://elsewhere.example.invalid',
      null,
      null,
    ];
    expect(told).toEqual({
      'role-switch-web.service': own,
      'role-switch-web-standby.service': own,
      'role-switch-api.service': others,
      'role-switch-worker.service': others,
      'role-switch-cleanup.service': others,
    });

    /* The node writes them, so a live unit that carries them has not drifted from the declaration. */
    const { nodeManagedEnvNames } = extractDesiredLaunchDefinitions(project);
    expect(nodeManagedEnvNames.get('api')?.has('WEB_PUBLIC_URL')).toBe(true);
    expect(nodeManagedEnvNames.get('web')?.has('API_URL')).toBe(false);
  });

  test('two names for one role leave it without an address for a browser, and no ports leave no addresses', async () => {
    const root = await roots('role-addresses-none-');
    const two = withReleaseRoleAddresses(makeProject(root), {
      placements: [
        site('one.example.invalid', 'web'),
        site('two.example.invalid', 'web'),
      ],
      issuedPorts,
    });
    expect(two.nodeRoleAddresses?.web).toEqual({ local: 'http://127.0.0.1:4101' });
    const unplaced = withReleaseRoleAddresses(makeProject(root), {
      placements: [],
      issuedPorts: undefined,
    });
    expect(unplaced.nodeRoleAddresses).toBeUndefined();
    for (const unit of unitsOf(unplaced)) expect(unit.contents).not.toContain('WEB_URL');
  });
});

describe('traffic switch address for role-to-role calls', () => {
  test('injects DEVKIT_TRAFFIC_SWITCH_ADDRESS only when the node declares a switch, forbids hardcoding, and is node-managed in launch-diff', async () => {
    const root = await roots('switch-role-addr-unit-');
    const etcDir = path.join(root, 'etc', 'stitchdevkit');
    const profileFile = path.join(etcDir, 'profile.json');
    const settingsFile = path.join(etcDir, NODE_SETTINGS_FILE);
    await mkdir(etcDir, { recursive: true });
    await writeFile(profileFile, '{}\n');

    const project = makeProject(root);
    const issuedPorts = { WEB_PORT: '4101', API_PORT: '4102' };
    const standbyPorts = { WEB_PORT: '4103' };

    /* Without nodeProfileFile, the host's /etc is never consulted. */
    const withoutProfile = await withResolvedNodeTrafficSwitchAddress(project);
    expect(withoutProfile.nodeTrafficSwitchAddress).toBeUndefined();

    /* Without traffic-switch.json beside nodeProfileFile, the variable is omitted from every unit. */
    const withoutSwitch = await withResolvedNodeTrafficSwitchAddress(
      project,
      profileFile,
    );
    expect(withoutSwitch.nodeTrafficSwitchAddress).toBeUndefined();
    for (const unit of [
      ...createRevisionBoundSystemdUnits({
        project: withoutSwitch,
        releaseSha: SHA,
        issuedPorts,
      }),
      ...createStandbySystemdUnits({
        project: withoutSwitch,
        releaseSha: SHA,
        issuedPorts,
        standbyPorts,
      }),
      ...createScheduledSystemdUnitsOf({ project: withoutSwitch, releaseSha: SHA }).map(
        (entry) => entry.service,
      ),
    ]) {
      expect(unit.contents).not.toContain(TRAFFIC_SWITCH_ADDRESS_ENV);
    }

    /* With traffic-switch.json (IPv4 and IPv6 loopback), every managed unit receives listen. */
    for (const listen of ['127.0.0.1:18080', '[::1]:18081']) {
      await writeNodeSettings(etcDir, { 'traffic-switch': { listen } });
      const resolved = await withResolvedNodeTrafficSwitchAddress(project, profileFile);
      expect(resolved.nodeTrafficSwitchAddress).toBe(listen);
      const canonical = createRevisionBoundSystemdUnits({
        project: resolved,
        releaseSha: SHA,
        issuedPorts,
      });
      const standby = createStandbySystemdUnits({
        project: resolved,
        releaseSha: SHA,
        issuedPorts,
        standbyPorts,
      });
      const scheduled = createScheduledSystemdUnitsOf({
        project: resolved,
        releaseSha: SHA,
      }).map((entry) => entry.service);
      expect(canonical).toHaveLength(3);
      expect(standby).toHaveLength(1);
      expect(scheduled).toHaveLength(1);
      for (const unit of [...canonical, ...standby, ...scheduled]) {
        expect(readUnitEnv(unit.contents, TRAFFIC_SWITCH_ADDRESS_ENV)).toBe(listen);
      }
    }

    /* Unreadable or invalid settings refuse fail-closed. */
    await writeFile(settingsFile, '{not-json');
    await expect(
      withResolvedNodeTrafficSwitchAddress(project, profileFile),
    ).rejects.toThrow(/traffic-switch-policy-unreadable/);

    /* A repository cannot hardcode DEVKIT_TRAFFIC_SWITCH_ADDRESS in process.environment. */
    expect(() =>
      makeProject(root, { [TRAFFIC_SWITCH_ADDRESS_ENV]: '127.0.0.1:9999' }),
    ).toThrow(/declares a fixed DEVKIT_TRAFFIC_SWITCH_ADDRESS/);

    /* launch-diff treats DEVKIT_TRAFFIC_SWITCH_ADDRESS on a live unit as node-managed (no drift). */
    const desired = extractDesiredLaunchDefinitions(project);
    for (const name of ['web', 'api', 'worker']) {
      expect(desired.nodeManagedEnvNames.get(name)?.has(TRAFFIC_SWITCH_ADDRESS_ENV)).toBe(
        true,
      );
    }
    const live: LaunchDefinition[] = desired.definitions.map((definition) => ({
      ...definition,
      source: 'systemd',
      staticEnvironment: {
        ...definition.staticEnvironment,
        [TRAFFIC_SWITCH_ADDRESS_ENV]: '127.0.0.1:18080',
      },
    }));
    const evaluation = diffLaunchDefinitions(live, desired.definitions, {
      nodeManagedEnvNames: desired.nodeManagedEnvNames,
    });
    expect(evaluation.outcome).toBe('unchanged');
  });

  test('calling a paused single-instance role via the injected switch address waits and succeeds, while a direct port call gets ECONNREFUSED', async () => {
    const root = await roots('switch-role-addr-pause-');
    const started = await startTrafficSwitch(await switchBinary(), root);
    const startApi = (port: number, label: string) =>
      Bun.serve({
        port,
        hostname: '127.0.0.1',
        fetch: (request) =>
          new URL(request.url).pathname === '/health'
            ? new Response('ok')
            : new Response(`${label}:${request.headers.get('host') ?? ''}`),
      });

    let apiV1: ReturnType<typeof startApi> | null = null;
    let apiV2: ReturnType<typeof startApi> | null = null;
    try {
      const etcDir = path.join(root, 'etc', 'stitchdevkit');
      const profileFile = path.join(etcDir, 'profile.json');
      await mkdir(etcDir, { recursive: true });
      await writeFile(profileFile, '{}\n');
      await writeNodeSettings(etcDir, { 'traffic-switch': { listen: started.address } });

      const resolved = await withResolvedNodeTrafficSwitchAddress(
        makeProject(root),
        profileFile,
      );
      const webUnit = createRevisionBoundSystemdUnits({
        project: resolved,
        releaseSha: SHA,
        issuedPorts: { WEB_PORT: '4201', API_PORT: '4202' },
      }).find((unit) => unit.processName === 'web');
      const injectedAddress = webUnit
        ? readUnitEnv(webUnit.contents, TRAFFIC_SWITCH_ADDRESS_ENV)
        : null;
      expect(injectedAddress).toBe(started.address);
      if (!injectedAddress) throw new Error('missing injected switch address');

      apiV1 = startApi(0, 'v1');
      const apiPort = apiV1.port;
      if (apiPort === undefined) throw new Error('missing api port');
      const client = trafficSwitchClient({ socketPath: started.controlSocket });
      await client.deploy('role-switch-api', {
        target: `127.0.0.1:${apiPort}`,
        hosts: ['api.example.invalid'],
        health: { path: '/health', timeoutMs: 3_000 },
      });

      const before = await httpGet(injectedAddress, '/data', {
        Host: 'api.example.invalid',
      });
      expect(before).toEqual({ status: 200, body: 'v1:api.example.invalid' });

      /* Pause the single-instance API and stop it on its port. */
      await client.pause('role-switch-api', {
        drainTimeoutMs: 1_000,
        waitTimeoutMs: 5_000,
        maxPauseMs: 10_000,
      });
      await apiV1.stop(true);
      apiV1 = null;

      /* Role-to-role call through the injected switch address is queued during the pause. */
      const viaSwitch = httpGet(injectedAddress, '/data', {
        Host: 'api.example.invalid',
      });
      await until(async () => {
        const status = await client.status();
        const service = status.services.find((entry) => entry.name === 'role-switch-api');
        return service?.state === 'paused' && service.queued === 1;
      }, 5_000);

      /* Negative control: calling the stopped role's port directly fails with ECONNREFUSED. */
      const directError = await httpGet(`127.0.0.1:${apiPort}`, '/data', {
        Host: 'api.example.invalid',
      }).then(
        () => null,
        (error: NodeJS.ErrnoException) => error.code ?? error.message,
      );
      expect(directError).toBe('ECONNREFUSED');

      /* Restart the single-instance role on the same port and resume the switch. */
      apiV2 = startApi(apiPort, 'v2');
      await client.resume('role-switch-api', {
        health: { path: '/health', timeoutMs: 3_000 },
      });

      expect(await viaSwitch).toEqual({ status: 200, body: 'v2:api.example.invalid' });
    } finally {
      await apiV1?.stop(true);
      await apiV2?.stop(true);
      await stopProcessGroup(started.process);
    }
  }, 120_000);
});

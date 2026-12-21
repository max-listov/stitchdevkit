import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { SystemdUnitInstallCheckpoint } from '../src/adapters/systemd-host-driver.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import type { ReleaseProcessAction } from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  type TrafficSwitchClient,
  TrafficSwitchRefusal,
} from '../src/traffic-switch/client.ts';
import {
  activationFailure,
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

const tempRoot = temporaryRoots();
const STANDBY_PORTS = { API_PORT: '4921', WEB_PORT: '3921' };
const API_SERVICE = 'zero-downtime-systemd-primary-production-api';
const WEB_SERVICE = 'zero-downtime-systemd-primary-production-web';
const ROUTES: ReadonlyArray<{ id: string; targetId: 'api' | 'web' }> = [
  { id: 'api', targetId: 'api' },
  { id: 'web', targetId: 'web' },
];

const STANDBY_ROLES: ReadonlyArray<'api' | 'web'> = ['api', 'web'];

class MixedDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;
  events: string[] = [];
  failNextStartForUnit: string | null = null;

  override async start(unit: string): Promise<void> {
    const standby = STANDBY_ROLES.find((name) => unit === `${name}-standby.service`);
    if (standby && this.standbyContext) {
      this.calls.push(`start:${unit}`);
      this.events.push(`start:${unit}`);
      seedStandbyUnits({
        driver: this,
        ...this.standbyContext,
        standbyPorts: STANDBY_PORTS,
        targets: [
          standby === 'api' ? ['api', 'API_PORT', 8801] : ['web', 'WEB_PORT', 8802],
        ],
        startedAt: 500_000,
      });
      return;
    }
    this.events.push(`start:${unit}`);
    if (this.failNextStartForUnit === unit) {
      this.failNextStartForUnit = null;
      throw new Error(`injected restore failure for ${unit}`);
    }
    await super.start(unit);
  }

  override async stop(unit: string): Promise<void> {
    this.events.push(`stop:${unit}`);
    await super.stop(unit);
  }

  override async installUnit(
    context: ReleaseProcessContext,
    unit: string,
    expectedSha256: string,
  ): Promise<SystemdUnitInstallCheckpoint> {
    this.events.push(`install:${unit}`);
    return await super.installUnit(context, unit, expectedSha256);
  }

  override async commitUnits(
    checkpoints: readonly SystemdUnitInstallCheckpoint[],
  ): Promise<void> {
    this.events.push('daemon-reload');
    await super.commitUnits(checkpoints);
  }
}

/** The switch's pause and resume of each service, in the driver's own order of events. */
function recordingPauses(
  mem: ReturnType<typeof switchInMemory>,
  driver: MixedDriver,
): TrafficSwitchClient {
  return {
    ...mem.client,
    async pause(name, request) {
      driver.events.push(`pause:${name}`);
      return await mem.client.pause(name, request);
    },
    async resume(name, request) {
      const resumed = await mem.client.resume(name, request);
      driver.events.push(`resume:${name}`);
      return resumed;
    },
  };
}

function unhealthy(service: string, target: string): TrafficSwitchRefusal {
  return new TrafficSwitchRefusal({
    code: 'candidate-unhealthy',
    status: 503,
    message: `target ${target} of "${service}" did not answer healthy`,
    action: 'fix the target and retry',
  });
}

async function setupMixed(
  wrapClient?: (
    routing: ReturnType<typeof switchInMemory>,
    driver: MixedDriver,
  ) => TrafficSwitchClient,
  /** The role restarted in place under a pause; the other overlaps (the fixture's web depends on api). */
  paused: 'api' | 'web' = 'api',
) {
  const runtimeRoot = await tempRoot('mixed-pause-order-');
  const stateRoot = path.join(runtimeRoot, 'state');
  const driver = new MixedDriver();
  const routing = switchInMemory({
    [API_SERVICE]: '127.0.0.1:4000',
    [WEB_SERVICE]: '127.0.0.1:3000',
  });
  const client = wrapClient ? wrapClient(routing, driver) : routing.client;
  const through = createSwitchTargetBindingHandoff({
    client,
    installedRoutes: async () => {
      const identity = resolveReleaseObservationIdentity(project);
      if (!identity) throw new Error('missing deployment identity');
      return ROUTES.map((route) => ({
        identity,
        routeId: route.id,
        upstream: 'http://127.0.0.1:8080',
      }));
    },
  });
  const baseProject = makeHandoffProject(runtimeRoot, driver, through.handoff, {
    probe: { kind: 'http', url: 'http://127.0.0.1:4000/ready', timeoutMs: 2_000 },
    routes: ROUTES,
    singleInstance: { [paused]: { maxPauseMs: 15_000 } },
  });
  const processActivation: { targetBindingStrategy: 'zero-downtime' } = {
    targetBindingStrategy: 'zero-downtime',
  };
  const project = {
    ...baseProject,
    processActivation,
  };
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
    issuedPorts: CANONICAL_PORTS,
    issuedStandbyPorts: STANDBY_PORTS,
  };
  const before = await project.processSupervisor.inspect(context);
  const actions: Record<string, ReleaseProcessAction> = {
    api: 'reconcile',
    worker: 'skip',
    web: 'reconcile',
  };
  const bindings = makeHandoffBindings({
    sha: TARGET_SHA,
    releaseRoot: next.releaseRoot,
    unitShaByProcess: next.unitShaByProcess,
    skipWorker: {
      sha: PREVIOUS_SHA,
      releaseRoot: prev.releaseRoot,
      unitSha: prev.unitShaByProcess.worker ?? '',
    },
  });
  const activate = () =>
    project.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: ['api', 'web'],
      bindings,
      before,
      actions,
      async switchCurrent() {},
      async restoreCurrent() {},
    });
  return { driver, routing, activate };
}

describe('mixed overlap + single-instance pause resume order', () => {
  test("the api's pause holds only its own stop, start and readiness; the reload and the web run outside it", async () => {
    const { driver, activate } = await setupMixed(recordingPauses);
    const result = await activate();
    expect(result.servingGeneration).toBe('target');
    const { events } = driver;
    const paused = events.indexOf(`pause:${API_SERVICE}`);
    const resumed = events.indexOf(`resume:${API_SERVICE}`);
    expect(paused).toBeGreaterThan(-1);
    expect(events.slice(paused + 1, resumed)).toEqual([
      'stop:api.service',
      'start:api.service',
    ]);
    expect(events).toEqual([
      'install:web-standby.service',
      'start:web-standby.service',
      'install:api.service',
      'install:web.service',
      'daemon-reload',
      'stop:web.service',
      `pause:${API_SERVICE}`,
      'stop:api.service',
      'start:api.service',
      `resume:${API_SERVICE}`,
      'start:web.service',
      'stop:web-standby.service',
    ]);
    expect(result.timeline?.trafficPauses).toHaveLength(1);
    const stops = result.timeline?.oldProcessStops ?? {};
    const pause = result.timeline?.trafficPauses?.[0];
    expect(Date.parse(stops.api ?? '')).toBeGreaterThanOrEqual(
      Date.parse(pause?.pausedAt ?? ''),
    );
    expect(Date.parse(stops.web ?? '')).toBeLessThanOrEqual(
      Date.parse(pause?.pausedAt ?? ''),
    );
  });

  test('an overlapping role the paused one depends on stops after the pause, not inside it', async () => {
    const { driver, activate } = await setupMixed(recordingPauses, 'web');
    const result = await activate();
    expect(result.servingGeneration).toBe('target');
    expect(driver.events).toEqual([
      'install:api-standby.service',
      'start:api-standby.service',
      'install:api.service',
      'install:web.service',
      'daemon-reload',
      `pause:${WEB_SERVICE}`,
      'stop:web.service',
      'start:web.service',
      `resume:${WEB_SERVICE}`,
      'stop:api.service',
      'start:api.service',
      'stop:api-standby.service',
    ]);
  });

  test('resumes paused api before switching overlap web to canonical when web depends on api', async () => {
    const apiStatesDuringWebCanonicalDeploy: (string | null)[] = [];
    const { routing, activate } = await setupMixed((mem) => ({
      ...mem.client,
      async deploy(name, request) {
        if (name === WEB_SERVICE && request.target === '127.0.0.1:3000') {
          const apiState = mem.state(API_SERVICE);
          apiStatesDuringWebCanonicalDeploy.push(apiState);
          if (apiState !== 'running') {
            throw new Error(
              `deadlock: ${WEB_SERVICE} deploy ran while ${API_SERVICE} was ${apiState}`,
            );
          }
        }
        return await mem.client.deploy(name, request);
      },
    }));

    const result = await activate();
    expect(result.servingGeneration).toBe('target');
    expect(apiStatesDuringWebCanonicalDeploy).toEqual(['running']);
    expect(routing.calls).toEqual([
      `rename ${API_SERVICE} ${API_SERVICE}`,
      `deploy ${WEB_SERVICE} 127.0.0.1:3921 health=/ready`,
      `pause ${API_SERVICE} maxPauseMs=15000`,
      `resume ${API_SERVICE} health=/ready`,
      `deploy ${WEB_SERVICE} 127.0.0.1:3000 health=/ready`,
    ]);
    expect(result.timeline?.trafficPauses).toHaveLength(1);
    expect(result.timeline?.trafficSwitches).toHaveLength(2);
  });

  test('skips target overlap final switch and restores api before web when new api fails resume', async () => {
    let resumeCalls = 0;
    const apiStatesOnWebCanonical: (string | null)[] = [];
    const { routing, activate } = await setupMixed((mem) => ({
      ...mem.client,
      async deploy(name, request) {
        if (name === WEB_SERVICE && request.target === '127.0.0.1:3000') {
          apiStatesOnWebCanonical.push(mem.state(API_SERVICE));
        }
        return await mem.client.deploy(name, request);
      },
      async resume(name, request) {
        resumeCalls += 1;
        if (resumeCalls === 1) throw unhealthy(name, '127.0.0.1:4000');
        return await mem.client.resume(name, request);
      },
    }));

    const failure = activationFailure(await activate().catch((error) => error));
    expect(failure.result.servingGeneration).toBe('previous');
    expect(routing.state(API_SERVICE)).toBe('running');
    expect(apiStatesOnWebCanonical).toEqual(['running']);
    expect(routing.calls).toEqual([
      `rename ${API_SERVICE} ${API_SERVICE}`,
      `deploy ${WEB_SERVICE} 127.0.0.1:3921 health=/ready`,
      `pause ${API_SERVICE} maxPauseMs=15000`,
      `resume ${API_SERVICE} health=/ready`,
      `deploy ${WEB_SERVICE} 127.0.0.1:3000 health=/ready`,
    ]);
  });

  test('force-resumes paused api when both target and restored previous fail health-checked resume', async () => {
    const resumeHealthFlags: boolean[] = [];
    const { routing, activate } = await setupMixed((mem) => ({
      ...mem.client,
      async resume(name, request) {
        const hasHealth = request?.health !== undefined;
        resumeHealthFlags.push(hasHealth);
        if (hasHealth) throw unhealthy(name, '127.0.0.1:4000');
        return await mem.client.resume(name, request);
      },
    }));

    const failure = activationFailure(await activate().catch((error) => error));
    expect(failure.result.servingGeneration).toBe('unknown');
    expect(resumeHealthFlags).toEqual([true, true, false]);
    expect(routing.state(API_SERVICE)).toBe('running');
    expect(routing.target(WEB_SERVICE)).toBe('127.0.0.1:3000');
  });

  test('force-resumes paused api in finally when restorePrevious throws before restoreTraffic', async () => {
    let resumeCalls = 0;
    const { routing, activate } = await setupMixed((mem, driver) => ({
      ...mem.client,
      async resume(name, request) {
        if (request?.health !== undefined) {
          resumeCalls += 1;
          if (resumeCalls === 1) {
            driver.failNextStartForUnit = 'api.service';
            throw unhealthy(name, '127.0.0.1:4000');
          }
        }
        return await mem.client.resume(name, request);
      },
    }));

    const failure = activationFailure(await activate().catch((error) => error));
    expect(failure.result.servingGeneration).toBe('unknown');
    expect(resumeCalls).toBe(1);
    expect(routing.target(WEB_SERVICE)).toBe('127.0.0.1:3921');
    expect(routing.state(API_SERVICE)).toBe('running');
    expect(routing.calls).toContain(`resume ${API_SERVICE} health=-`);
  });

  test('re-pauses api before rollback stops it if canonical web deploy fails after api resumed', async () => {
    let webCanonicalAttempts = 0;
    const apiStatesOnWebCanonical: (string | null)[] = [];
    const { driver, routing, activate } = await setupMixed((mem, drv) => ({
      ...mem.client,
      async pause(name, request) {
        drv.events.push(`pause:${name}`);
        return await mem.client.pause(name, request);
      },
      async resume(name, request) {
        drv.events.push(`resume:${name}`);
        return await mem.client.resume(name, request);
      },
      async deploy(name, request) {
        if (name === WEB_SERVICE && request.target === '127.0.0.1:3000') {
          apiStatesOnWebCanonical.push(mem.state(API_SERVICE));
          webCanonicalAttempts += 1;
          if (webCanonicalAttempts === 1) throw unhealthy(name, '127.0.0.1:3000');
        }
        return await mem.client.deploy(name, request);
      },
    }));

    const failure = activationFailure(await activate().catch((error) => error));
    expect(failure.result.servingGeneration).toBe('previous');
    expect(routing.state(API_SERVICE)).toBe('running');
    expect(apiStatesOnWebCanonical).toEqual(['running', 'running']);
    expect(failure.result.timeline?.trafficPauses).toHaveLength(2);
    const secondPause = driver.events.lastIndexOf(`pause:${API_SERVICE}`);
    const rollbackStopApi = driver.events.lastIndexOf('stop:api.service');
    expect(secondPause).toBeGreaterThan(-1);
    expect(rollbackStopApi).toBeGreaterThan(secondPause);
  });
});

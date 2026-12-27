import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseMetadataSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { writeReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { commitProcessActivation } from '../src/engine/stages/activation-commit.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  ProcessActivationIntentSchema,
  ProcessActivationTimelineSchema,
} from '../src/process/process-activation.ts';
import type { ReleaseProcessAction } from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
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

const tempRoot = temporaryRoots();
const STANDBY_PORTS = { API_PORT: '4901', WEB_PORT: '3901' };
const ROUTES = [
  { id: 'api', targetId: 'api' },
  { id: 'web', targetId: 'web' },
];
const SITES = [
  { domain: 'api.example.invalid', environment: 'production', target: 'api', port: 4000 },
  { domain: 'web.example.invalid', environment: 'production', target: 'web', port: 3000 },
];

/** The fake systemd whose standby units come up on their standby ports when started. */
class SwitchedDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;

  override async start(unit: string): Promise<void> {
    const target = ['api', 'web'].find((name) => unit === `${name}-standby.service`);
    if (!target || !this.standbyContext) return super.start(unit);
    this.calls.push(`start:${unit}`);
    const existing = this.units.get(unit);
    /* Model real `systemctl start`: an already-active or activating unit is a no-op. */
    if (existing?.state === 'active' || existing?.state === 'activating') return;
    seedStandbyUnits({
      driver: this,
      ...this.standbyContext,
      standbyPorts: STANDBY_PORTS,
      targets: [target === 'api' ? ['api', 'API_PORT', 8101] : ['web', 'WEB_PORT', 8102]],
      startedAt: 500_000,
    });
  }
}

async function release(options: {
  probe: 'http' | 'application-state';
  mutateWorker?: boolean;
  /** The node's switch instead of one in memory: its layout under a root the test owns. */
  node?: TrafficSwitchNodeLayout;
  /** The switch holds no route yet: the first release behind it. */
  empty?: boolean;
  /** The ports the node issued this release, when they are not the ones the manifest is sealed on. */
  issuedPorts?: Record<string, string>;
  /** Override the project routes (for example, `[]` when no role is served behind the switch). */
  routes?: ReadonlyArray<{ id: string; targetId: string }>;
}) {
  const routes = options.routes ?? ROUTES;
  const sites = options.routes
    ? SITES.filter((site) => routes.some((route) => route.targetId === site.target))
    : SITES;
  const runtimeRoot = await tempRoot('devkit-switch-handoff-');
  const stateRoot = path.join(runtimeRoot, 'state');
  const driver = new SwitchedDriver();
  const routing = switchInMemory(
    options.empty
      ? {}
      : {
          'zero-downtime-systemd-primary-production-api': '127.0.0.1:4000',
          'zero-downtime-systemd-primary-production-web': '127.0.0.1:3000',
        },
  );
  /*
   * What the node's front proxy sends each route to: through the switch, or straight to its
   * process on the first release behind it. A test moves it as the route installer would.
   */
  const installed = {
    upstream: options.empty ? null : 'http://127.0.0.1:8080',
  };
  const through = createSwitchTargetBindingHandoff({
    ...(options.node ? { layout: options.node } : { client: routing.client }),
    installedRoutes: async () => {
      const identity = resolveReleaseObservationIdentity(project);
      if (!identity) throw new Error('the fixture project names its deployment');
      return routes.map((route) => ({
        identity,
        routeId: route.id,
        upstream:
          installed.upstream ?? `http://127.0.0.1:${route.id === 'api' ? 4000 : 3000}`,
      }));
    },
  });
  const project = makeHandoffProject(runtimeRoot, driver, through.handoff, {
    probe:
      options.probe === 'http'
        ? { kind: 'http', url: 'http://127.0.0.1:4000/ready', timeoutMs: 2_000 }
        : { kind: 'application-state', timeoutMs: 2_000 },
    routes,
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
    placements: placementsFromPassport({ domain: { sites } }, '.passport.json'),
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
    issuedPorts: options.issuedPorts ?? CANONICAL_PORTS,
    issuedStandbyPorts: STANDBY_PORTS,
  };
  const before = await project.processSupervisor.inspect(context);
  const actions: Record<string, ReleaseProcessAction> = {
    api: 'reconcile',
    worker: options.mutateWorker ? 'reconcile' : 'skip',
    web: 'reconcile',
  };
  const activate = () =>
    project.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: options.mutateWorker ? ['api', 'web', 'worker'] : ['api', 'web'],
      bindings: makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        unitShaByProcess: next.unitShaByProcess,
        ...(options.mutateWorker
          ? {}
          : {
              skipWorker: {
                sha: PREVIOUS_SHA,
                releaseRoot: prev.releaseRoot,
                unitSha: prev.unitShaByProcess.worker ?? '',
              },
            }),
      }),
      before,
      actions,
      async switchCurrent() {},
      async restoreCurrent() {},
    });
  /* What the engine asks before `current` moves: the same refusals, with nothing started. */
  const preflight = (
    targetBindingStrategy: 'zero-downtime' | 'disruptive' = 'zero-downtime',
  ) => {
    const ask = project.processSupervisor.preflightTargetBindingHandoff;
    if (!ask) throw new Error('the systemd supervisor offers no handoff preflight');
    return ask(context, { actions, targetBindingStrategy });
  };
  const upstreams = () => {
    const ask = project.processSupervisor.routeUpstreams;
    if (!ask) throw new Error('the systemd supervisor offers no route upstreams');
    return ask(context);
  };
  /* What the engine asks before it measures availability: why a zero-downtime release restarts once. */
  const bypass = () => {
    const ask = project.processSupervisor.routesBypassSwitch;
    if (!ask) throw new Error('the systemd supervisor offers no routes-bypass question');
    return ask(context);
  };
  return {
    activate,
    preflight,
    upstreams,
    bypass,
    project,
    driver,
    routing,
    through,
    installed,
    prev,
    stateRoot,
  };
}

describe('a release through the switch moves its routes', () => {
  test('each route moves to its standby candidate, then back to the deployment port, and the standby units go', async () => {
    const { activate, preflight, project, driver, routing, through } = await release({
      probe: 'http',
    });
    expect(project.processSupervisor.capabilities).toEqual({
      targetBindingHandoff: true,
    });
    expect(await project.processSupervisor.placesStandbyPorts?.()).toBeTrue();
    await preflight();
    expect(routing.calls).toEqual([]);
    const result = await activate();

    expect(result.servingGeneration).toBe('target');
    expect(result.interruptionMs).toBeNull();
    expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(result.after.web?.releaseSha).toBe(TARGET_SHA);
    expect(routing.calls).toEqual([
      'deploy zero-downtime-systemd-primary-production-api 127.0.0.1:4901 health=/ready',
      'deploy zero-downtime-systemd-primary-production-web 127.0.0.1:3901 health=/ready',
      'deploy zero-downtime-systemd-primary-production-api 127.0.0.1:4000 health=/ready',
      'deploy zero-downtime-systemd-primary-production-web 127.0.0.1:3000 health=/ready',
    ]);
    expect(routing.target('zero-downtime-systemd-primary-production-api')).toBe(
      '127.0.0.1:4000',
    );
    expect(through.moves.map((move) => move.generation)).toEqual([
      'candidate',
      'candidate',
      'final',
      'final',
    ]);
    /* Each switch of the timeline names the services it moved, where, and what their drain did. */
    const drained = { completed: 2, forced: 0 };
    expect(
      result.timeline?.trafficSwitches.map(({ generation, services }) => ({
        generation,
        services,
      })),
    ).toEqual([
      {
        generation: 'candidate',
        services: [
          {
            service: 'zero-downtime-systemd-primary-production-api',
            target: '127.0.0.1:4901',
            previous: '127.0.0.1:4000',
            drain: drained,
          },
          {
            service: 'zero-downtime-systemd-primary-production-web',
            target: '127.0.0.1:3901',
            previous: '127.0.0.1:3000',
            drain: drained,
          },
        ],
      },
      {
        generation: 'final',
        services: [
          {
            service: 'zero-downtime-systemd-primary-production-api',
            target: '127.0.0.1:4000',
            previous: '127.0.0.1:4901',
            drain: drained,
          },
          {
            service: 'zero-downtime-systemd-primary-production-web',
            target: '127.0.0.1:3000',
            previous: '127.0.0.1:3901',
            drain: drained,
          },
        ],
      },
    ]);
    /* The evidence schema the release journal writes keeps them. */
    const kept = ProcessActivationTimelineSchema.parse(result.timeline);
    expect(kept?.trafficSwitches[0]?.services).toHaveLength(2);
    for (const unit of ['api-standby.service', 'web-standby.service']) {
      expect(driver.calls).toContain(`installUnit:${unit}`);
      expect(driver.calls).toContain(`start:${unit}`);
      expect(driver.calls).toContain(`stop:${unit}`);
      expect(driver.calls).toContain(`restoreUnit:${unit}`);
    }
    expect(driver.calls).toContain('writeBinding:api.standby');
    /* The candidate takes traffic before the previous release stops. */
    expect(driver.calls.indexOf('start:api-standby.service')).toBeLessThan(
      driver.calls.indexOf('stop:api.service'),
    );
  });

  test('a role without HTTP readiness is refused before anything starts, because the switch moves traffic only to a target that answers', async () => {
    const { activate, preflight, driver, routing } = await release({
      probe: 'application-state',
    });
    await expect(preflight()).rejects.toThrow('traffic-switch-readiness-missing');
    await expect(activate()).rejects.toThrow('traffic-switch-readiness-missing');
    expect(routing.calls).toEqual([]);
    expect(driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);
  });

  test('a mutated role the switch does not serve is refused before anything starts', async () => {
    const { activate, preflight, driver, routing } = await release({
      probe: 'http',
      mutateWorker: true,
    });
    await expect(preflight()).rejects.toThrow(
      'traffic-switch-role-without-route: worker',
    );
    await expect(activate()).rejects.toThrow('traffic-switch-role-without-route: worker');
    expect(routing.calls).toEqual([]);
    expect(driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);
  });

  test('a port the node issued under another number than the sealed route is refused, not followed', async () => {
    const { preflight, upstreams, driver, routing } = await release({
      probe: 'http',
      issuedPorts: { ...CANONICAL_PORTS, API_PORT: '4555' },
    });
    const refusal =
      'traffic-switch-route-port-differs: route api is sealed on port 4000 and the node issued API_PORT port 4555';
    /* What the engine asks before `current` moves, and what it asks of a disruptive release. */
    await expect(preflight()).rejects.toThrow(refusal);
    await expect(upstreams()).rejects.toThrow(refusal);
    expect(routing.calls).toEqual([]);
    expect(driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);
  });

  test('a node that declares no switch, or whose switch does not answer, refuses the release before anything starts', async () => {
    const targetRoot = await tempRoot('devkit-switch-node-');
    const node = trafficSwitchNodeLayout({ targetRoot, unit: 'devkit-probe-no-switch' });
    const undeclared = await release({ probe: 'http', node });
    /* Nothing a restart gives such a node: the zero-downtime release keeps its own refusal. */
    expect(await undeclared.bypass()).toBeNull();
    await expect(undeclared.preflight()).rejects.toThrow(
      'traffic-switch-not-installed: this node declares no traffic switch',
    );
    await expect(undeclared.activate()).rejects.toThrow(
      'traffic-switch-not-installed: this node declares no traffic switch',
    );
    expect(undeclared.driver.calls.filter((call) => call.startsWith('start:'))).toEqual(
      [],
    );

    await mkdir(node.settingsDirectory, { recursive: true });
    await writeNodeSettings(node.settingsDirectory, {
      'traffic-switch': { listen: '127.0.0.1:39250' },
    });
    const silent = await release({ probe: 'http', node });
    expect(await silent.bypass()).toBeNull();
    await expect(silent.activate()).rejects.toThrow(
      `traffic-switch-not-installed: the declared switch does not answer on ${node.controlSocket}`,
    );
    expect(silent.driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);

    /* On a node running a working-tree dev build, the on-node refusal points to dev:deliver. */
    const paths = hostAppsPlatformPaths({ targetRoot });
    await mkdir(paths.libraryRoot, { recursive: true });
    await symlink('0.317.0-dev.0123456789ab', path.join(paths.libraryRoot, 'current'));
    const silentOnDev = await release({ probe: 'http', node });
    const devError = await silentOnDev.activate().then(
      () => {
        throw new Error('expected traffic-switch-not-installed');
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(devError).toContain('bun run dev:deliver');
    expect(devError).not.toContain('run `devkit update`');
  });

  test('a route nginx does not send through the switch yet turns a zero-downtime release into one restart, which puts it behind the switch', async () => {
    const { activate, preflight, upstreams, bypass, driver, routing, installed } =
      await release({
        probe: 'http',
        empty: true,
      });
    /* The engine asks first, and runs the release as one that restarts its processes. */
    expect(await bypass()).toBe(
      'the front proxy does not yet send api, web through the switch at 127.0.0.1:8080, so a zero-downtime release restarts its processes once instead of moving them (disruptive), which puts api, web behind it; the next release moves without interruption',
    );
    /* Moved straight to the handoff, a zero-downtime activation still refuses with nothing started. */
    await expect(preflight()).rejects.toThrow(
      'traffic-switch-routes-not-behind-switch: the front proxy does not yet send api, web through the switch at 127.0.0.1:8080',
    );
    /* A disruptive release is asked the same switch, and it answers: it may go ahead. */
    await preflight('disruptive');
    await expect(activate()).rejects.toThrow('traffic-switch-routes-not-behind-switch');
    expect(driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);
    expect(routing.calls).toEqual([]);

    /* Once the processes run, every routed service is settled on its port and nginx is sent to the switch. */
    expect(await upstreams()).toEqual({
      listen: '127.0.0.1:8080',
      routes: ['api', 'web'],
    });
    expect(routing.calls).toEqual([
      'deploy zero-downtime-systemd-primary-production-api 127.0.0.1:4000 health=/ready',
      'deploy zero-downtime-systemd-primary-production-web 127.0.0.1:3000 health=/ready',
    ]);
    expect(routing.target('zero-downtime-systemd-primary-production-api')).toBe(
      '127.0.0.1:4000',
    );
    /* Settled once, it is not moved again. */
    await upstreams();
    expect(routing.calls).toHaveLength(2);
    /*
     * The switch holds both services now, and the route install that would point nginx at it has
     * not happened (or failed): nginx still goes straight to the processes, and the next
     * zero-downtime release would stop the process serving the traffic. It is refused.
     */
    await expect(preflight()).rejects.toThrow(
      'traffic-switch-routes-not-behind-switch: the front proxy does not yet send api, web through the switch',
    );
    expect(driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);
    /* Once the installed fragments send the routes to the switch's address, it goes ahead. */
    installed.upstream = 'http://127.0.0.1:8080';
    await preflight();
    expect(await bypass()).toBeNull();
  });

  test('a disruptive release asks the declared switch before anything restarts', async () => {
    const targetRoot = await tempRoot('devkit-switch-node-');
    const node = trafficSwitchNodeLayout({
      targetRoot,
      unit: 'devkit-probe-silent-switch',
    });
    await mkdir(node.settingsDirectory, { recursive: true });
    await writeNodeSettings(node.settingsDirectory, {
      'traffic-switch': { listen: '127.0.0.1:39251' },
    });
    const silent = await release({ probe: 'http', node });
    await expect(silent.preflight('disruptive')).rejects.toThrow(
      `traffic-switch-not-installed: the declared switch does not answer on ${node.controlSocket}`,
    );
    expect(silent.driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);
    /* The control: a node that declares no switch has nothing to ask a disruptive release. */
    const bare = trafficSwitchNodeLayout({
      targetRoot: await tempRoot('devkit-switch-node-'),
      unit: 'devkit-probe-no-switch',
    });
    await (await release({ probe: 'http', node: bare })).preflight('disruptive');
  });

  test('a disruptive release with no routes behind a declared silent switch passes preflight, returns no switch upstreams and commits activation', async () => {
    const targetRoot = await tempRoot('devkit-switch-node-');
    const node = trafficSwitchNodeLayout({
      targetRoot,
      unit: 'devkit-probe-silent-empty-routes',
    });
    await mkdir(node.settingsDirectory, { recursive: true });
    await writeNodeSettings(node.settingsDirectory, {
      'traffic-switch': { listen: '127.0.0.1:39252' },
    });
    const silent = await release({ probe: 'http', node, routes: [] });
    await silent.preflight('disruptive');
    expect(await silent.upstreams()).toBeNull();
    /* Through the engine commit path: empty routeComposition still calls routeUpstreams after activate. */
    const options = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: TARGET_SHA,
      project: silent.project,
    });
    const layout = createReleaseLayout(options);
    await writeReleaseMetadata(
      layout,
      ReleaseMetadataSchema.parse({
        sha: TARGET_SHA,
        subject: 'empty routes silent switch',
        runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
        preparedAt: new Date().toISOString(),
        previousSha: PREVIOUS_SHA,
        activatedAt: null,
        logOffsets: null,
        preflightProbes: {},
        gateEvidence: { mode: 'executed', reason: 'switch handoff test', gates: [] },
      }),
    );
    const intent = ProcessActivationIntentSchema.parse({
      schemaVersion: 1,
      planDigest: '0'.repeat(64),
      targetBindingStrategy: 'disruptive',
      selectedProcesses: [],
      actions: {},
      intendedBindings: {},
      previousBindings: {},
      before: {},
      createdAt: new Date().toISOString(),
    });
    let switched = false;
    const evidence = await commitProcessActivation({
      options,
      layout,
      intent,
      logOffsets: {},
      processOutputs: {},
      sameRelease: false,
      previouslyVerified: false,
      candidateRouteCheckpoints: [],
      routeComposition: { routes: [] },
      routeUpstreams: silent.upstreams,
      isCurrentSwitched: () => switched,
      async activate() {
        switched = true;
        return { actions: {}, after: {}, observation: 'complete' };
      },
    });
    expect(evidence.progress?.activationCompleted).toBeTrue();
    expect(silent.driver.calls.filter((call) => call.startsWith('start:'))).toEqual([]);
  });

  test('a node without a switch sends its routes to the processes and places no standby port', async () => {
    const targetRoot = await tempRoot('devkit-switch-node-');
    const node = trafficSwitchNodeLayout({ targetRoot, unit: 'devkit-probe-no-switch' });
    const { project, upstreams } = await release({ probe: 'http', node });
    expect(await project.processSupervisor.placesStandbyPorts?.()).toBeFalse();
    expect(await upstreams()).toBeNull();
  });

  test('stops a lingering active or activating standby unit before starting the new candidate', async () => {
    const { activate, driver, prev, stateRoot } = await release({ probe: 'http' });
    /* Seed lingering standby processes left behind on the previous SHA by an aborted release. */
    driver.seed('web-standby.service', {
      state: 'active',
      pid: 9001,
      restartCount: 1,
      startedAt: 400_001,
      env: {
        DEVKIT_RELEASE_SHA: PREVIOUS_SHA,
        DEVKIT_RELEASE_ROOT: prev.releaseRoot,
        DEVKIT_RELEASE_STATE_ROOT: stateRoot,
        WEB_PORT: STANDBY_PORTS.WEB_PORT,
      },
      cwd: prev.releaseRoot,
      executable: '/usr/bin/env',
      argv: ['/usr/bin/env', path.join(prev.releaseRoot, 'dist/web.js')],
      unitBytes: new TextEncoder().encode(prev.unitShaByProcess.web ?? ''),
    });
    driver.seed('api-standby.service', {
      state: 'activating',
      pid: 9002,
      restartCount: 2,
      startedAt: 400_002,
      env: {
        DEVKIT_RELEASE_SHA: PREVIOUS_SHA,
        DEVKIT_RELEASE_ROOT: prev.releaseRoot,
        DEVKIT_RELEASE_STATE_ROOT: stateRoot,
        API_PORT: STANDBY_PORTS.API_PORT,
      },
      cwd: prev.releaseRoot,
      executable: '/usr/bin/env',
      argv: ['/usr/bin/env', path.join(prev.releaseRoot, 'dist/api.js')],
      unitBytes: new TextEncoder().encode(prev.unitShaByProcess.api ?? ''),
    });

    const result = await activate();
    expect(result.servingGeneration).toBe('target');
    expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(result.after.web?.releaseSha).toBe(TARGET_SHA);

    for (const unit of ['api-standby.service', 'web-standby.service']) {
      const installIndex = driver.calls.indexOf(`installUnit:${unit}`);
      const stopBeforeStart = driver.calls.indexOf(`stop:${unit}`);
      const startIndex = driver.calls.indexOf(`start:${unit}`);
      expect(installIndex).toBeGreaterThanOrEqual(0);
      expect(stopBeforeStart).toBeGreaterThan(installIndex);
      expect(startIndex).toBeGreaterThan(stopBeforeStart);
    }

    /* Negative control: a clean release with inactive standby units issues no pre-start stop. */
    const clean = await release({ probe: 'http' });
    const cleanResult = await clean.activate();
    expect(cleanResult.servingGeneration).toBe('target');
    for (const unit of ['api-standby.service', 'web-standby.service']) {
      const startIndex = clean.driver.calls.indexOf(`start:${unit}`);
      const firstStop = clean.driver.calls.indexOf(`stop:${unit}`);
      expect(startIndex).toBeGreaterThanOrEqual(0);
      expect(firstStop).toBeGreaterThan(startIndex);
    }
  });
});

import { beforeAll, expect, spyOn } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { SingleInstanceDeclaration } from '../src/contract/single-instance.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import type { ReleaseProcessAction } from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';
import {
  runSwitchLoad,
  SWITCH_LOAD_HOST,
  SWITCH_RESTART_GAP_MS,
  SwitchListeners,
  SwitchListeningDriver,
} from './fixtures/switch-load-harness.ts';
import {
  activationFailure,
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';
import {
  installedProbeNode,
  trafficSwitchAssets,
} from './fixtures/traffic-switch-node.ts';

const roots = temporaryRoots({ lifetime: 'file' });
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const asset = trafficSwitchAssets(roots);

beforeAll(async () => {
  await asset('first');
}, 300_000);

async function setupNativeSwitchRelease(input: {
  routes: ReadonlyArray<{ id: string; targetId: string }>;
  singleInstance?: Partial<Record<'api' | 'worker' | 'web', SingleInstanceDeclaration>>;
  probeTimeoutMs?: number;
  initialApiBody?: string;
}) {
  const node = await installedProbeNode(roots, await asset('first'));
  const listeners = new SwitchListeners();
  const [api, web, apiStandby, webStandby] = [
    listeners.issue(),
    listeners.issue(),
    listeners.issue(),
    listeners.issue(),
  ];
  const canonical = { API_PORT: String(api), WEB_PORT: String(web) };
  const standby = { API_PORT: String(apiStandby), WEB_PORT: String(webStandby) };
  const runtimeRoot = await roots('switch-native-load-');
  const stateRoot = path.join(runtimeRoot, 'state');
  const driver = new SwitchListeningDriver(listeners, canonical, standby);
  const through = createSwitchTargetBindingHandoff({
    layout: node.layout,
    installedRoutes: async () => {
      const identity = resolveReleaseObservationIdentity(project);
      if (!identity) throw new Error('missing deployment identity');
      return input.routes.map((route) => ({
        identity,
        routeId: route.id,
        upstream: `http://127.0.0.1:${node.port}`,
      }));
    },
  });
  const project = makeHandoffProject(runtimeRoot, driver, through.handoff, {
    probe: {
      kind: 'http',
      url: `http://127.0.0.1:${api}/ready`,
      timeoutMs: input.probeTimeoutMs ?? 2_000,
    },
    routes: input.routes,
    ...(input.singleInstance ? { singleInstance: input.singleInstance } : {}),
  });
  const prev = await seedHandoffReleaseTree(
    runtimeRoot,
    PREVIOUS_SHA,
    project,
    canonical,
  );
  const next = await seedHandoffReleaseTree(runtimeRoot, TARGET_SHA, project, canonical);
  const sites = input.routes.map((route) => ({
    domain: route.id === 'api' ? SWITCH_LOAD_HOST : 'web.example.invalid',
    environment: 'production',
    target: route.targetId,
    port: route.id === 'api' ? api : web,
  }));
  const manifest = createProductionRuntimeManifest({
    project,
    repositoryId: 'owner/app',
    placements: placementsFromPassport({ domain: { sites } }, '.passport.json'),
    issuedPorts: canonical,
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
    ports: canonical,
    unitShaByProcess: prev.unitShaByProcess,
  });
  listeners.open('api.service', api, { responseBody: input.initialApiBody ?? 'A' });
  if (input.routes.some((route) => route.targetId === 'web')) {
    listeners.open('web.service', web, { responseBody: 'A' });
  } else {
    driver.units.delete('web.service');
  }
  const context: ReleaseProcessContext = {
    project,
    sha: TARGET_SHA,
    releaseRoot: next.releaseRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    stateRoot,
    issuedPorts: canonical,
    issuedStandbyPorts: standby,
  };
  const routeUpstreams = project.processSupervisor.routeUpstreams;
  if (!routeUpstreams) throw new Error('missing routeUpstreams');
  await routeUpstreams(context);
  return { node, listeners, driver, project, prev, next, context, api, web };
}

nativeTest(
  'standby cleanup failure after switching to final keeps final serving with zero request errors under load',
  async () => {
    const env = await setupNativeSwitchRelease({
      routes: [
        { id: 'api', targetId: 'api' },
        { id: 'web', targetId: 'web' },
      ],
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      env.driver.failStopFor = 'api-standby.service';
      const before = await env.project.processSupervisor.inspect(env.context);
      const actions: Record<string, ReleaseProcessAction> = {
        api: 'reconcile',
        worker: 'skip',
        web: 'reconcile',
      };
      const throughSwitch = runSwitchLoad(
        `http://127.0.0.1:${env.node.port}/`,
        SWITCH_LOAD_HOST,
        'cleanup-load',
      );
      await until(
        () => throughSwitch.ok() >= 150,
        30_000,
        'load answered before cleanup-failure release',
      );
      const activation = (async () => {
        const result = await env.project.processSupervisor.activate(env.context, {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: ['api', 'web'],
          bindings: makeHandoffBindings({
            sha: TARGET_SHA,
            releaseRoot: env.next.releaseRoot,
            unitShaByProcess: env.next.unitShaByProcess,
            skipWorker: {
              sha: PREVIOUS_SHA,
              releaseRoot: env.prev.releaseRoot,
              unitSha: env.prev.unitShaByProcess.worker ?? '',
            },
          }),
          before,
          actions,
          async switchCurrent() {},
          async restoreCurrent() {
            throw new Error('restoreCurrent must not run on standby cleanup failure');
          },
        });
        const settled = throughSwitch.ok();
        await until(
          () => throughSwitch.ok() >= settled + 150,
          30_000,
          'final stayed serving after standby cleanup failure',
        );
        return result;
      })();
      const [released] = await Promise.allSettled([activation]);
      const switched = await throughSwitch.stop();
      if (released.status === 'rejected') throw released.reason;
      const result = released.value;

      console.log(
        `→ cleanup-failure load: ${switched.ids.length} answered, ${switched.bad} failed, cleanupFailure=${result.cleanupFailure}`,
      );
      expect(result.servingGeneration).toBe('target');
      expect(result.interruptionMs).toBeNull();
      expect(result.cleanupFailure).toContain(
        'injected standby stop failure for api-standby.service',
      );
      expect({ failed: switched.bad, errors: switched.errors }).toEqual({
        failed: 0,
        errors: {},
      });
      expect(
        switched.ids.filter((id) => (env.listeners.seen.get(id) ?? 0) !== 1),
      ).toEqual([]);
      expect(env.driver.units.get('api.service')?.state).toBe('active');
      expect(result.after.api?.releaseSha).toBe(TARGET_SHA);

      const status = await trafficSwitchClient({
        socketPath: env.node.layout.controlSocket,
      }).status();
      expect(
        status.services.find(
          (s) => s.name === 'zero-downtime-systemd-primary-production-api',
        )?.target.address,
      ).toBe(`127.0.0.1:${env.api}`);
    } finally {
      warn.mockRestore();
      env.listeners.closeAll();
      await env.node.remove();
    }
  },
  300_000,
);

nativeTest(
  'single-instance release holds requests under real switch pause with zero errors and measurable latency, while direct load fails',
  async () => {
    const env = await setupNativeSwitchRelease({
      routes: [{ id: 'api', targetId: 'api' }],
      singleInstance: { api: { maxPauseMs: 15_000 } },
      initialApiBody: 'v1',
    });
    try {
      env.driver.bodyFor = (_unit, sha) => (sha === TARGET_SHA ? 'v2' : 'v1');
      const before = await env.project.processSupervisor.inspect(env.context);
      const actions: Record<string, ReleaseProcessAction> = {
        api: 'reconcile',
        worker: 'skip',
      };
      const bindings = makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: env.next.releaseRoot,
        unitShaByProcess: env.next.unitShaByProcess,
        skipWorker: {
          sha: PREVIOUS_SHA,
          releaseRoot: env.prev.releaseRoot,
          unitSha: env.prev.unitShaByProcess.worker ?? '',
        },
      });
      delete bindings.web;
      const throughSwitch = runSwitchLoad(
        `http://127.0.0.1:${env.node.port}/`,
        SWITCH_LOAD_HOST,
        'pause-switch',
        { acceptedBodies: ['v1', 'v2'] },
      );
      const pastSwitch = runSwitchLoad(
        `http://127.0.0.1:${env.api}/`,
        SWITCH_LOAD_HOST,
        'pause-direct',
        { acceptedBodies: ['v1', 'v2'] },
      );
      await until(
        () => throughSwitch.ok() >= 150 && pastSwitch.ok() >= 150,
        30_000,
        'both loads answered before single-instance release',
      );
      const activation = (async () => {
        const result = await env.project.processSupervisor.activate(env.context, {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: ['api'],
          bindings,
          before,
          actions,
          async switchCurrent() {},
          async restoreCurrent() {},
        });
        const settled = throughSwitch.ok();
        await until(
          () => throughSwitch.ok() >= settled + 150,
          30_000,
          'single-instance target answered after resume',
        );
        return result;
      })();
      const [released] = await Promise.allSettled([activation]);
      const switched = await throughSwitch.stop();
      const direct = await pastSwitch.stop();
      if (released.status === 'rejected') throw released.reason;
      const result = released.value;

      console.log(
        `→ single-instance pause: ${switched.ids.length} answered, ${switched.bad} failed, maxLatencyMs=${switched.maxLatencyMs}, bodies=${JSON.stringify(switched.bodies)}; direct without pause: ${direct.ids.length} answered, ${direct.bad} failed ${JSON.stringify(direct.errors)}`,
      );
      expect(result.handoff?.mode).toBe('switch-pause');
      expect(result.servingGeneration).toBe('target');
      expect(result.interruptionMs).toBeNull();
      expect({ failed: switched.bad, errors: switched.errors }).toEqual({
        failed: 0,
        errors: {},
      });
      expect(
        switched.ids.filter((id) => (env.listeners.seen.get(id) ?? 0) !== 1),
      ).toEqual([]);
      expect(switched.bodies.v1 ?? 0).toBeGreaterThan(0);
      expect(switched.bodies.v2 ?? 0).toBeGreaterThan(0);
      expect(switched.maxLatencyMs).toBeGreaterThanOrEqual(SWITCH_RESTART_GAP_MS - 100);
      expect(switched.maxLatencyMs).toBeLessThan(15_000);
      expect(result.timeline?.trafficPauses?.[0]?.pausedMs ?? 0).toBeGreaterThan(0);
      expect(env.driver.calls.some((call) => call.includes('standby'))).toBe(false);
      /* Negative control: same load without pause fails during the restart gap. */
      expect(direct.bad).toBeGreaterThan(0);

      const status = await trafficSwitchClient({
        socketPath: env.node.layout.controlSocket,
      }).status();
      expect(
        status.services.find(
          (s) => s.name === 'zero-downtime-systemd-primary-production-api',
        )?.state,
      ).toBe('running');
    } finally {
      env.listeners.closeAll();
      await env.node.remove();
    }
  },
  300_000,
);

nativeTest(
  'failing new single-instance release during pause rolls back to previous, lifts pause, and keeps serving previous',
  async () => {
    const env = await setupNativeSwitchRelease({
      routes: [{ id: 'api', targetId: 'api' }],
      singleInstance: { api: { maxPauseMs: 15_000 } },
      probeTimeoutMs: 1_200,
      initialApiBody: 'v1',
    });
    try {
      env.driver.bodyFor = (_unit, sha) => (sha === TARGET_SHA ? 'v2' : 'v1');
      /* Target release answers 503 on /ready; previous release answers 200. */
      env.driver.readyStatusFor = (_unit, sha) => (sha === TARGET_SHA ? 503 : 200);
      const before = await env.project.processSupervisor.inspect(env.context);
      const actions: Record<string, ReleaseProcessAction> = {
        api: 'reconcile',
        worker: 'skip',
      };
      const bindings = makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: env.next.releaseRoot,
        unitShaByProcess: env.next.unitShaByProcess,
        skipWorker: {
          sha: PREVIOUS_SHA,
          releaseRoot: env.prev.releaseRoot,
          unitSha: env.prev.unitShaByProcess.worker ?? '',
        },
      });
      delete bindings.web;
      const throughSwitch = runSwitchLoad(
        `http://127.0.0.1:${env.node.port}/`,
        SWITCH_LOAD_HOST,
        'pause-rollback',
        { acceptedBodies: ['v1'] },
      );
      await until(
        () => throughSwitch.ok() >= 100,
        30_000,
        'previous instance answered before failing release',
      );
      let currentRestored = 0;
      const activation = (async () => {
        const error = await env.project.processSupervisor
          .activate(env.context, {
            privateEnvironment: {},
            sameRelease: false,
            previouslyVerified: false,
            targetBindingStrategy: 'zero-downtime',
            selectedProcesses: ['api'],
            bindings,
            before,
            actions,
            async switchCurrent() {},
            async restoreCurrent() {
              currentRestored += 1;
            },
          })
          .catch((cause) => cause);
        const settled = throughSwitch.ok();
        await until(
          () => throughSwitch.ok() >= settled + 100,
          30_000,
          'restored previous instance answered after pause rollback',
        );
        return error;
      })();
      const [outcome] = await Promise.allSettled([activation]);
      const switched = await throughSwitch.stop();
      if (outcome.status === 'rejected') throw outcome.reason;
      const failure = activationFailure(outcome.value);

      console.log(
        `→ pause-rollback load: ${switched.ids.length} answered (v1=${switched.bodies.v1 ?? 0}), ${switched.bad} failed, maxLatencyMs=${switched.maxLatencyMs}`,
      );
      expect(failure.result.servingGeneration).toBe('previous');
      expect(failure.result.after.api?.releaseSha).toBe(PREVIOUS_SHA);
      expect(failure.message).toContain('candidate-unhealthy');
      expect(currentRestored).toBe(1);
      expect({ failed: switched.bad, errors: switched.errors }).toEqual({
        failed: 0,
        errors: {},
      });
      expect(switched.bodies.v1 ?? 0).toBeGreaterThan(0);

      const status = await trafficSwitchClient({
        socketPath: env.node.layout.controlSocket,
      }).status();
      const apiService = status.services.find(
        (s) => s.name === 'zero-downtime-systemd-primary-production-api',
      );
      expect(apiService?.state).toBe('running');
      expect(apiService?.pausedAt).toBeNull();
    } finally {
      env.listeners.closeAll();
      await env.node.remove();
    }
  },
  300_000,
);

nativeTest(
  'mixed overlap + pause release resumes api before switching web to canonical when web /ready and traffic call api through the switch',
  async () => {
    const env = await setupNativeSwitchRelease({
      routes: [
        { id: 'api', targetId: 'api' },
        { id: 'web', targetId: 'web' },
      ],
      singleInstance: { api: { maxPauseMs: 12_000 } },
      probeTimeoutMs: 2_000,
      initialApiBody: 'v1',
    });
    const webFetch = async (request: Request) => {
      const ready = new URL(request.url).pathname === '/ready';
      const upstream = await fetch(
        `http://127.0.0.1:${env.node.port}${ready ? '/ready' : '/'}`,
        {
          method: ready ? 'GET' : 'POST',
          headers: { host: SWITCH_LOAD_HOST },
          signal: AbortSignal.timeout(4_000),
        },
      );
      if (!upstream.ok) return new Response('upstream-failed', { status: 502 });
      return new Response(ready ? 'ok' : await upstream.text());
    };
    let load: ReturnType<typeof runSwitchLoad> | null = null;
    try {
      env.listeners.close('web.service');
      env.listeners.open('web.service', env.web, { fetch: webFetch });
      env.driver.bodyFor = (unit, sha) =>
        unit === 'api.service' ? (sha === TARGET_SHA ? 'v2' : 'v1') : 'web';
      env.driver.fetchFor = (unit) =>
        unit === 'web.service' || unit === 'web-standby.service' ? webFetch : undefined;
      /*
       * What the api's pause must not hold: the host's `daemon-reload`, run for real here because
       * its cost is the host's, and the stop and start of the overlapping web. Each is recorded
       * with the api's state as the real switch answers it at that moment.
       */
      const switchClient = trafficSwitchClient({
        socketPath: env.node.layout.controlSocket,
      });
      const apiState = async () =>
        (await switchClient.status()).services.find(
          (one) => one.name === 'zero-downtime-systemd-primary-production-api',
        )?.state ?? 'missing';
      const apiStateAt: Array<{ step: string; api: string }> = [];
      let reloadMs = 0;
      const commitUnits = env.driver.commitUnits.bind(env.driver);
      env.driver.commitUnits = async (checkpoints) => {
        apiStateAt.push({ step: 'daemon-reload', api: await apiState() });
        const reloadStartedAt = performance.now();
        await requireProcess(['systemctl', 'daemon-reload'], '/', { timeoutMs: 60_000 });
        reloadMs += Math.round(performance.now() - reloadStartedAt);
        await commitUnits(checkpoints);
      };
      const stopUnit = env.driver.stop.bind(env.driver);
      env.driver.stop = async (unit) => {
        if (unit === 'web.service')
          apiStateAt.push({ step: 'stop web', api: await apiState() });
        await stopUnit(unit);
      };
      const startUnit = env.driver.start.bind(env.driver);
      env.driver.start = async (unit) => {
        if (unit === 'web.service')
          apiStateAt.push({ step: 'start web', api: await apiState() });
        await startUnit(unit);
      };
      const before = await env.project.processSupervisor.inspect(env.context);
      load = runSwitchLoad(
        `http://127.0.0.1:${env.node.port}/`,
        'web.example.invalid',
        'mixed-dep',
        { clients: 8, acceptedBodies: ['v1', 'v2'] },
      );
      const activeLoad = load;
      await until(
        () => activeLoad.ok() >= 40,
        30_000,
        'web answered through switch via api',
      );
      const result = await env.project.processSupervisor.activate(env.context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['api', 'web'],
        bindings: makeHandoffBindings({
          sha: TARGET_SHA,
          releaseRoot: env.next.releaseRoot,
          unitShaByProcess: env.next.unitShaByProcess,
          skipWorker: {
            sha: PREVIOUS_SHA,
            releaseRoot: env.prev.releaseRoot,
            unitSha: env.prev.unitShaByProcess.worker ?? '',
          },
        }),
        before,
        actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
        async switchCurrent() {},
        async restoreCurrent() {},
      });
      const settled = activeLoad.ok();
      await until(
        () => activeLoad.ok() >= settled + 40,
        30_000,
        'web stayed healthy after',
      );
      const stats = await activeLoad.stop();
      load = null;
      const pausedMs = result.timeline?.trafficPauses?.[0]?.pausedMs;
      console.log(
        `→ mixed overlap + pause: api paused ${pausedMs} ms by the switch's count; real daemon-reload ${reloadMs} ms; api at ${apiStateAt.map(({ step, api }) => `${step}=${api}`).join(', ')}; load ${stats.ids.length} answered, ${stats.bad} failed, maxLatencyMs=${stats.maxLatencyMs}`,
      );
      expect(result.servingGeneration).toBe('target');
      expect({ failed: stats.bad, errors: stats.errors }).toEqual({
        failed: 0,
        errors: {},
      });
      /* The pause holds the api's own restart only: the reload and the web ran while it served. */
      expect(apiStateAt).toEqual([
        { step: 'daemon-reload', api: 'running' },
        { step: 'stop web', api: 'running' },
        { step: 'start web', api: 'running' },
      ]);
      expect(result.timeline?.trafficPauses).toHaveLength(1);
      expect(pausedMs ?? 0).toBeLessThan(4_000);
      expect(stats.bodies.v1 ?? 0).toBeGreaterThan(0);
      expect(stats.bodies.v2 ?? 0).toBeGreaterThan(0);
    } finally {
      await load?.stop();
      env.listeners.closeAll();
      await env.node.remove();
    }
  },
  300_000,
);

import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { SingleInstanceDeclaration } from '../src/contract/single-instance.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { ProcessActivationTimelineSchema } from '../src/process/process-activation.ts';
import type { ReleaseProcessAction } from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { TRAFFIC_SWITCH_MAX_PAUSE_MS } from '../src/traffic-switch/contract.ts';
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

class StandbyAwareDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;

  override async start(unit: string): Promise<void> {
    const target = ['api', 'web'].find((name) => unit === `${name}-standby.service`);
    if (!target || !this.standbyContext) return super.start(unit);
    this.calls.push(`start:${unit}`);
    seedStandbyUnits({
      driver: this,
      ...this.standbyContext,
      standbyPorts: STANDBY_PORTS,
      targets: [target === 'api' ? ['api', 'API_PORT', 8801] : ['web', 'WEB_PORT', 8802]],
      startedAt: 500_000,
    });
  }
}

async function setupScenario(options: {
  routes: ReadonlyArray<{ id: string; targetId: 'api' | 'worker' | 'web' }>;
  singleInstance: Partial<Record<'api' | 'worker' | 'web', SingleInstanceDeclaration>>;
  strategy?: 'zero-downtime' | 'disruptive';
  behindSwitch?: boolean;
  maxPauseCeilingMs?: number;
}) {
  const runtimeRoot = await tempRoot('single-instance-pause-');
  const stateRoot = path.join(runtimeRoot, 'state');
  const driver = new StandbyAwareDriver();
  const initialServices: Record<string, string> = {};
  if (options.behindSwitch !== false) {
    for (const route of options.routes) {
      initialServices[`zero-downtime-systemd-primary-production-${route.id}`] =
        route.id === 'api' ? '127.0.0.1:4000' : '127.0.0.1:3000';
    }
  }
  const routing = switchInMemory(initialServices);
  const through = createSwitchTargetBindingHandoff({
    client: routing.client,
    ...(options.maxPauseCeilingMs !== undefined
      ? { maxPauseCeilingMs: options.maxPauseCeilingMs }
      : {}),
    installedRoutes: async () => {
      const identity = resolveReleaseObservationIdentity(project);
      if (!identity) throw new Error('missing deployment identity');
      return options.routes.map((route) => ({
        identity,
        routeId: route.id,
        upstream:
          options.behindSwitch === false
            ? `http://127.0.0.1:${route.id === 'api' ? 4000 : 3000}`
            : 'http://127.0.0.1:8080',
      }));
    },
  });
  const baseProject = makeHandoffProject(runtimeRoot, driver, through.handoff, {
    probe: { kind: 'http', url: 'http://127.0.0.1:4000/ready', timeoutMs: 2_000 },
    routes: options.routes,
    singleInstance: options.singleInstance,
  });
  const project = {
    ...baseProject,
    processActivation: {
      targetBindingStrategy: options.strategy ?? 'zero-downtime',
    },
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
  const sites = options.routes.map((route) => ({
    domain: `${route.id}.example.invalid`,
    environment: 'production',
    target: route.targetId,
    port: route.id === 'api' ? 4000 : 3000,
  }));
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
  if (!options.routes.some((route) => route.targetId === 'web')) {
    driver.units.delete('web.service');
  }
  const context: ReleaseProcessContext = {
    project,
    sha: TARGET_SHA,
    releaseRoot: next.releaseRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    stateRoot,
    issuedPorts: CANONICAL_PORTS,
    ...(options.routes.some((route) => !options.singleInstance[route.targetId])
      ? { issuedStandbyPorts: STANDBY_PORTS }
      : {}),
  };
  const before = await project.processSupervisor.inspect(context);
  return { project, driver, routing, through, prev, next, context, before };
}

describe('single-instance role switch pause ceiling, activation, and rollback lifecycle', () => {
  test('refuses maxPauseMs exceeding ceiling BEFORE restarting any unit in both zero-downtime and disruptive modes', async () => {
    const { project, driver, routing, context, before, prev, next } = await setupScenario(
      {
        routes: [{ id: 'api', targetId: 'api' }],
        singleInstance: { api: { maxPauseMs: TRAFFIC_SWITCH_MAX_PAUSE_MS + 5_000 } },
      },
    );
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
    delete bindings.web;
    const actionsSingle: Record<string, ReleaseProcessAction> = {
      api: 'reconcile',
      worker: 'skip',
    };

    await expect(
      project.processSupervisor.preflightTargetBindingHandoff?.(context, {
        actions: actionsSingle,
        targetBindingStrategy: 'zero-downtime',
      }),
    ).rejects.toThrow('traffic-switch-pause-exceeds-ceiling');
    await expect(
      project.processSupervisor.preflightTargetBindingHandoff?.(context, {
        actions: actionsSingle,
        targetBindingStrategy: 'disruptive',
      }),
    ).rejects.toThrow('traffic-switch-pause-exceeds-ceiling');
    await expect(
      project.processSupervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['api'],
        bindings,
        before,
        actions: actionsSingle,
        async switchCurrent() {},
        async restoreCurrent() {},
      }),
    ).rejects.toThrow('traffic-switch-pause-exceeds-ceiling');
    expect(driver.calls).toEqual([]);
    expect(routing.calls).toEqual([]);
  });

  test('releases a single-instance role under switch pause without standby ports or units', async () => {
    const { project, driver, routing, context, before, prev, next } = await setupScenario(
      {
        routes: [{ id: 'api', targetId: 'api' }],
        singleInstance: { api: { maxPauseMs: 15_000 } },
      },
    );
    expect(await project.processSupervisor.placesStandbyPorts?.(project)).toBe(false);
    const actions: Record<string, ReleaseProcessAction> = {
      api: 'reconcile',
      worker: 'skip',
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
    delete bindings.web;
    const { pause, resume } = routing.client;
    routing.client.pause = async (name, request) => {
      driver.calls.push(`pause:${name}`);
      return await pause(name, request);
    };
    routing.client.resume = async (name, request) => {
      const resumed = await resume(name, request);
      driver.calls.push(`resume:${name}`);
      return resumed;
    };

    let currentSwitches = 0;
    const result = await project.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: ['api'],
      bindings,
      before,
      actions,
      async switchCurrent() {
        currentSwitches += 1;
      },
      async restoreCurrent() {},
    });

    expect(result.servingGeneration).toBe('target');
    expect(result.interruptionMs).toBeNull();
    expect(result.handoff?.mode).toBe('switch-pause');
    expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(currentSwitches).toBe(1);
    expect(routing.calls).toEqual([
      'rename zero-downtime-systemd-primary-production-api zero-downtime-systemd-primary-production-api',
      'pause zero-downtime-systemd-primary-production-api maxPauseMs=15000',
      'resume zero-downtime-systemd-primary-production-api health=/ready',
    ]);
    expect(routing.owner('zero-downtime-systemd-primary-production-api')).toEqual({
      projectId: 'zero-downtime-systemd',
      deploymentId: 'primary',
      environment: 'production',
    });
    expect(
      routing.lastPauseRequest('zero-downtime-systemd-primary-production-api'),
    ).toMatchObject({
      maxPauseMs: 15_000,
      waitTimeoutMs: 15_000,
    });
    expect(routing.state('zero-downtime-systemd-primary-production-api')).toBe('running');
    expect(driver.calls.some((call) => call.includes('standby'))).toBe(false);
    expect(
      ProcessActivationTimelineSchema.parse(result.timeline)?.trafficPauses,
    ).toHaveLength(1);
    /* The unit is written and reloaded while the previous one serves; the pause holds only its restart. */
    expect(
      driver.calls.filter((call) =>
        /^(installUnit|commitUnits|stop|start|pause|resume):/.test(call),
      ),
    ).toEqual([
      'installUnit:api.service',
      'commitUnits:api.service',
      'pause:zero-downtime-systemd-primary-production-api',
      'stop:api.service',
      'start:api.service',
      'resume:zero-downtime-systemd-primary-production-api',
    ]);
  });

  test('rolls back to previous unit and lifts pause on start failure or unhealthy resume', async () => {
    const failureModes: readonly ('start-failure' | 'resume-unhealthy')[] = [
      'start-failure',
      'resume-unhealthy',
    ];
    for (const failureMode of failureModes) {
      const { project, driver, routing, context, before, prev, next } =
        await setupScenario({
          routes: [{ id: 'api', targetId: 'api' }],
          singleInstance: { api: { maxPauseMs: 15_000 } },
        });
      const actions: Record<string, ReleaseProcessAction> = {
        api: 'reconcile',
        worker: 'skip',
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
      delete bindings.web;
      if (failureMode === 'start-failure') {
        driver.failStartFor = 'api.service';
      } else {
        let firstResume = true;
        routing.setResumeHealthCheck(() => {
          if (firstResume) {
            firstResume = false;
            return false;
          }
          return true;
        });
      }
      let currentRestored = 0;
      const error = await project.processSupervisor
        .activate(context, {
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

      const failure = activationFailure(error);
      expect(failure.result.servingGeneration).toBe('previous');
      expect(failure.result.observation).toBe('complete');
      expect(failure.result.after.api?.releaseSha).toBe(PREVIOUS_SHA);
      expect(driver.units.get('api.service')?.state).toBe('active');
      /* Pause is NEVER left stuck after rollback. */
      expect(routing.state('zero-downtime-systemd-primary-production-api')).toBe(
        'running',
      );
      if (failureMode === 'resume-unhealthy') {
        expect(currentRestored).toBe(1);
        expect(failure.message).toContain('candidate-unhealthy');
      } else {
        expect(failure.message).toContain('injected start failure for api.service');
      }
    }
  });

  test('disruptive release behind switch pauses single-instance role and lifts pause on rollback', async () => {
    const { project, driver, routing, context, before, prev, next } = await setupScenario(
      {
        routes: [{ id: 'api', targetId: 'api' }],
        singleInstance: { api: { maxPauseMs: 10_000 } },
        strategy: 'disruptive',
      },
    );
    const actions: Record<string, ReleaseProcessAction> = {
      api: 'reconcile',
      worker: 'skip',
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
    delete bindings.web;

    const result = await project.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['api'],
      bindings,
      before,
      actions,
      async switchCurrent() {},
      async restoreCurrent() {},
    });
    expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(routing.calls).toEqual([
      'rename zero-downtime-systemd-primary-production-api zero-downtime-systemd-primary-production-api',
      'pause zero-downtime-systemd-primary-production-api maxPauseMs=10000',
      'resume zero-downtime-systemd-primary-production-api health=/ready',
    ]);
    expect(routing.owner('zero-downtime-systemd-primary-production-api')).toEqual({
      projectId: 'zero-downtime-systemd',
      deploymentId: 'primary',
      environment: 'production',
    });
    expect(routing.state('zero-downtime-systemd-primary-production-api')).toBe('running');
    expect(result.timeline?.trafficPauses).toHaveLength(1);
    expect(driver.calls.some((call) => call.includes('standby'))).toBe(false);
  });

  test('mixed overlap + single-instance release overlaps web on standby while pausing api', async () => {
    const { project, driver, routing, context, before, prev, next } = await setupScenario(
      {
        routes: [
          { id: 'api', targetId: 'api' },
          { id: 'web', targetId: 'web' },
        ],
        singleInstance: { api: { maxPauseMs: 15_000 } },
      },
    );
    expect(await project.processSupervisor.placesStandbyPorts?.(project)).toBe(true);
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
    const result = await project.processSupervisor.activate(context, {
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
    expect(result.servingGeneration).toBe('target');
    expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(result.after.web?.releaseSha).toBe(TARGET_SHA);
    expect(result.timeline?.trafficSwitches).toHaveLength(2);
    expect(result.timeline?.trafficPauses).toHaveLength(1);
    expect(routing.calls).toEqual([
      'rename zero-downtime-systemd-primary-production-api zero-downtime-systemd-primary-production-api',
      'deploy zero-downtime-systemd-primary-production-web 127.0.0.1:3921 health=/ready',
      'pause zero-downtime-systemd-primary-production-api maxPauseMs=15000',
      'resume zero-downtime-systemd-primary-production-api health=/ready',
      'deploy zero-downtime-systemd-primary-production-web 127.0.0.1:3000 health=/ready',
    ]);
    expect(routing.owner('zero-downtime-systemd-primary-production-api')).toEqual({
      projectId: 'zero-downtime-systemd',
      deploymentId: 'primary',
      environment: 'production',
    });
    expect(driver.calls).toContain('start:web-standby.service');
    expect(driver.calls.some((call) => call.includes('api-standby'))).toBe(false);
  });
});

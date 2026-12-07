import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createSystemdTargetBindingHandoff,
  observeSystemdStandbyUnits,
  type SystemdTrafficGeneration,
} from '../src/adapters/systemd-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import {
  CANONICAL_PORTS,
  HandoffSystemdDriver,
  makeHandoffBindings,
  makeHandoffProject,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  seedStandbyUnits,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';

const tempRoot = temporaryRoots();

describe('systemd zero-downtime target-binding handoff reload and guards', () => {
  test('never double-switches current on sameRelease and routes live reload through targetBindingHandoff', async () => {
    const runtimeRoot = await tempRoot('systemd-zdt-same-release-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const standbyPorts = { API_PORT: '4902', WEB_PORT: '3902' };
    const driver = new HandoffSystemdDriver();

    /* First verify missing handoff refuses live reload under zero-downtime (never silently disruptive). */
    const plainProject = makeHandoffProject(runtimeRoot, driver);
    const same = await seedHandoffReleaseTree(
      runtimeRoot,
      TARGET_SHA,
      plainProject,
      CANONICAL_PORTS,
    );
    seedActiveCanonicalUnits({
      driver,
      sha: TARGET_SHA,
      releaseRoot: same.releaseRoot,
      stateRoot,
      ports: CANONICAL_PORTS,
      unitShaByProcess: same.unitShaByProcess,
    });
    const plainContext: ReleaseProcessContext = {
      project: plainProject,
      sha: TARGET_SHA,
      releaseRoot: same.releaseRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
      issuedPorts: CANONICAL_PORTS,
    };
    const before = await plainProject.processSupervisor.inspect(plainContext);
    await expect(
      plainProject.processSupervisor.activate(plainContext, {
        privateEnvironment: {},
        sameRelease: true,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['web'],
        bindings: makeHandoffBindings({
          sha: TARGET_SHA,
          releaseRoot: same.releaseRoot,
          unitShaByProcess: same.unitShaByProcess,
        }),
        before,
        actions: { api: 'skip', worker: 'skip', web: 'reload' },
        async switchCurrent() {
          throw new Error('switchCurrent must not run on sameRelease');
        },
      }),
    ).rejects.toThrow('systemd restart activation is disruptive');
    expect(driver.calls).toEqual([]);

    /* With handoff configured, live reload uses targetBindingHandoff and skips switchCurrent(). */
    let route: SystemdTrafficGeneration = 'previous';
    let switchCurrentCalls = 0;
    const project = makeHandoffProject(
      runtimeRoot,
      driver,
      createSystemdTargetBindingHandoff({
        async startCandidate(ctx) {
          seedStandbyUnits({
            driver,
            releaseRoot: ctx.process.releaseRoot,
            stateRoot,
            standbyPorts,
            targets: [['web', 'WEB_PORT', 8201]],
            startedAt: 600_000,
          });
        },
        async inspectCandidate(ctx) {
          return observeSystemdStandbyUnits({
            context: ctx,
            standbyUnits: { web: 'web-standby.service' },
            standbyPorts: { WEB_PORT: standbyPorts.WEB_PORT },
          });
        },
        async assertCandidateReady() {},
        async switchTrafficToCandidate() {
          route = 'candidate';
        },
        async observeTraffic() {
          return route;
        },
        async assertServing() {},
        async assertFinalReady() {},
        async switchTrafficToFinal() {
          route = 'final';
        },
        async restoreTraffic() {
          route = 'previous';
        },
        async cleanupCandidate() {
          driver.units.delete('web-standby.service');
        },
      }),
    );
    const result = await project.processSupervisor.activate(
      { ...plainContext, project },
      {
        privateEnvironment: {},
        sameRelease: true,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['web'],
        bindings: makeHandoffBindings({
          sha: TARGET_SHA,
          releaseRoot: same.releaseRoot,
          unitShaByProcess: same.unitShaByProcess,
        }),
        before,
        actions: { api: 'skip', worker: 'skip', web: 'reload' },
        async switchCurrent() {
          switchCurrentCalls += 1;
        },
      },
    );
    expect(switchCurrentCalls).toBe(0);
    expect(result.handoff?.mode).toBe('target-binding');
    expect(result.interruptionMs).toBe(0);
    expect(Object.keys(result.timeline?.oldProcessStops ?? {})).toEqual(['web']);
  });

  test('allows cold start under zero-downtime with interruptionMs: 0 and refuses firstAdoptions or non-canonical handoff results', async () => {
    const runtimeRoot = await tempRoot('systemd-zdt-cold-and-refuse-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const driver = new HandoffSystemdDriver();
    const project = makeHandoffProject(runtimeRoot, driver);
    const next = await seedHandoffReleaseTree(
      runtimeRoot,
      TARGET_SHA,
      project,
      CANONICAL_PORTS,
    );
    const context: ReleaseProcessContext = {
      project,
      sha: TARGET_SHA,
      releaseRoot: next.releaseRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
      issuedPorts: CANONICAL_PORTS,
    };

    /* Cold start: all units inactive, no handoff needed, interruptionMs === 0. */
    const coldResult = await project.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: ['api', 'worker', 'web'],
      bindings: makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        unitShaByProcess: next.unitShaByProcess,
      }),
      before: {},
      actions: { api: 'reconcile', worker: 'reconcile', web: 'reconcile' },
      async switchCurrent() {},
    });
    expect(coldResult.interruptionMs).toBe(0);
    expect(coldResult.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(coldResult.after.web?.releaseSha).toBe(TARGET_SHA);

    /* Unbound active unit (firstAdoption): refuses before mutating anything. */
    const adoptionDriver = new HandoffSystemdDriver();
    adoptionDriver.seed('api.service', {
      state: 'active',
      pid: 999,
      restartCount: 0,
      startedAt: 1000,
      env: { UNBOUND: '1' },
      cwd: '/tmp',
      executable: '/usr/bin/env',
      argv: ['/usr/bin/env', '/tmp/legacy.js'],
      unitBytes: null,
    });
    const adoptionProject = makeHandoffProject(runtimeRoot, adoptionDriver);
    await expect(
      adoptionProject.processSupervisor.activate(
        { ...context, project: adoptionProject },
        {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: ['api', 'worker', 'web'],
          bindings: makeHandoffBindings({
            sha: TARGET_SHA,
            releaseRoot: next.releaseRoot,
            unitShaByProcess: next.unitShaByProcess,
          }),
          before: {},
          actions: { api: 'reconcile', worker: 'reconcile', web: 'reconcile' },
          async switchCurrent() {},
        },
      ),
    ).rejects.toThrow('Zero-downtime activation cannot adopt unbound systemd units: api');
    expect(adoptionDriver.calls).toEqual([]);

    /* Custom handoff returning no target-binding evidence must fail closed. */
    const badHandoffProject = makeHandoffProject(
      runtimeRoot,
      driver,
      async (_ctx, input) => ({
        actions: input.actions,
        after: input.before,
        observation: 'complete',
        servingGeneration: 'target',
        interruptionMs: 0,
      }),
    );
    const before = await badHandoffProject.processSupervisor.inspect({
      ...context,
      project: badHandoffProject,
    });
    await expect(
      badHandoffProject.processSupervisor.activate(
        { ...context, project: badHandoffProject },
        {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: ['web'],
          bindings: makeHandoffBindings({
            sha: TARGET_SHA,
            releaseRoot: next.releaseRoot,
            unitShaByProcess: next.unitShaByProcess,
          }),
          before,
          actions: { api: 'skip', worker: 'skip', web: 'reconcile' },
          async switchCurrent() {},
        },
      ),
    ).rejects.toThrow('systemd target-binding handoff returned no lifecycle evidence');
  });
});

import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  observeSystemdStandbyUnits,
  type SystemdTrafficGeneration,
  systemdHandoffLifecycle,
} from '../src/adapters/systemd-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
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

const tempRoot = temporaryRoots();

describe('systemd zero-downtime target-binding handoff lifecycle', () => {
  test('declares capabilities.targetBindingHandoff truthfully and executes full dependency-ordered handoff with standby port overrides and observeUntilReadable readback', async () => {
    const runtimeRoot = await tempRoot('systemd-zdt-full-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const standbyPorts = { API_PORT: '4901', WEB_PORT: '3901' };
    const driver = new HandoffSystemdDriver();

    const defaultProject = makeHandoffProject(runtimeRoot, driver);
    expect(defaultProject.processSupervisor.capabilities?.targetBindingHandoff).toBe(
      true,
    );
    const plainProject = makeHandoffProject(runtimeRoot, driver, null);
    expect(plainProject.processSupervisor.capabilities?.targetBindingHandoff).toBe(false);

    const trace: string[] = [];
    let route: SystemdTrafficGeneration = 'previous';
    let standbyCleaned = false;

    const handoff = systemdHandoffLifecycle({
      async startCandidate(context) {
        trace.push('startCandidate');
        expect(context.previousShas).toEqual([PREVIOUS_SHA]);
        expect(context.targetSha).toBe(TARGET_SHA);
        /* Prove observeSystemdStandbyUnits polls through Type=simple unreadability. */
        seedStandbyUnits({
          driver,
          releaseRoot: context.process.releaseRoot,
          stateRoot,
          standbyPorts,
          targets: [
            ['api', 'API_PORT', 8101],
            ['web', 'WEB_PORT', 8102],
          ],
          startedAt: 500_000,
          unreadPollsRemaining: 1,
        });
      },
      async inspectCandidate(context) {
        trace.push('inspectCandidate');
        return observeSystemdStandbyUnits({
          context,
          standbyUnits: {
            api: 'api-standby.service',
            web: 'web-standby.service',
          },
          standbyPorts,
        });
      },
      async assertCandidateReady() {
        trace.push('assertCandidateReady');
      },
      async warmCandidate() {
        trace.push('warmCandidate');
      },
      async switchTrafficToCandidate() {
        trace.push('switchTrafficToCandidate');
        route = 'candidate';
      },
      async observeTraffic() {
        return route;
      },
      async assertServing(_context, generation) {
        trace.push(`assertServing:${generation}`);
        expect(route).toBe(generation);
      },
      async assertFinalReady() {
        trace.push('assertFinalReady');
      },
      async warmFinal() {
        trace.push('warmFinal');
      },
      async switchTrafficToFinal() {
        trace.push('switchTrafficToFinal');
        route = 'final';
      },
      async restoreTraffic() {
        trace.push('restoreTraffic');
        route = 'previous';
      },
      async cleanupCandidate() {
        trace.push('cleanupCandidate');
        standbyCleaned = true;
        driver.units.delete('api-standby.service');
        driver.units.delete('web-standby.service');
      },
    });

    const project = makeHandoffProject(runtimeRoot, driver, handoff);
    expect(project.processSupervisor.capabilities?.targetBindingHandoff).toBe(true);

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
    };
    const before = await project.processSupervisor.inspect(context);

    let switchCurrentCalls = 0;
    const beforeCandidateStartNames: string[][] = [];
    const result = await project.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: ['api', 'web'],
      bindings: makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        unitShaByProcess: next.unitShaByProcess,
        skipWorker: {
          sha: PREVIOUS_SHA,
          releaseRoot: prev.releaseRoot,
          unitSha: prev.unitShaByProcess.worker ?? '',
        },
      }),
      before,
      actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
      async beforeCandidateStart(mutated) {
        trace.push(`beforeCandidateStart:${mutated.join(',')}`);
        beforeCandidateStartNames.push([...mutated]);
        /* Simulate Type=simple delayed readback on the newly started final canonical web unit. */
        const canonicalWeb = driver.units.get('web.service');
        if (canonicalWeb) canonicalWeb.unreadPollsRemaining = 1;
      },
      async switchCurrent() {
        trace.push('switchCurrent');
        switchCurrentCalls += 1;
      },
      async restoreCurrent() {
        trace.push('restoreCurrent');
      },
    });

    expect(result.servingGeneration).toBe('target');
    expect(result.interruptionMs).toBeNull();
    expect(result.handoff).toEqual({
      mode: 'target-binding',
      previousShas: [PREVIOUS_SHA],
      targetSha: TARGET_SHA,
      states: [
        'old-serving',
        'target-starting',
        'target-ready',
        'traffic-switched',
        'old-stopped',
      ],
    });
    expect(switchCurrentCalls).toBe(1);
    expect(standbyCleaned).toBe(true);
    expect(beforeCandidateStartNames).toEqual([['api', 'web']]);
    expect(Object.keys(result.timeline?.oldProcessStops ?? {}).sort()).toEqual([
      'api',
      'web',
    ]);
    expect(result.timeline?.oldProcessStops.worker).toBeUndefined();
    expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(result.after.web?.releaseSha).toBe(TARGET_SHA);
    expect(result.after.worker?.releaseSha).toBe(PREVIOUS_SHA);
    expect(result.after.worker?.pid).toBe(before.worker?.pid);

    /* Install+commit units while the previous ones serve; stop dependent web before api; start api then web. */
    const driverLifecycle = driver.calls.filter(
      (call) =>
        call.startsWith('stop:') ||
        call.startsWith('start:') ||
        call.startsWith('installUnit:') ||
        call.startsWith('commitUnits:'),
    );
    expect(driverLifecycle).toEqual([
      'installUnit:api.service',
      'installUnit:web.service',
      'commitUnits:api.service,web.service',
      'stop:web.service',
      'stop:api.service',
      'start:api.service',
      'start:web.service',
    ]);
    expect(trace).toEqual([
      'startCandidate',
      'inspectCandidate',
      'assertCandidateReady',
      'warmCandidate',
      'switchTrafficToCandidate',
      'assertServing:candidate',
      'switchCurrent',
      'beforeCandidateStart:api,web',
      'assertFinalReady',
      'warmFinal',
      'switchTrafficToFinal',
      'assertServing:final',
      'cleanupCandidate',
    ]);
  });
});

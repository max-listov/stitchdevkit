import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createSystemdTargetBindingHandoff,
  observeSystemdStandbyUnits,
  type SystemdTrafficGeneration,
} from '../src/adapters/systemd-handoff.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../src/contract/adapters.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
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

const tempRoot = temporaryRoots();

describe('systemd zero-downtime target-binding handoff rollback', () => {
  test('rolls back cleanly on startFinal failure and switches traffic back to candidate BEFORE cleanupFinal on final-serving failure (without double cleanup)', async () => {
    const runtimeRoot = await tempRoot('systemd-zdt-rollback-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const standbyPorts = { API_PORT: '4903', WEB_PORT: '3903' };

    const failModes: ReadonlyArray<'startFinal' | 'assertFinalServing' | 'badDigest'> = [
      'startFinal',
      'assertFinalServing',
      'badDigest',
    ];
    for (const failMode of failModes) {
      const driver = new HandoffSystemdDriver();
      const events: string[] = [];
      let route: SystemdTrafficGeneration = 'previous';
      let currentTarget: 'previous' | 'target' = 'previous';
      let standbyAlive = false;

      const handoff = createSystemdTargetBindingHandoff({
        async startCandidate(ctx) {
          standbyAlive = true;
          events.push('startCandidate');
          seedStandbyUnits({
            driver,
            releaseRoot: ctx.process.releaseRoot,
            stateRoot,
            standbyPorts,
            targets: [
              ['api', 'API_PORT', 8301],
              ['web', 'WEB_PORT', 8302],
            ],
            startedAt: 700_000,
          });
        },
        async inspectCandidate(ctx) {
          return observeSystemdStandbyUnits({
            context: ctx,
            standbyUnits: {
              api: 'api-standby.service',
              web: 'web-standby.service',
            },
            standbyPorts,
          });
        },
        async assertCandidateReady() {},
        async switchTrafficToCandidate() {
          events.push('switchTrafficToCandidate');
          route = 'candidate';
        },
        async observeTraffic() {
          return route;
        },
        async assertServing(_ctx, generation) {
          events.push(`assertServing:${generation}`);
          if (failMode === 'assertFinalServing' && generation === 'final') {
            throw new Error('final serving probe failed');
          }
        },
        async assertFinalReady() {
          events.push('assertFinalReady');
        },
        async switchTrafficToFinal() {
          events.push('switchTrafficToFinal');
          route = 'final';
        },
        async restoreTraffic() {
          events.push('restoreTraffic');
          route = 'previous';
        },
        async assertPreviousReady() {
          events.push('assertPreviousReady');
        },
        async cleanupCandidate() {
          events.push('cleanupCandidate');
          standbyAlive = false;
          driver.units.delete('api-standby.service');
          driver.units.delete('web-standby.service');
        },
      });

      const project = makeHandoffProject(runtimeRoot, driver, handoff);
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
      const before: Record<string, ReleaseProcessSnapshot> =
        await project.processSupervisor.inspect(context);

      if (failMode === 'startFinal') {
        driver.failStartFor = 'web.service';
      }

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
      if (failMode === 'badDigest') {
        /* Corrupt observed canonical digest after install to verify assertFinalSnapshots catches it. */
        const originalStart = driver.start.bind(driver);
        driver.start = async (unit: string) => {
          await originalStart(unit);
          if (unit === 'web.service') {
            const entry = driver.units.get(unit);
            if (entry && entry.env.DEVKIT_RELEASE_SHA === TARGET_SHA) {
              entry.definitionSha256 = 'f'.repeat(64);
            }
          }
        };
      }

      /* Spy on stop() to assert traffic is NEVER pointing at final when cleanupFinal stops final units. */
      const routesWhenFinalStopped: SystemdTrafficGeneration[] = [];
      const wrappedStop = driver.stop.bind(driver);
      let stopPhaseCount = 0;
      driver.stop = async (unit: string) => {
        stopPhaseCount += 1;
        if (stopPhaseCount > 2) {
          routesWhenFinalStopped.push(route);
          events.push(`cleanupStop:${unit}`);
        }
        await wrappedStop(unit);
      };

      const input: ReleaseProcessActivationInput = {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['api', 'web'],
        bindings,
        before,
        actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
        async switchCurrent() {
          events.push('switchCurrent');
          currentTarget = 'target';
        },
        async restoreCurrent() {
          events.push('restoreCurrent');
          currentTarget = 'previous';
        },
      };

      const error = await project.processSupervisor
        .activate(context, input)
        .catch((cause) => cause);
      const failure = activationFailure(error);
      expect(failure.result.servingGeneration).toBe('previous');
      expect(failure.result.observation).toBe('complete');
      expect(failure.result.after.api?.releaseSha).toBe(PREVIOUS_SHA);
      expect(failure.result.after.web?.releaseSha).toBe(PREVIOUS_SHA);
      expect(failure.result.after.worker?.releaseSha).toBe(PREVIOUS_SHA);
      expect(route).toBe('previous');
      expect(currentTarget).toBe('previous');
      expect(standbyAlive).toBe(false);
      expect(routesWhenFinalStopped.length).toBeGreaterThan(0);
      expect(routesWhenFinalStopped.every((entry) => entry === 'candidate')).toBe(true);

      /* Each unit checkpoint must be restored at most once (never double cleanupFinal). */
      expect(
        driver.calls.filter((call) => call === 'restoreUnit:api.service'),
      ).toHaveLength(1);
      expect(
        driver.calls.filter((call) => call === 'restoreUnit:web.service'),
      ).toHaveLength(1);
      if (failMode === 'assertFinalServing') {
        const secondSwitchToCandidate = events.lastIndexOf('switchTrafficToCandidate');
        const firstCleanupStop = events.findIndex((event) =>
          event.startsWith('cleanupStop:'),
        );
        expect(secondSwitchToCandidate).toBeGreaterThan(
          events.indexOf('switchTrafficToFinal'),
        );
        expect(secondSwitchToCandidate).toBeLessThan(firstCleanupStop);
      }
    }
  });
});

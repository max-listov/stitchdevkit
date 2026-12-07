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

describe('systemd zero-downtime target-binding handoff for brand-new units', () => {
  test('adds a brand-new process under zero-downtime handoff without calling stop() on the uninstalled unit', async () => {
    const runtimeRoot = await tempRoot('systemd-zdt-brand-new-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const standbyPorts = { API_PORT: '4904', WEB_PORT: '3904' };
    const driver = new HandoffSystemdDriver();
    let route: SystemdTrafficGeneration = 'previous';

    const handoff = createSystemdTargetBindingHandoff({
      async startCandidate(ctx) {
        seedStandbyUnits({
          driver,
          releaseRoot: ctx.process.releaseRoot,
          stateRoot,
          standbyPorts,
          targets: [
            ['api', 'API_PORT', 8401],
            ['web', 'WEB_PORT', 8402],
          ],
          startedAt: 800_000,
        });
      },
      async inspectCandidate(ctx) {
        return observeSystemdStandbyUnits({
          context: ctx,
          standbyUnits: { api: 'api-standby.service', web: 'web-standby.service' },
          standbyPorts,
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
    /* Remove web.service completely so web is a brand-new, unloaded unit. */
    driver.units.delete('web.service');

    const context: ReleaseProcessContext = {
      project,
      sha: TARGET_SHA,
      releaseRoot: next.releaseRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
      issuedPorts: CANONICAL_PORTS,
    };
    const before = await project.processSupervisor.inspect(context);
    expect(before.web).toBeUndefined();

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
      async switchCurrent() {},
      async restoreCurrent() {},
    });

    expect(result.servingGeneration).toBe('target');
    expect(result.interruptionMs).toBe(0);
    expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(result.after.web?.releaseSha).toBe(TARGET_SHA);
    expect(result.after.worker?.releaseSha).toBe(PREVIOUS_SHA);
    expect(Object.keys(result.timeline?.oldProcessStops ?? {})).toEqual(['api']);
    expect(driver.calls.filter((call) => call.startsWith('stop:'))).toEqual([
      'stop:api.service',
    ]);
  });

  test('rolls back cleanly on partial prepareFinal() failure and on failed startFinal() of a brand-new unit without stopping uninstalled units', async () => {
    const runtimeRoot = await tempRoot('systemd-zdt-brand-new-rollback-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const standbyPorts = { API_PORT: '4905', WEB_PORT: '3905' };

    const modes: ReadonlyArray<'partialPrepareFinal' | 'brandNewStartFinal'> = [
      'partialPrepareFinal',
      'brandNewStartFinal',
    ];
    for (const mode of modes) {
      const driver = new HandoffSystemdDriver();
      let route: SystemdTrafficGeneration = 'previous';
      const handoff = createSystemdTargetBindingHandoff({
        async startCandidate(ctx) {
          seedStandbyUnits({
            driver,
            releaseRoot: ctx.process.releaseRoot,
            stateRoot,
            standbyPorts,
            targets: [
              ['api', 'API_PORT', 8501],
              ['web', 'WEB_PORT', 8502],
            ],
            startedAt: 900_000,
          });
        },
        async inspectCandidate(ctx) {
          return observeSystemdStandbyUnits({
            context: ctx,
            standbyUnits: { api: 'api-standby.service', web: 'web-standby.service' },
            standbyPorts,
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
      /* web.service is brand-new: not installed, not in before. */
      driver.units.delete('web.service');

      const context: ReleaseProcessContext = {
        project,
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        currentLink: path.join(runtimeRoot, 'current'),
        stateRoot,
        issuedPorts: CANONICAL_PORTS,
      };
      const before = await project.processSupervisor.inspect(context);
      expect(before.web).toBeUndefined();

      if (mode === 'partialPrepareFinal') {
        driver.failInstallFor = 'web.service';
      } else {
        driver.failStartFor = 'web.service';
      }

      const error = await project.processSupervisor
        .activate(context, {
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
          async switchCurrent() {},
          async restoreCurrent() {},
        })
        .catch((cause) => cause);

      const failure = activationFailure(error);
      expect(failure.result.servingGeneration).toBe('previous');
      expect(failure.result.observation).toBe('complete');
      expect(failure.result.after.api?.releaseSha).toBe(PREVIOUS_SHA);
      expect(failure.result.after.worker?.releaseSha).toBe(PREVIOUS_SHA);
      expect(failure.result.after.web).toBeUndefined();
      expect(driver.units.has('web.service')).toBe(false);
      expect(route).toBe('previous');

      if (mode === 'partialPrepareFinal') {
        /* prepareFinal failed before startFinal: cleanupFinal must not call stop() on any unit. */
        expect(driver.calls.filter((call) => call.startsWith('stop:'))).toEqual([
          'stop:api.service',
        ]);
        expect(driver.calls).toContain('restoreUnit:api.service');
        expect(driver.calls).not.toContain('restoreUnit:web.service');
        expect(driver.calls).not.toContain('start:web.service');
      } else {
        /* Brand-new web was stopped BEFORE restoreUnit unlinked it, and previous api restarted cleanly. */
        const stopWebIdx = driver.calls.indexOf('stop:web.service');
        const restoreWebIdx = driver.calls.indexOf('restoreUnit:web.service');
        const restoreApiIdx = driver.calls.indexOf('restoreUnit:api.service');
        const finalStartApiIdx = driver.calls.lastIndexOf('start:api.service');
        expect(stopWebIdx).toBeGreaterThan(driver.calls.indexOf('start:web.service'));
        expect(stopWebIdx).toBeLessThan(restoreWebIdx);
        expect(finalStartApiIdx).toBeGreaterThan(restoreApiIdx);
        expect(driver.calls.filter((call) => call === 'stop:web.service')).toHaveLength(
          1,
        );
        expect(driver.calls.filter((call) => call === 'start:web.service')).toHaveLength(
          1,
        );
      }
    }
  });
});

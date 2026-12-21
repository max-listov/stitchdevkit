import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stopProcessGroup } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  buildTrafficSwitch,
  startTrafficSwitch,
} from '../../../../test/fixtures/traffic-switch-binary.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import type { ReleaseProcessAction } from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  TrafficSwitchRefusal,
  trafficSwitchClient,
} from '../src/traffic-switch/client.ts';
import {
  HandoffSystemdDriver,
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  seedStandbyUnits,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';

const roots = temporaryRoots({ lifetime: 'file' });
let builtBinary: Promise<string> | undefined;
const switchBinary = () => {
  builtBinary ??= roots('pause-owner-backfill-bin-').then((root) =>
    buildTrafficSwitch(root),
  );
  return builtBinary;
};

function startHealthBackend(label: string) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      if (new URL(request.url).pathname === '/ready') {
        return new Response(`ok:${label}`, { status: 200 });
      }
      return new Response(label, { status: 200 });
    },
  });
}

class RealPortStandbyDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;
  standbyPorts: Record<'API_PORT' | 'WEB_PORT', string> = {
    API_PORT: '4000',
    WEB_PORT: '3000',
  };

  override async start(unit: string): Promise<void> {
    if (unit === 'web-standby.service' && this.standbyContext) {
      this.calls.push(`start:${unit}`);
      seedStandbyUnits({
        driver: this,
        ...this.standbyContext,
        standbyPorts: this.standbyPorts,
        targets: [['web', 'WEB_PORT', 8802]],
        startedAt: 500_000,
      });
      return;
    }
    return super.start(unit);
  }
}

describe('switch pause handoff backfills missing owner metadata on singleInstance services', () => {
  test('pure pause and mixed overlap+pause releases backfill owner=null on real devkit-switch and enforce 409 owner-conflict', async () => {
    const binary = await switchBinary();
    const root = await roots('pause-owner-backfill-live-');
    const started = await startTrafficSwitch(binary, root);
    const apiBackend = startHealthBackend('api');
    const webCanonicalBackend = startHealthBackend('web-canonical');
    const webStandbyBackend = startHealthBackend('web-standby');
    const foreignBackend = startHealthBackend('foreign');

    try {
      const client = trafficSwitchClient({ socketPath: started.controlSocket });
      const apiServiceName = 'zero-downtime-systemd-primary-production-api';
      const webServiceName = 'zero-downtime-systemd-primary-production-web';
      const canonicalPorts = {
        API_PORT: String(apiBackend.port),
        WEB_PORT: String(webCanonicalBackend.port),
      };
      const standbyPorts = {
        API_PORT: String(apiBackend.port),
        WEB_PORT: String(webStandbyBackend.port),
      };

      // Seed both scoped services WITHOUT owner (simulating pre-owner devkit-switch state).
      await client.deploy(apiServiceName, {
        target: `127.0.0.1:${apiBackend.port}`,
        hosts: ['api.example.invalid'],
        pathPrefix: '/',
        health: { path: '/ready', timeoutMs: 2_000 },
      });
      await client.deploy(webServiceName, {
        target: `127.0.0.1:${webCanonicalBackend.port}`,
        hosts: ['web.example.invalid'],
        pathPrefix: '/',
        health: { path: '/ready', timeoutMs: 2_000 },
      });

      const statusBefore = await client.status();
      expect(statusBefore.services.find((s) => s.name === apiServiceName)?.owner).toBe(
        undefined,
      );

      // 1. Pure singleInstance pause release on api (no overlap roles).
      const runReleaseHandoff = async (mode: 'pause-only' | 'mixed') => {
        const runtimeRoot = await roots(`pause-backfill-${mode}-`);
        const stateRoot = path.join(runtimeRoot, 'state');
        const driver = new RealPortStandbyDriver();
        driver.standbyPorts = standbyPorts;
        const routes: ReadonlyArray<{ id: string; targetId: 'api' | 'web' }> =
          mode === 'pause-only'
            ? [{ id: 'api', targetId: 'api' }]
            : [
                { id: 'api', targetId: 'api' },
                { id: 'web', targetId: 'web' },
              ];
        const through = createSwitchTargetBindingHandoff({
          client,
          installedRoutes: async () => {
            const identity = resolveReleaseObservationIdentity(project);
            if (!identity) throw new Error('missing deployment identity');
            return routes.map((route) => ({
              identity,
              routeId: route.id,
              upstream: `http://${started.address}`,
            }));
          },
        });
        const project = makeHandoffProject(runtimeRoot, driver, through.handoff, {
          probe: {
            kind: 'http',
            url: `http://127.0.0.1:${apiBackend.port}/ready`,
            timeoutMs: 2_000,
          },
          routes,
          singleInstance: { api: { maxPauseMs: 15_000 } },
        });
        const prev = await seedHandoffReleaseTree(
          runtimeRoot,
          PREVIOUS_SHA,
          project,
          canonicalPorts,
        );
        const next = await seedHandoffReleaseTree(
          runtimeRoot,
          TARGET_SHA,
          project,
          canonicalPorts,
        );
        const sites = routes.map((route) => ({
          domain: `${route.id}.example.invalid`,
          environment: 'production',
          target: route.targetId,
          port: route.id === 'api' ? apiBackend.port : webCanonicalBackend.port,
        }));
        const manifest = createProductionRuntimeManifest({
          project,
          repositoryId: 'owner/app',
          placements: placementsFromPassport({ domain: { sites } }, '.passport.json'),
          issuedPorts: canonicalPorts,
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
          ports: canonicalPorts,
          unitShaByProcess: prev.unitShaByProcess,
        });
        if (mode === 'pause-only') driver.units.delete('web.service');
        const context: ReleaseProcessContext = {
          project,
          sha: TARGET_SHA,
          releaseRoot: next.releaseRoot,
          currentLink: path.join(runtimeRoot, 'current'),
          stateRoot,
          issuedPorts: canonicalPorts,
          ...(mode === 'mixed' ? { issuedStandbyPorts: standbyPorts } : {}),
        };
        const before = await project.processSupervisor.inspect(context);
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
        if (mode === 'pause-only') delete bindings.web;
        const actions: Record<string, ReleaseProcessAction> =
          mode === 'pause-only'
            ? { api: 'reconcile', worker: 'skip' }
            : { api: 'reconcile', web: 'reconcile', worker: 'skip' };
        return await project.processSupervisor.activate(context, {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: mode === 'pause-only' ? ['api'] : ['api', 'web'],
          bindings,
          before,
          actions,
          async switchCurrent() {},
          async restoreCurrent() {},
        });
      };

      const pauseResult = await runReleaseHandoff('pause-only');
      expect(pauseResult.servingGeneration).toBe('target');

      const expectedOwner = {
        projectId: 'zero-downtime-systemd',
        deploymentId: 'primary',
        environment: 'production',
      };
      const statusAfterPause = await client.status();
      expect(
        statusAfterPause.services.find((s) => s.name === apiServiceName)?.owner,
      ).toEqual(expectedOwner);

      // Foreign project trying to overwrite apiServiceName now receives 409 owner-conflict.
      const foreignOwner = {
        projectId: 'other-project',
        deploymentId: 'primary',
        environment: 'production',
      };
      let deployConflict: unknown;
      try {
        await client.deploy(apiServiceName, {
          target: `127.0.0.1:${foreignBackend.port}`,
          hosts: ['api.example.invalid'],
          pathPrefix: '/',
          health: { path: '/ready', timeoutMs: 2_000 },
          owner: foreignOwner,
        });
      } catch (error) {
        deployConflict = error;
      }
      expect(deployConflict).toBeInstanceOf(TrafficSwitchRefusal);
      if (deployConflict instanceof TrafficSwitchRefusal) {
        expect(deployConflict.status).toBe(409);
        expect(deployConflict.code).toBe('owner-conflict');
      }

      // 2. Reset api back to unowned (remove + unowned deploy) and test mixed overlap + pause handoff.
      await client.remove(apiServiceName);
      await client.deploy(apiServiceName, {
        target: `127.0.0.1:${apiBackend.port}`,
        hosts: ['api.example.invalid'],
        pathPrefix: '/',
        health: { path: '/ready', timeoutMs: 2_000 },
      });
      await client.remove(webServiceName);
      await client.deploy(webServiceName, {
        target: `127.0.0.1:${webCanonicalBackend.port}`,
        hosts: ['web.example.invalid'],
        pathPrefix: '/',
        health: { path: '/ready', timeoutMs: 2_000 },
      });
      expect(
        (await client.status()).services.find((s) => s.name === apiServiceName)?.owner,
      ).toBe(undefined);

      const mixedResult = await runReleaseHandoff('mixed');
      expect(mixedResult.servingGeneration).toBe('target');
      const statusAfterMixed = await client.status();
      expect(
        statusAfterMixed.services.find((s) => s.name === apiServiceName)?.owner,
      ).toEqual(expectedOwner);
      expect(
        statusAfterMixed.services.find((s) => s.name === webServiceName)?.owner,
      ).toEqual(expectedOwner);

      // 3. Negative control: when apiServiceName is owned by another project, pause release refuses before stopping units.
      await client.replaceState({
        services: [
          {
            name: apiServiceName,
            target: `127.0.0.1:${apiBackend.port}`,
            hosts: ['api.example.invalid'],
            pathPrefix: '/',
            owner: foreignOwner,
          },
        ],
      });
      await expect(runReleaseHandoff('pause-only')).rejects.toThrow(
        'traffic-switch-service-collision',
      );
      expect(
        (await client.status()).services.find((s) => s.name === apiServiceName)?.owner,
      ).toEqual(foreignOwner);
    } finally {
      apiBackend.stop(true);
      webCanonicalBackend.stop(true);
      webStandbyBackend.stop(true);
      foreignBackend.stop(true);
      await stopProcessGroup(started.process);
    }
  });
});

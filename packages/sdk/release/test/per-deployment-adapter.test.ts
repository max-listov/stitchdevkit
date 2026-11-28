import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsRestartResultSchema } from '../src/host-apps/contract-events.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { createBoundedPm2Observer } from '../src/host-apps/pm2/observer.ts';
import { HostAppsProfileSchema, hostAppsAdapters } from '../src/host-apps/profile.ts';
import { fixturePm2Scope } from './fixtures/pm2-scoped-capture.ts';

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'legacy-shop',
  deploymentId: 'primary',
  environment: 'production',
};

function manifest() {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity,
    releaseSha: 'a'.repeat(40),
    rollbackIdentity: null,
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
        id: 'api',
        kind: 'pm2',
        processName: 'legacy-shop-api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      },
    ],
    routes: [],
  });
}

const idleDriver: HostAppsDriver = {
  async observe(unit) {
    throw new Error(`a PM2 deployment must never be asked of systemd: ${unit}`);
  },
  async restart() {},
  async journal() {
    return { status: 'ok', lines: [], cursor: 'cursor' };
  },
  async proveBoot() {
    return true;
  },
  async start() {},
  async probe() {
    return true;
  },
};

async function host(): Promise<{ catalogFile: string; runtimeRoot: string }> {
  const root = await tempRoot('devkit-per-deployment-');
  const runtimeRoot = path.join(root, 'srv/legacy-shop');
  const catalogFile = path.join(root, 'apps/catalog.json');
  const sealed = manifest();
  const artifact = path.join(
    runtimeRoot,
    'releases',
    sealed.releaseSha,
    '.release/runtime-manifest.json',
  );
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify(sealed));
  await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: sealed.identity,
          releaseSha: sealed.releaseSha,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(sealed))
            .digest('hex'),
          activatedAt: '2026-08-24T05:00:00.000Z',
        },
      ],
      transitions: [],
    }),
  );
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot,
    manifest: sealed,
    registeredAt: '2026-08-24T05:00:00.000Z',
  });
  return { catalogFile, runtimeRoot };
}

describe('host profile adapters', () => {
  test('a historical profile reads as exactly the adapter it supervises with', () => {
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-gamma',
      environment: 'production',
      stateRoot: '/var/lib/stitchdevkit/apps',
    });

    expect(hostAppsAdapters(profile)).toEqual(['systemd']);
  });

  /*
   * The consequence nobody had written down: with the adapter a property of the
   * whole host, "we do not touch what already runs under PM2" meant "this
   * program does not work on that machine".
   */
  test('a node can declare that it also hosts deployments under PM2', () => {
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      adapters: ['systemd', 'pm2'],
      nodeId: 'node-gamma',
      environment: 'production',
      stateRoot: '/var/lib/stitchdevkit/apps',
    });

    expect(hostAppsAdapters(profile)).toEqual(['systemd', 'pm2']);
  });
});

describe('bounded PM2 observation', () => {
  const jlist = (processes: unknown[]) => async () => ({
    exitCode: 0,
    stdout: JSON.stringify(processes),
    stderr: '',
  });
  const online = (name: string) => ({
    name,
    pid: 4242,
    pm_id: 0,
    monit: {},
    pm2_env: { status: 'online', restart_time: 3, pm_uptime: 1 },
  });

  test('answers about one declared name', async () => {
    const observer = createBoundedPm2Observer({
      capture: jlist([online('legacy-shop-api'), online('someone-else')]),
    });

    /*
     * The age comes from the same jlist as the rest, and `restarts` alone
     * cannot stand in for it: the counter resets on delete-and-start, so a
     * process failing every twenty seconds since it was recreated reports
     * zero restarts and gives itself away only by how long it has been alive.
     */
    expect(await observer.observe('legacy-shop-api')).toEqual({
      status: 'running',
      pid: 4242,
      restarts: 3,
      uptimeMs: expect.any(Number),
      cpuPercent: null,
      memoryCurrentBytes: null,
      releaseSha: null,
      releaseRoot: null,
      failure: {
        reason: 'metadata-missing',
        missingMetadata: ['releaseSha', 'releaseRoot'],
      },
      instance: { kind: 'pm2', managerId: 0, pid: 4242, startedAt: 1, restarts: 3 },
    });
  });

  test('reports a name PM2 does not run as missing', async () => {
    const observer = createBoundedPm2Observer({ capture: jlist([online('other')]) });

    expect(await observer.observe('legacy-shop-api')).toMatchObject({
      status: 'missing',
    });
  });

  /* Two processes under one declared name is not an observation. */
  test('refuses an ambiguous name rather than picking one', async () => {
    const observer = createBoundedPm2Observer({
      capture: jlist([online('legacy-shop-api'), online('legacy-shop-api')]),
    });

    expect(await observer.observe('legacy-shop-api')).toMatchObject({
      status: 'unavailable',
    });
  });

  test('reports an unreachable PM2 as unavailable, never as missing', async () => {
    const observer = createBoundedPm2Observer({
      capture: async () => {
        throw new Error('pm2: command not found');
      },
    });

    expect(await observer.observe('legacy-shop-api')).toMatchObject({
      status: 'unavailable',
    });
  });
});

describe('a PM2 deployment on a systemd node', () => {
  for (const mode of ['failed', 'thrown', 'refused']) {
    test(`canonical PM2 ${mode} closes its intent with a valid typed result`, async () => {
      const { catalogFile, runtimeRoot } = await host();
      const activeSha = 'a'.repeat(40);
      const releaseRoot = path.join(runtimeRoot, 'releases', activeSha);
      await writeFile(
        path.join(releaseRoot, '.release.json'),
        JSON.stringify({
          processActivation: {
            bindings: {
              'legacy-shop-api': {
                sha: activeSha,
                releaseRoot,
                outputs: { 'dist/server.js': 'c'.repeat(64) },
              },
            },
          },
        }),
      );
      let calls = 0;
      const operator = createHostAppsOperator({
        catalogFile,
        driver: idleDriver,
        readUptimeSeconds: async () => 1,
        pm2Observer: {
          async observe() {
            return {
              status: 'running',
              pid: 4242,
              instance: {
                kind: 'pm2',
                managerId: 0,
                pid: 4242,
                startedAt: 1,
                restarts: 3,
                scope: fixturePm2Scope(),
              },
              restarts: 3,
              releaseSha: activeSha,
              releaseRoot,
            };
          },
        },
        pm2Controller: {
          async restart() {
            calls++;
            if (mode === 'thrown') throw new Error('Owned manager fixture failure');
            return mode === 'refused'
              ? { status: 'stale-revision' }
              : { status: 'failed' };
          },
        },
      });
      const result = await operator.restart('legacy-shop/primary/production/api');
      expect(HostAppsRestartResultSchema.safeParse(result).success).toBe(true);
      expect(result.status).toBe(mode === 'refused' ? 'stale-revision' : 'failed');
      expect(calls).toBe(1);
      const events = await operator.events();
      expect(
        events.map((event) => ({ phase: event.phase, outcome: event.outcome })),
      ).toEqual([
        { phase: 'intent', outcome: 'authorized' },
        {
          phase: mode === 'refused' ? 'refused' : 'failed',
          outcome: mode === 'refused' ? 'stale-revision' : 'pm2-restart-failed',
        },
      ]);
      expect(events[0]?.invocationId).toBe(events[1]?.invocationId);
      if (result.status === 'failed') {
        const invocationId = events[1]?.invocationId;
        if (!invocationId)
          throw new Error('Failed restart terminal omitted invocation identity');
        expect(result.invocationId).toBe(invocationId);
      }
      expect(await operator.pendingRestartIntents()).toEqual([]);
    });
  }
  test('a PM2 restart the controller reports cancelled leaves its intent pending and records the unknown effect', async () => {
    const { catalogFile, runtimeRoot } = await host();
    const activeSha = 'a'.repeat(40);
    const releaseRoot = path.join(runtimeRoot, 'releases', activeSha);
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({
        processActivation: {
          bindings: {
            'legacy-shop-api': {
              sha: activeSha,
              releaseRoot,
              outputs: { 'dist/server.js': 'c'.repeat(64) },
            },
          },
        },
      }),
    );
    const operator = createHostAppsOperator({
      catalogFile,
      driver: idleDriver,
      readUptimeSeconds: async () => 1,
      pm2Observer: {
        async observe() {
          return {
            status: 'running',
            pid: 4242,
            instance: {
              kind: 'pm2',
              managerId: 0,
              pid: 4242,
              startedAt: 1,
              restarts: 3,
              scope: fixturePm2Scope(),
            },
            restarts: 3,
            releaseSha: activeSha,
            releaseRoot,
          };
        },
      },
      pm2Controller: {
        async restart() {
          return { status: 'cancelled', effect: 'unknown' };
        },
      },
    });
    const result = await operator.restart('legacy-shop/primary/production/api');
    expect(result).toMatchObject({ status: 'cancelled', effect: 'unknown' });
    const events = await operator.events();
    expect(
      events.map((event) => ({ phase: event.phase, outcome: event.outcome })),
    ).toEqual([
      { phase: 'intent', outcome: 'authorized' },
      { phase: 'cancelled', outcome: 'operation-cancelled-effect-unknown' },
    ]);
    const invocationId = events[0]?.invocationId;
    if (!invocationId) throw new Error('Restart intent omitted invocation identity');
    expect(await operator.pendingRestartIntents()).toEqual([invocationId]);
  });
  test('delegates canonical restart only to the declared bounded PM2 controller', async () => {
    const { catalogFile, runtimeRoot } = await host();
    const activeSha = 'a'.repeat(40);
    const releaseRoot = path.join(runtimeRoot, 'releases', activeSha);
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({
        processActivation: {
          bindings: {
            'legacy-shop-api': {
              sha: activeSha,
              releaseRoot,
              outputs: { 'dist/server.js': 'c'.repeat(64) },
            },
          },
        },
      }),
    );
    const controlled: unknown[] = [];
    const operator = createHostAppsOperator({
      catalogFile,
      driver: idleDriver,
      readUptimeSeconds: async () => 1,
      pm2Observer: {
        async observe() {
          return {
            status: 'running',
            pid: 4242,
            instance: {
              kind: 'pm2',
              managerId: 0,
              pid: 4242,
              startedAt: 1,
              restarts: 3,
              scope: fixturePm2Scope(),
            },
            restarts: 3,
            releaseSha: activeSha,
            releaseRoot,
          };
        },
      },
      pm2Controller: {
        async restart(input) {
          controlled.push(input);
          return { status: 'restarted' };
        },
      },
    });

    expect(await operator.restart('legacy-shop/primary/production/api')).toMatchObject({
      status: 'restarted',
    });
    expect(controlled).toEqual([
      {
        processName: 'legacy-shop-api',
        expectedReleaseSha: activeSha,
        expectedReleaseRoot: releaseRoot,
        expectedInstance: {
          kind: 'pm2',
          managerId: 0,
          pid: 4242,
          startedAt: 1,
          restarts: 3,
          scope: fixturePm2Scope(),
        },
      },
    ]);
    expect(await operator.pendingRestartIntents()).toEqual([]);

    const withoutController = createHostAppsOperator({
      catalogFile,
      driver: idleDriver,
      readUptimeSeconds: async () => 1,
      pm2Observer: {
        async observe() {
          return {
            status: 'running',
            pid: 4242,
            instance: {
              kind: 'pm2',
              managerId: 0,
              pid: 4242,
              startedAt: 1,
              restarts: 3,
              scope: fixturePm2Scope(),
            },
            restarts: 3,
            releaseSha: activeSha,
            releaseRoot,
          };
        },
      },
    });
    expect(await withoutController.restart('legacy-shop/primary/production/api')).toEqual(
      { status: 'unsupported-contract' },
    );
  });

  test('keeps logical active release separate from a selectively retained process binding', async () => {
    const { catalogFile, runtimeRoot } = await host();
    const activeSha = 'a'.repeat(40);
    const retainedSha = 'b'.repeat(40);
    const retainedRoot = path.join(runtimeRoot, 'releases', retainedSha);
    await writeFile(
      path.join(runtimeRoot, 'releases', activeSha, '.release.json'),
      JSON.stringify({
        processActivation: {
          bindings: {
            'legacy-shop-api': {
              sha: retainedSha,
              releaseRoot: retainedRoot,
              outputs: { 'dist/server.js': 'c'.repeat(64) },
            },
          },
        },
      }),
    );
    const operator = createHostAppsOperator({
      catalogFile,
      driver: idleDriver,
      readUptimeSeconds: async () => 1,
      pm2Observer: {
        async observe() {
          return {
            status: 'running',
            pid: 4242,
            instance: {
              kind: 'pm2',
              managerId: 0,
              pid: 4242,
              startedAt: 1,
              restarts: 3,
              scope: fixturePm2Scope(),
            },
            restarts: 3,
            releaseSha: retainedSha,
            releaseRoot: retainedRoot,
          };
        },
      },
    });
    expect((await operator.snapshot()).rows[0]).toMatchObject({
      releaseSha: activeSha,
      activeReleaseSha: activeSha,
      binding: {
        status: 'verified',
        releaseSha: retainedSha,
        releaseRoot: retainedRoot,
        outputs: { 'dist/server.js': 'c'.repeat(64) },
      },
    });
  });

  test('answers beside the systemd deployments with its own contract', async () => {
    const { catalogFile } = await host();
    const operator = createHostAppsOperator({
      catalogFile,
      driver: idleDriver,
      readUptimeSeconds: async () => 1,
      pm2Observer: {
        async observe() {
          return { status: 'running', pid: 4242, restarts: 3 };
        },
      },
    });

    const snapshot = await operator.snapshot();

    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]).toMatchObject({
      contract: 'pm2',
      state: 'running',
      pid: 4242,
      restarts: 3,
      unit: null,
    });
    /* PM2 gave no figures here, so they are unavailable; what only a cgroup proves stays unsupported. */
    expect(snapshot.rows[0]?.metricEvidence.cpuPercent).toMatchObject({
      status: 'unavailable',
      source: 'pm2-process',
    });
    expect(snapshot.rows[0]?.metricEvidence.cpuUsageNSec).toMatchObject({
      status: 'unsupported',
      source: 'pm2-process',
    });
  });

  test('is observer-unknown, not invented, when PM2 cannot be reached', async () => {
    const { catalogFile } = await host();
    const operator = createHostAppsOperator({
      catalogFile,
      driver: idleDriver,
      readUptimeSeconds: async () => 1,
      pm2Observer: {
        async observe() {
          return { status: 'unavailable', pid: null, restarts: null };
        },
      },
    });

    expect((await operator.snapshot()).rows[0]).toMatchObject({
      contract: 'pm2',
      state: 'observer-unknown',
      incident: 'adapter-unavailable',
      pid: null,
    });
  });

  test('stays an unsupported row on a node that does not host PM2 deployments', async () => {
    const { catalogFile } = await host();
    const operator = createHostAppsOperator({
      catalogFile,
      driver: idleDriver,
      readUptimeSeconds: async () => 1,
    });

    expect((await operator.snapshot()).rows[0]).toMatchObject({
      contract: 'unsupported',
      incident: 'unsupported-contract',
    });
  });
});

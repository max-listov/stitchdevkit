import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import type { HostAppsSnapshot } from '../src/host-apps/contract.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import type { HostAppsSystemdObservation } from '../src/host-apps/driver-contract.ts';
import type { HostAppsPresentations } from '../src/host-apps/presentation.ts';
import { createInstalledHostAppsOperator } from '../src/host-apps/runtime.ts';
import { emptyNodeRuntimes } from './fixtures/empty-node-runtimes.ts';
import {
  createProjectWithPassport,
  makeBaseSnapshot,
  makeFakeDriver,
  makeObservation,
  renderOwnedUnit,
} from './fixtures/host-apps-dev-stands-world.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';

const tempRoot = temporaryRoots();

describe('managed systemd DEV-stand states, scoping and doctor contracts', () => {
  test('maps stopped, missing, masked, failed, starting, degraded, and per-unit fallback observer-unknown states honestly', async () => {
    const root = await tempRoot('host-apps-dev-states-');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    await mkdir(etcDir, { recursive: true });
    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false },
        stands: [
          {
            id: 'states-dev',
            projectId: 'states-app',
            projectRoot: root,
            roles: [
              { id: 'stopped-role', kind: 'systemd', unit: 'st-stopped.service' },
              { id: 'missing-role', kind: 'systemd', unit: 'st-missing.service' },
              { id: 'masked-role', kind: 'systemd', unit: 'st-masked.service' },
              { id: 'failed-role', kind: 'systemd', unit: 'st-failed.service' },
              { id: 'starting-role', kind: 'systemd', unit: 'st-starting.service' },
              { id: 'degraded-role', kind: 'systemd', unit: 'st-degraded.service' },
              { id: 'broken-role', kind: 'systemd', unit: 'st-broken.service' },
            ],
          },
        ],
      }),
    );

    const records = new Map<string, HostAppsSystemdObservation | Error>([
      [
        'st-stopped.service',
        makeObservation('st-stopped.service', {
          loadState: 'loaded',
          activeState: 'inactive',
          subState: 'dead',
          pid: 0,
        }),
      ],
      [
        'st-missing.service',
        makeObservation('st-missing.service', {
          loadState: 'not-found',
          activeState: 'inactive',
          subState: 'dead',
          pid: 0,
          restarts: 0,
        }),
      ],
      [
        'st-masked.service',
        makeObservation('st-masked.service', {
          loadState: 'masked',
          activeState: 'inactive',
          subState: 'dead',
          pid: 0,
        }),
      ],
      [
        'st-failed.service',
        makeObservation('st-failed.service', {
          loadState: 'loaded',
          activeState: 'failed',
          subState: 'failed',
          result: 'exit-code',
          pid: 0,
        }),
      ],
      [
        'st-starting.service',
        makeObservation('st-starting.service', {
          loadState: 'loaded',
          activeState: 'activating',
          subState: 'auto-restart',
          result: 'exit-code',
          pid: 0,
        }),
      ],
      [
        'st-degraded.service',
        makeObservation('st-degraded.service', {
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          result: 'timeout',
          pid: 777,
        }),
      ],
      ['st-broken.service', new Error('systemctl-show-failed')],
    ]);

    const decorated = withSystemdDevStandsObservation(
      {
        async snapshot() {
          return makeBaseSnapshot();
        },
      },
      {
        profileFile,
        systemdUnitDir: null,
        // Force observeMany to throw so per-unit fallback isolates st-broken without losing the other 6 units
        driver: makeFakeDriver(records, { failBatch: true }),
        readUptimeSeconds: async () => 500,
      },
    );

    const snap = await decorated.snapshot();
    expect(snap.outcome).toBe('degraded');
    expect(snap.errors).toEqual([
      { deployment: 'states-app/states-dev/development', outcome: 'observation-failed' },
    ]);

    const byUnit = new Map(snap.rows.map((row) => [row.unit, row]));
    expect(byUnit.get('st-stopped.service')?.state).toBe('stopped');
    expect(byUnit.get('st-stopped.service')?.uptimeMs).toBeNull();
    expect(byUnit.get('st-missing.service')?.state).toBe('missing');
    expect(byUnit.get('st-missing.service')?.incident).toBe('unit-not-found');
    expect(byUnit.get('st-missing.service')?.restarts).toBeNull();
    expect(byUnit.get('st-masked.service')?.state).toBe('missing');
    expect(byUnit.get('st-masked.service')?.incident).toBe('unit-masked');
    expect(byUnit.get('st-failed.service')?.state).toBe('failed');
    expect(byUnit.get('st-failed.service')?.incident).toBe('exit-code');
    /* Between restarts of a crash loop is not a start: it is a failure systemd is retrying. */
    expect(byUnit.get('st-starting.service')?.state).toBe('failed');
    expect(byUnit.get('st-starting.service')?.incident).toBe('exit-code/restarting');
    expect(byUnit.get('st-starting.service')?.uptimeMs).toBeNull();
    expect(byUnit.get('st-degraded.service')?.state).toBe('degraded');
    expect(byUnit.get('st-degraded.service')?.incident).toBe('timeout');
    expect(byUnit.get('st-broken.service')?.state).toBe('observer-unknown');
    expect(byUnit.get('st-broken.service')?.incident).toBe('observation-failed');
  });

  test('malformed dev-stands.json degrades snapshot without breaking catalog presentations, and 0 stands makes 0 driver calls', async () => {
    const root = await tempRoot('host-apps-dev-malformed-');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    await mkdir(etcDir, { recursive: true });
    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(path.join(etcDir, 'dev-stands.json'), '{not-valid-json');

    const calls: string[][] = [];
    const catalogPresentation: HostAppsPresentations = new Map([
      [
        'catalog-app/primary/production',
        {
          releaseSha: 'c'.repeat(40),
          releaseRoot: root,
          assetPath: null,
          presentation: { icon: 'box', asset: null },
        },
      ],
    ]);
    const decorated = withSystemdDevStandsObservation(
      {
        async snapshot() {
          return makeBaseSnapshot();
        },
        async presentations() {
          return catalogPresentation;
        },
      },
      {
        profileFile,
        systemdUnitDir: null,
        driver: makeFakeDriver(new Map(), { observedCalls: calls }),
      },
    );

    const snap = await decorated.snapshot();
    expect(snap.outcome).toBe('degraded');
    expect(snap.errors).toEqual([
      { deployment: 'dev-stands-policy', outcome: 'observation-failed' },
    ]);
    expect(calls).toEqual([]);

    const presentations = await decorated.presentations();
    expect(presentations.has('catalog-app/primary/production')).toBe(true);
  });

  test('createInstalledHostAppsOperator scopes systemdUnitDir safely and isolates ad-hoc profile files', async () => {
    const root = await tempRoot('host-apps-runtime-dev-');
    const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    const unitDir = path.join(root, 'etc/systemd/system');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(etcDir, { recursive: true });
    await mkdir(unitDir, { recursive: true });

    const projectRoot = await createProjectWithPassport(root, 'dev-app');
    await writeFile(
      path.join(unitDir, 'dev-app-api-dev.service'),
      renderOwnedUnit('dev-app-dev', 'api', projectRoot),
    );

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'dev-node',
        environment: 'development',
        stateRoot,
      }),
    );

    const observedCalls: string[][] = [];
    const op = await createInstalledHostAppsOperator({
      profileFile,
      targetRoot: root,
      platform: 'linux',
      systemdDriver: makeFakeDriver(
        new Map([
          [
            'dev-app-api-dev.service',
            makeObservation('dev-app-api-dev.service', { pid: 5555 }),
          ],
        ]),
        { observedCalls },
      ),
    });
    const snap = await op.snapshot();
    expect(snap.rows.map((row) => row.unit)).toEqual(['dev-app-api-dev.service']);
    expect(observedCalls.length).toBeGreaterThanOrEqual(1);

    // Ad-hoc profileFile (not ending in /etc/stitchdevkit/apps-profile.json, no targetRoot) MUST NOT scan host /etc/systemd/system
    const adHocProfileFile = path.join(root, 'adhoc-profile.json');
    await writeFile(
      adHocProfileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'isolated-node',
        environment: 'development',
        stateRoot,
      }),
    );
    const adHocCalls: string[][] = [];
    const adHocOp = await createInstalledHostAppsOperator({
      profileFile: adHocProfileFile,
      platform: 'linux',
      systemdDriver: makeFakeDriver(new Map(), { observedCalls: adHocCalls }),
    });
    const adHocSnap = await adHocOp.snapshot();
    expect(adHocSnap.rows).toEqual([]);
    expect(adHocCalls.flat()).toEqual([]);
  });

  test('hostAppsDoctor accepts stopped development rows while failing closed on failed/missing dev or stopped production rows', async () => {
    const makeDoctorOp = (
      state: HostAppsSnapshot['rows'][number]['state'],
      environment: 'development' | 'production',
    ): Parameters<typeof hostAppsDoctor>[0] => ({
      async snapshot() {
        return makeBaseSnapshot({
          rows: [
            {
              identity: {
                schemaVersion: 1,
                projectId: 'sample',
                deploymentId: 'sample-stand',
                environment,
                targetId: 'api',
              },
              selector: `sample/sample-stand/${environment}/api`,
              alias: 'sample-stand',
              process: 'api',
              state,
              incident: state === 'failed' ? 'exit-code' : null,
              releaseSha: '0'.repeat(40),
              unit: 'sample-api.service',
              pid: null,
              uptimeMs: null,
              restarts: 0,
              cpuUsageNSec: null,
              cpuUsageNSecExact: null,
              cpuPercent: null,
              memoryCurrentBytes: null,
              memoryPeakBytes: null,
              memoryHighBytes: null,
              memoryLimitBytes: null,
              tasksCurrent: null,
              metricEvidence: {
                cpuUsageNSec: {
                  status: 'unavailable',
                  source: 'systemd-cgroup',
                  capturedAt: '2026-12-07T18:00:00.000Z',
                  sampleWindowMs: null,
                },
                cpuPercent: {
                  status: 'unavailable',
                  source: 'systemd-cgroup',
                  capturedAt: '2026-12-07T18:00:00.000Z',
                  sampleWindowMs: null,
                },
                memoryCurrentBytes: {
                  status: 'unavailable',
                  source: 'systemd-cgroup',
                  capturedAt: '2026-12-07T18:00:00.000Z',
                  sampleWindowMs: null,
                },
                memoryPeakBytes: {
                  status: 'unavailable',
                  source: 'systemd-cgroup',
                  capturedAt: '2026-12-07T18:00:00.000Z',
                  sampleWindowMs: null,
                },
                memoryHighBytes: {
                  status: 'unavailable',
                  source: 'systemd-cgroup',
                  capturedAt: '2026-12-07T18:00:00.000Z',
                  sampleWindowMs: null,
                },
                memoryLimitBytes: {
                  status: 'unavailable',
                  source: 'systemd-cgroup',
                  capturedAt: '2026-12-07T18:00:00.000Z',
                  sampleWindowMs: null,
                },
                tasksCurrent: {
                  status: 'unavailable',
                  source: 'systemd-cgroup',
                  capturedAt: '2026-12-07T18:00:00.000Z',
                  sampleWindowMs: null,
                },
              },
              contract: 'operator-v1',
            },
          ],
        });
      },
      async eventEvidence() {
        const okStatus = 'ok';
        return {
          status: okStatus,
          events: [],
        };
      },
      async pendingRestartIntents() {
        return [];
      },
      async releasesOfAnotherIdentity() {
        return [];
      },
    });

    const doctorOpts: NonNullable<Parameters<typeof hostAppsDoctor>[1]> = {
      gitVersion: async () => 'git version 2.47.0',
      measureOutsideQueue: async () => [],
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      inspectNodeRuntimes: emptyNodeRuntimes,
      readMemoryPauses: async () => ({
        status: 'unmanaged',
        observedAt: '2026-12-07T18:00:00.000Z',
      }),
    };

    const stoppedDev = await hostAppsDoctor(
      makeDoctorOp('stopped', 'development'),
      doctorOpts,
    );
    expect(stoppedDev.status).toBe('ok');

    const failedDev = await hostAppsDoctor(
      makeDoctorOp('failed', 'development'),
      doctorOpts,
    );
    expect(failedDev.status).toBe('degraded');

    const missingDev = await hostAppsDoctor(
      makeDoctorOp('missing', 'development'),
      doctorOpts,
    );
    expect(missingDev.status).toBe('degraded');

    const stoppedProd = await hostAppsDoctor(
      makeDoctorOp('stopped', 'production'),
      doctorOpts,
    );
    expect(stoppedProd.status).toBe('degraded');
  });
});

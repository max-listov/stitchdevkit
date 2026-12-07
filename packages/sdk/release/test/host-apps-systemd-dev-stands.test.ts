import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { hostAppsStateRevision } from '../src/host-apps/conditional-read.ts';
import {
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../src/host-apps/driver-contract.ts';
import {
  type HostAppsPresentations,
  readHostAppsPresentationAsset,
} from '../src/host-apps/presentation.ts';
import type { HostAppsReadOptions } from '../src/host-apps/read-options.ts';
import {
  createInstalledHostAppsOperator,
  withHostAppsCpuWarmup,
} from '../src/host-apps/runtime.ts';

const tempRoot = temporaryRoots();
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeObservation(
  unit: string,
  overrides: Partial<HostAppsSystemdObservation> = {},
): HostAppsSystemdObservation {
  return {
    unit,
    loadState: 'loaded',
    activeState: 'active',
    subState: 'running',
    result: 'success',
    pid: 4242,
    invocationId: '0123456789abcdef0123456789abcdef',
    restarts: 1,
    activeEnterTimestampMonotonic: 100_000_000,
    cpuUsageNSec: 500_000_000n,
    memoryCurrentBytes: 64 * 1024 * 1024,
    memoryPeakBytes: 96 * 1024 * 1024,
    memoryHighBytes: null,
    memoryLimitBytes: 512 * 1024 * 1024,
    memorySwapLimitBytes: 0,
    cpuQuotaPercent: 100,
    tasksCurrent: 8,
    tasksMax: 128,
    oomPolicy: 'stop',
    killMode: 'control-group',
    restart: 'on-failure',
    workingDirectory: '/srv/example',
    restartDelayMs: 2_000,
    startLimitIntervalMs: 10_000,
    startLimitBurst: 5,
    ...overrides,
  };
}

function makeFakeDriver(
  records: ReadonlyMap<string, HostAppsSystemdObservation | Error>,
  options: { failBatch?: boolean; observedCalls?: string[][] } = {},
): HostAppsDriver {
  return {
    async observe(unit) {
      options.observedCalls?.push([unit]);
      const entry = records.get(unit);
      if (entry instanceof Error) throw entry;
      if (!entry) {
        return makeObservation(unit, {
          loadState: 'not-found',
          activeState: 'inactive',
          subState: 'dead',
          result: '',
          pid: 0,
          restarts: 0,
          activeEnterTimestampMonotonic: 0,
          cpuUsageNSec: null,
          memoryCurrentBytes: null,
        });
      }
      return entry;
    },
    async observeMany(units) {
      options.observedCalls?.push([...units]);
      if (options.failBatch) throw new Error('batch-show-failed');
      const result = new Map<string, HostAppsSystemdObservation>();
      for (const unit of units) {
        const entry = records.get(unit);
        if (entry instanceof Error) throw entry;
        if (entry) result.set(unit, entry);
      }
      return result;
    },
    async restart() {},
    async journal() {
      return { status: 'ok', lines: [], cursor: '' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return true;
    },
  };
}

function makeBaseSnapshot(overrides: Partial<HostAppsSnapshot> = {}): HostAppsSnapshot {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v2',
    node: null,
    catalogRevision: 3,
    revisionSha256: 'a'.repeat(64),
    capturedAt: '2026-12-07T18:00:00.000Z',
    outcome: 'ok',
    rows: [],
    errors: [],
    ...overrides,
  });
}

async function createProjectWithPassport(root: string, name: string): Promise<string> {
  const projectRoot = path.join(root, name);
  await mkdir(path.join(projectRoot, 'assets'), { recursive: true });
  await writeFile(path.join(projectRoot, 'assets/icon.png'), TINY_PNG);
  await writeFile(
    path.join(projectRoot, '.passport.json'),
    JSON.stringify({
      identity: {
        project: name,
        repositoryId: `example/${name}`,
      },
      presentation: {
        version: 1,
        icon: 'lucide:sparkles',
        asset: 'assets/icon.png',
      },
    }),
  );
  return projectRoot;
}

function renderOwnedUnit(standId: string, roleId: string, projectRoot: string): string {
  return [
    '[Unit]',
    `Description="DEV stand ${standId} (${roleId})"`,
    '[Service]',
    'ExecStart=/usr/local/bin/bun run dev',
    '[X-StitchDevKit-DevStand]',
    `Id="${standId}"`,
    `Role="${roleId}"`,
    `Root="${projectRoot}"`,
    `Digest=${'b'.repeat(64)}`,
    '',
  ].join('\n');
}

describe('managed systemd DEV-stand observation in host-apps-snapshot/v2', () => {
  test('merges dev-stands.json + [X-StitchDevKit-DevStand] units with passport identity, presentation assets, CPU warmup, and unchanged revisionSha256', async () => {
    const root = await tempRoot('host-apps-dev-stands-');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    const unitDir = path.join(root, 'etc/systemd/system');
    await mkdir(etcDir, { recursive: true });
    await mkdir(unitDir, { recursive: true });

    const profileFile = path.join(etcDir, 'apps-profile.json');
    const projectRoot = await createProjectWithPassport(root, 'demo-shop');

    // dev-stands.json declares api & web (plus a permanentServices.units entry that must NEVER appear!)
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false },
        permanentServices: {
          units: ['nginx.service', 'postgresql.service'],
        },
        stands: [
          {
            id: 'demo-shop-dev',
            projectId: 'demo-shop',
            projectRoot,
            permanent: true,
            roles: [
              { id: 'api', kind: 'systemd', unit: 'demo-shop-api-dev' },
              { id: 'web', kind: 'systemd', unit: 'demo-shop-web-dev.service' },
            ],
          },
        ],
      }),
    );

    // systemdUnitDir holds api (deduplicated), worker (only in systemdUnitDir), plus foreign & reserved units to ignore
    await writeFile(
      path.join(unitDir, 'demo-shop-api-dev.service'),
      renderOwnedUnit('demo-shop-dev', 'api', projectRoot),
    );
    await writeFile(
      path.join(unitDir, 'demo-shop-worker-dev.service'),
      renderOwnedUnit('demo-shop-dev', 'worker', projectRoot),
    );
    await writeFile(
      path.join(unitDir, 'foreign-daemon.service'),
      '[Unit]\nDescription=Foreign\n[Service]\nExecStart=/usr/bin/true\n',
    );
    await writeFile(
      path.join(unitDir, 'stitchdevkit-internal.service'),
      renderOwnedUnit('stitchdevkit', 'internal', projectRoot),
    );
    await symlink(
      path.join(unitDir, 'demo-shop-worker-dev.service'),
      path.join(unitDir, 'symlinked-dev.service'),
    );

    let cpuTicks = 0;
    const records = new Map<string, HostAppsSystemdObservation>([
      [
        'demo-shop-api-dev.service',
        makeObservation('demo-shop-api-dev.service', {
          pid: 1001,
          cpuUsageNSec: 1_000_000_000n,
          memoryCurrentBytes: 120 * 1024 * 1024,
        }),
      ],
      [
        'demo-shop-web-dev.service',
        makeObservation('demo-shop-web-dev.service', {
          pid: 1002,
          cpuUsageNSec: 2_000_000_000n,
          memoryCurrentBytes: 240 * 1024 * 1024,
        }),
      ],
      [
        'demo-shop-worker-dev.service',
        makeObservation('demo-shop-worker-dev.service', {
          pid: 1003,
          cpuUsageNSec: 500_000_000n,
          memoryCurrentBytes: 80 * 1024 * 1024,
        }),
      ],
    ]);

    let clockMs = 1_000_000;
    const baseSnapshot = makeBaseSnapshot({
      rows: [
        {
          identity: {
            schemaVersion: 1,
            projectId: 'legacy-pm2',
            deploymentId: 'legacy-pm2-dev',
            environment: 'development',
            targetId: 'main',
          },
          selector: 'legacy-pm2/legacy-pm2-dev/development/main',
          alias: 'legacy-pm2-dev',
          process: 'main',
          state: 'running',
          incident: null,
          releaseSha: '0'.repeat(40),
          unit: null,
          pid: 9001,
          uptimeMs: 60_000,
          restarts: 0,
          cpuUsageNSec: null,
          cpuUsageNSecExact: null,
          cpuPercent: 1.5,
          memoryCurrentBytes: 40 * 1024 * 1024,
          memoryPeakBytes: null,
          memoryHighBytes: null,
          memoryLimitBytes: null,
          tasksCurrent: null,
          metricEvidence: {
            cpuUsageNSec: {
              status: 'unsupported',
              source: 'pm2-process',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            cpuPercent: {
              status: 'measured',
              source: 'pm2-process',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryCurrentBytes: {
              status: 'measured',
              source: 'pm2-process',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryPeakBytes: {
              status: 'unsupported',
              source: 'pm2-process',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryHighBytes: {
              status: 'unsupported',
              source: 'pm2-process',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryLimitBytes: {
              status: 'unsupported',
              source: 'pm2-process',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            tasksCurrent: {
              status: 'unsupported',
              source: 'pm2-process',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
          },
          contract: 'pm2',
        },
      ],
    });

    const driver: HostAppsDriver = {
      ...makeFakeDriver(records),
      async observeMany(units) {
        cpuTicks += 1;
        const out = new Map<string, HostAppsSystemdObservation>();
        for (const unit of units) {
          const base = records.get(unit);
          if (base) {
            out.set(unit, {
              ...base,
              cpuUsageNSec: (base.cpuUsageNSec ?? 0n) + BigInt(cpuTicks * 100_000_000),
            });
          }
        }
        return out;
      },
    };

    const baseOperator = {
      async snapshot() {
        return baseSnapshot;
      },
      async presentations(): Promise<HostAppsPresentations> {
        return new Map();
      },
    };

    const decorated = withHostAppsCpuWarmup(
      withSystemdDevStandsObservation(baseOperator, {
        profileFile,
        systemdUnitDir: unitDir,
        driver,
        now: () => new Date('2026-12-07T18:00:01.000Z'),
        cpuNowMs: () => clockMs,
        readUptimeSeconds: async () => 500,
      }),
      {
        sleep: async () => {
          clockMs += 250;
        },
      },
    );

    const snap = await decorated.snapshot();
    expect(snap.outcome).toBe('ok');
    // revisionSha256 and catalogRevision MUST stay intact so operator.restart never hits stale-revision
    expect(snap.revisionSha256).toBe(baseSnapshot.revisionSha256);
    expect(snap.catalogRevision).toBe(baseSnapshot.catalogRevision);

    // Exactly 1 PM2 row + 3 managed DEV-stand rows (no foreign/reserved/symlink/permanent units!)
    expect(snap.rows.map((row) => row.selector)).toEqual([
      'demo-shop/demo-shop-dev/development/api',
      'demo-shop/demo-shop-dev/development/web',
      'demo-shop/demo-shop-dev/development/worker',
      'legacy-pm2/legacy-pm2-dev/development/main',
    ]);

    const apiRow = snap.rows.find((row) => row.unit === 'demo-shop-api-dev.service');
    expect(apiRow?.identity).toEqual({
      schemaVersion: 1,
      projectId: 'demo-shop',
      deploymentId: 'demo-shop-dev',
      environment: 'development',
      targetId: 'api',
    });
    expect(apiRow?.repositoryId).toBe('example/demo-shop');
    expect(apiRow?.state).toBe('running');
    expect(apiRow?.pid).toBe(1001);
    expect(apiRow?.uptimeMs).toBe(400_000);
    expect(apiRow?.memoryCurrentBytes).toBe(120 * 1024 * 1024);
    expect(apiRow?.metricEvidence.cpuPercent.status).toBe('measured');
    expect(apiRow?.presentation?.icon).toBe('lucide:sparkles');
    expect(apiRow?.presentation?.asset).toEqual({
      status: 'available',
      sha256: sha256Hex(TINY_PNG),
      bytes: TINY_PNG.length,
      mediaType: 'image/png',
    });

    // End-to-end presentation asset fetch through operator.presentations()
    const presentations = await decorated.presentations();
    const asset = await readHostAppsPresentationAsset(presentations, sha256Hex(TINY_PNG));
    expect(asset.status).toBe('resolved');
    if (asset.status === 'resolved') {
      expect(Buffer.from(asset.base64, 'base64')).toEqual(TINY_PNG);
    }

    // Conditional read state revision changes when a DEV-stand row transitions running -> stopped
    const revRunning = hostAppsStateRevision({
      generation: 'gen-1',
      caller: null,
      snapshot: snap,
    });
    records.set(
      'demo-shop-worker-dev.service',
      makeObservation('demo-shop-worker-dev.service', {
        loadState: 'loaded',
        activeState: 'inactive',
        subState: 'dead',
        pid: 0,
        activeEnterTimestampMonotonic: 100_000_000,
      }),
    );
    const snapStopped = await decorated.snapshot();
    const revStopped = hostAppsStateRevision({
      generation: 'gen-1',
      caller: null,
      snapshot: snapStopped,
    });
    expect(revStopped).not.toBe(revRunning);
    const workerRow = snapStopped.rows.find(
      (row) => row.unit === 'demo-shop-worker-dev.service',
    );
    expect(workerRow?.state).toBe('stopped');
    expect(workerRow?.pid).toBeNull();
    expect(workerRow?.uptimeMs).toBeNull();
    expect(workerRow?.instance?.pid).toBeNull();
  });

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
    expect(byUnit.get('st-starting.service')?.state).toBe('starting');
    expect(byUnit.get('st-starting.service')?.incident).toBe('auto-restart');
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

  test('createInstalledHostAppsOperator scopes systemdUnitDir safely and wires hybrid pm2+systemd vs pure pm2', async () => {
    const root = await tempRoot('host-apps-runtime-dev-');
    const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    const unitDir = path.join(root, 'etc/systemd/system');
    const fakePm2 = path.join(root, 'fake-pm2.sh');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(etcDir, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await writeFile(fakePm2, '#!/bin/sh\nprintf "[]"\n');
    await chmod(fakePm2, 0o755);

    const projectRoot = await createProjectWithPassport(root, 'hybrid-app');
    await writeFile(
      path.join(unitDir, 'hybrid-app-api-dev.service'),
      renderOwnedUnit('hybrid-app-dev', 'api', projectRoot),
    );

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        adapters: ['pm2', 'systemd'],
        nodeId: 'dev-node',
        environment: 'development',
        stateRoot,
        pm2Command: fakePm2,
        observedScopes: { pm2: [{ osUid: 0, managerScope: path.join(root, 'pm2') }] },
      }),
    );

    const hybridCalls: string[][] = [];
    const hybridOp = await createInstalledHostAppsOperator({
      profileFile,
      targetRoot: root,
      platform: 'linux',
      systemdDriver: makeFakeDriver(
        new Map([
          [
            'hybrid-app-api-dev.service',
            makeObservation('hybrid-app-api-dev.service', { pid: 5555 }),
          ],
        ]),
        { observedCalls: hybridCalls },
      ),
    });
    const hybridSnap = await hybridOp.snapshot();
    expect(hybridSnap.rows.map((row) => row.unit)).toEqual([
      'hybrid-app-api-dev.service',
    ]);
    expect(hybridCalls.length).toBeGreaterThanOrEqual(1);

    // Pure pm2 profile (without 'systemd' in adapters) does NOT observe systemd DEV stands
    const pureProfileFile = path.join(root, 'pure-pm2-profile.json');
    await writeFile(
      pureProfileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        adapters: ['pm2'],
        nodeId: 'pm2-only',
        environment: 'development',
        stateRoot,
        pm2Command: fakePm2,
        observedScopes: { pm2: [{ osUid: 0, managerScope: path.join(root, 'pm2') }] },
      }),
    );
    const pureCalls: string[][] = [];
    const pureOp = await createInstalledHostAppsOperator({
      profileFile: pureProfileFile,
      targetRoot: root,
      platform: 'linux',
      systemdDriver: makeFakeDriver(new Map(), { observedCalls: pureCalls }),
    });
    const pureSnap = await pureOp.snapshot();
    expect(pureSnap.rows).toEqual([]);
    expect(pureCalls).toEqual([]);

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

  test('validates unit names across both sources, propagates AbortSignal, preserves catalog presentations, handles collisions/retainOnly, and rejects parent/symlink passports & ENOTDIR', async () => {
    const root = await tempRoot('host-apps-dev-edge-');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    const unitDir = path.join(root, 'etc/systemd/system');
    const standRoot = path.join(root, 'parent/child-repo');
    await mkdir(etcDir, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await mkdir(standRoot, { recursive: true });

    // Parent .passport.json MUST NOT be inherited by child-repo (no upward traversal)
    await writeFile(
      path.join(root, 'parent/.passport.json'),
      JSON.stringify({
        identity: { project: 'wrong-parent', repositoryId: 'example/wrong-parent' },
      }),
    );
    // Symlinked .passport.json inside standRoot MUST be ignored
    const otherPassport = path.join(root, 'other-passport.json');
    await writeFile(
      otherPassport,
      JSON.stringify({
        identity: { project: 'symlinked-proj', repositoryId: 'example/symlinked-proj' },
      }),
    );
    await symlink(otherPassport, path.join(standRoot, '.passport.json'));

    // Malformed filenames in systemdUnitDir MUST be skipped cleanly without ever invoking systemctl
    await writeFile(
      path.join(unitDir, '-flag.service'),
      renderOwnedUnit('bad-flag', 'api', standRoot),
    );
    await writeFile(
      path.join(unitDir, 'foo..bar.service'),
      renderOwnedUnit('bad-dots', 'api', standRoot),
    );

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false },
        stands: [
          {
            id: 'my_stand',
            projectId: 'edge-app',
            projectRoot: standRoot,
            roles: [
              { id: 'bad-flag', kind: 'systemd', unit: '--bad' },
              { id: 'bad-tmpl', kind: 'systemd', unit: 'foo@bar.service' },
              { id: 'bad-timer', kind: 'systemd', unit: 'foo.timer' },
              { id: 'bad-reserved', kind: 'systemd', unit: 'stitchdevkit-evil.service' },
              { id: 'api', kind: 'systemd', unit: 'edge-a-api.service' },
              { id: 'dup-base-unit', kind: 'systemd', unit: 'already-in-base.service' },
            ],
          },
          {
            id: 'my.stand',
            projectId: 'edge-app',
            projectRoot: standRoot,
            roles: [{ id: 'api', kind: 'systemd', unit: 'edge-b-api.service' }],
          },
        ],
      }),
    );

    const observedUnitsCalled: string[][] = [];
    const activeUnits = new Map<string, HostAppsSystemdObservation>([
      [
        'edge-a-api.service',
        makeObservation('edge-a-api.service', { pid: 1111, cpuUsageNSec: 100n }),
      ],
      [
        'edge-b-api.service',
        makeObservation('edge-b-api.service', { pid: 2222, cpuUsageNSec: 200n }),
      ],
    ]);
    let clockMs = 10_000;
    const baseSnapshot = makeBaseSnapshot({
      rows: [
        {
          identity: {
            schemaVersion: 1,
            projectId: 'edge-app',
            deploymentId: 'base-dep',
            environment: 'production',
            targetId: 'base',
          },
          selector: 'edge-app/base-dep/production/base',
          alias: 'base-dep',
          process: 'base',
          state: 'running',
          incident: null,
          releaseSha: '0'.repeat(40),
          unit: 'already-in-base.service',
          pid: 9000,
          uptimeMs: 1000,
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
              source: 'none',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            cpuPercent: {
              status: 'unavailable',
              source: 'none',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryCurrentBytes: {
              status: 'unavailable',
              source: 'none',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryPeakBytes: {
              status: 'unavailable',
              source: 'none',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryHighBytes: {
              status: 'unavailable',
              source: 'none',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryLimitBytes: {
              status: 'unavailable',
              source: 'none',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            tasksCurrent: {
              status: 'unavailable',
              source: 'none',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
          },
          contract: 'operator-v1',
        },
      ],
    });

    const decorated = withSystemdDevStandsObservation(
      {
        async snapshot() {
          return baseSnapshot;
        },
      },
      {
        profileFile,
        systemdUnitDir: unitDir,
        driver: makeFakeDriver(activeUnits, { observedCalls: observedUnitsCalled }),
        cpuNowMs: () => clockMs,
        readUptimeSeconds: async () => 500,
      },
    );

    const snap = await decorated.snapshot();
    // Only the 2 valid non-base units were ever sent to systemctl
    expect(observedUnitsCalled).toEqual([['edge-a-api.service', 'edge-b-api.service']]);
    // Parent & symlink passports were NOT used (declared projectId 'edge-app' won)
    const validRows = snap.rows.filter(
      (row) => row.unit === 'edge-a-api.service' || row.unit === 'edge-b-api.service',
    );
    expect(validRows.every((row) => row.identity.projectId === 'edge-app')).toBe(true);
    // Injective slugification keeps my_stand and my.stand distinct
    expect(new Set(validRows.map((row) => row.identity.deploymentId)).size).toBe(2);
    // Invalid declared units become observer-unknown / invalid-unit-name
    const invalidRows = snap.rows.filter((row) => row.incident === 'invalid-unit-name');
    expect(invalidRows).toHaveLength(4);
    expect(invalidRows.every((row) => row.state === 'observer-unknown')).toBe(true);
    // Base unit was NOT duplicated
    expect(
      snap.rows.filter((row) => row.unit === 'already-in-base.service'),
    ).toHaveLength(1);

    // cpu.retainOnly: second snapshot measures CPU; removing stands and returning resets to warming
    clockMs += 500;
    activeUnits.set(
      'edge-a-api.service',
      makeObservation('edge-a-api.service', { pid: 1111, cpuUsageNSec: 50_000_100n }),
    );
    const snap2 = await decorated.snapshot();
    expect(
      snap2.rows.find((row) => row.unit === 'edge-a-api.service')?.metricEvidence
        .cpuPercent.status,
    ).toBe('measured');
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false },
        stands: [],
      }),
    );
    await decorated.snapshot();
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false },
        stands: [
          {
            id: 'my_stand',
            projectId: 'edge-app',
            projectRoot: standRoot,
            roles: [{ id: 'api', kind: 'systemd', unit: 'edge-a-api.service' }],
          },
        ],
      }),
    );
    clockMs += 500;
    activeUnits.set(
      'edge-a-api.service',
      makeObservation('edge-a-api.service', { pid: 1111, cpuUsageNSec: 90_000_100n }),
    );
    const snapReturned = await decorated.snapshot();
    expect(
      snapReturned.rows.find((row) => row.unit === 'edge-a-api.service')?.metricEvidence
        .cpuPercent.status,
    ).toBe('warming');

    // AbortSignal propagation on observeMany failure
    const controller = new AbortController();
    const abortDriver: HostAppsDriver = {
      ...makeFakeDriver(new Map()),
      async observeMany() {
        controller.abort(new Error('cancelled'));
        throw new Error('batch-aborted');
      },
    };
    const abortOp = withSystemdDevStandsObservation(
      {
        async snapshot(_options?: HostAppsReadOptions) {
          return makeBaseSnapshot();
        },
      },
      { profileFile, systemdUnitDir: null, driver: abortDriver },
    );
    await expect(abortOp.snapshot({ signal: controller.signal })).rejects.toThrow(
      'cancelled',
    );

    // ENOTDIR on systemdUnitDir surfaces degraded dev-stands-units error
    const notADir = path.join(root, 'regular-file-not-dir');
    await writeFile(notADir, 'x');
    const enotdirOp = withSystemdDevStandsObservation(
      {
        async snapshot() {
          return makeBaseSnapshot();
        },
      },
      {
        profileFile: path.join(root, 'absent-profile.json'),
        systemdUnitDir: notADir,
        driver: makeFakeDriver(new Map()),
      },
    );
    const enotdirSnap = await enotdirOp.snapshot();
    expect(enotdirSnap.outcome).toBe('degraded');
    expect(enotdirSnap.errors).toEqual([
      { deployment: 'dev-stands-units', outcome: 'observation-failed' },
    ]);

    // Catalog precedence in operator.presentations() on key collision
    const realProject = await createProjectWithPassport(root, 'collide-app');
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false },
        stands: [
          {
            id: 'collide-stand',
            projectId: 'collide-app',
            projectRoot: realProject,
            roles: [{ id: 'api', kind: 'systemd', unit: 'collide-api.service' }],
          },
        ],
      }),
    );
    const catalogPres: HostAppsPresentations = new Map([
      [
        'collide-app/collide-stand/development',
        {
          releaseSha: 'd'.repeat(40),
          releaseRoot: root,
          assetPath: null,
          presentation: { icon: 'lucide:shield', asset: null },
        },
      ],
    ]);
    const collideOp = withSystemdDevStandsObservation(
      {
        async snapshot() {
          return makeBaseSnapshot();
        },
        async presentations() {
          return catalogPres;
        },
      },
      { profileFile, systemdUnitDir: null, driver: makeFakeDriver(new Map()) },
    );
    const mergedPres = await collideOp.presentations();
    expect(
      mergedPres.get('collide-app/collide-stand/development')?.presentation.icon,
    ).toBe('lucide:shield');
  });
});

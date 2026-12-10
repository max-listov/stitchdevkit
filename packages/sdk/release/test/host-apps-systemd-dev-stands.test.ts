import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { hostAppsStateRevision } from '../src/host-apps/conditional-read.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../src/host-apps/driver-contract.ts';
import {
  type HostAppsPresentations,
  readHostAppsPresentationAsset,
} from '../src/host-apps/presentation.ts';
import { withHostAppsCpuWarmup } from '../src/host-apps/runtime.ts';
import {
  createProjectWithPassport,
  makeBaseSnapshot,
  makeFakeDriver,
  makeObservation,
  renderOwnedUnit,
  TINY_PNG,
} from './fixtures/host-apps-dev-stands-world.ts';

const tempRoot = temporaryRoots();

describe('managed systemd DEV-stand observation in host-apps-snapshot/v3', () => {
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
            projectId: 'prod-service',
            deploymentId: 'prod-service-main',
            environment: 'production',
            targetId: 'main',
          },
          selector: 'prod-service/prod-service-main/production/main',
          alias: 'prod-service-main',
          process: 'main',
          state: 'running',
          incident: null,
          releaseSha: '0'.repeat(40),
          unit: 'prod-service-main.service',
          pid: 9001,
          uptimeMs: 60_000,
          restarts: 0,
          cpuUsageNSec: 1_000_000_000,
          cpuUsageNSecExact: '1000000000',
          cpuPercent: 1.5,
          memoryCurrentBytes: 40 * 1024 * 1024,
          memoryPeakBytes: null,
          memoryHighBytes: null,
          memoryLimitBytes: null,
          tasksCurrent: null,
          metricEvidence: {
            cpuUsageNSec: {
              status: 'measured',
              source: 'systemd-cgroup',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            cpuPercent: {
              status: 'measured',
              source: 'systemd-cgroup',
              capturedAt: '2026-12-07T18:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryCurrentBytes: {
              status: 'measured',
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

    // Exactly 1 production row + 3 managed DEV-stand rows (no foreign/reserved/symlink/permanent units!)
    expect(snap.rows.map((row) => row.selector)).toEqual([
      'demo-shop/demo-shop-dev/development/api',
      'demo-shop/demo-shop-dev/development/web',
      'demo-shop/demo-shop-dev/development/worker',
      'prod-service/prod-service-main/production/main',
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
});

import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../src/host-apps/driver-contract.ts';
import type { HostAppsPresentations } from '../src/host-apps/presentation.ts';
import type { HostAppsReadOptions } from '../src/host-apps/read-options.ts';
import {
  createProjectWithPassport,
  makeBaseSnapshot,
  makeFakeDriver,
  makeObservation,
  renderOwnedUnit,
} from './fixtures/host-apps-dev-stands-world.ts';

const tempRoot = temporaryRoots();

describe('managed systemd DEV-stand edge cases and security boundaries', () => {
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

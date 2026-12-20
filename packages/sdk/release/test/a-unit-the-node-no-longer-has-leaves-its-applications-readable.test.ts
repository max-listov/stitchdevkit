import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { systemdObservation } from '../src/host-apps/systemd-observation.ts';
import { assembleNodeSnapshot } from '../src/node/snapshot/assemble.ts';
import { AppsSectionDataSchema } from '../src/node/snapshot/section-contracts.ts';

const tempRoot = temporaryRoots();
const NOW = '2026-12-12T14:00:00.000Z';

/* What `systemctl show` prints for a unit it does not have: every value empty, nothing loaded. */
const NOT_FOUND = new Map<string, string[]>([
  ['Id', ['shop-api-dev.service']],
  ['LoadState', ['not-found']],
  ['ActiveState', ['inactive']],
  ['SubState', ['dead']],
  ['Result', ['success']],
  ['MainPID', ['0']],
  ['InvocationID', ['']],
  ['ActiveEnterTimestamp', ['']],
  ['WorkingDirectory', ['']],
]);

function missingRow() {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    node: { nodeId: 'node-alpha', assignedAt: NOW },
    catalogRevision: 1,
    revisionSha256: 'a'.repeat(64),
    capturedAt: NOW,
    outcome: 'ok',
    rows: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'shop',
          deploymentId: 'shop-dev',
          environment: 'development',
          targetId: 'api',
        },
        management: 'declared',
        repositoryId: 'example/shop',
        selector: 'shop/shop-dev/development/api',
        alias: 'shop-dev',
        process: 'api',
        state: 'missing',
        incident: 'unit-not-found',
        releaseSha: '0'.repeat(40),
        unit: 'shop-api-dev.service',
        pid: null,
        uptimeMs: null,
        restarts: null,
        nextRestartDelayMs: null,
        cpuUsageNSec: null,
        cpuUsageNSecExact: null,
        memoryCurrentBytes: null,
        memoryPeakBytes: null,
        memoryHighBytes: null,
        memoryLimitBytes: null,
        tasksCurrent: null,
        contract: 'operator-v1',
      },
    ],
    errors: [],
  });
}

test('a unit systemd does not have reads with no working directory, not an empty one', () => {
  expect(
    systemdObservation('shop-api-dev.service', NOT_FOUND).workingDirectory,
  ).toBeNull();
});

test('a declared role whose unit is gone leaves the applications of the node snapshot readable', async () => {
  const stateRoot = await tempRoot('devkit-missing-unit-');
  const unused = (): never => {
    throw new Error('a read of the node never acts on a unit');
  };
  const driver: HostAppsDriver = {
    async observe(unit: string) {
      return systemdObservation(unit, NOT_FOUND);
    },
    async observeMany(units: readonly string[]) {
      return new Map(units.map((unit) => [unit, systemdObservation(unit, NOT_FOUND)]));
    },
    restart: unused,
    journal: unused,
    proveBoot: unused,
    start: unused,
    probe: unused,
  };
  const snapshot = await assembleNodeSnapshot(
    { sections: ['apps'] },
    {
      stateRoot,
      catalogFile: path.join(stateRoot, 'catalog.json'),
      devkitVersion: '0.313.0',
      now: () => new Date(NOW),
      driver,
      readHostAppsSnapshot: async () => missingRow(),
    },
  );
  const apps = snapshot.sections.apps;
  expect(apps?.status).toBe('ok');
  const parsed = AppsSectionDataSchema.parse(apps?.status === 'ok' ? apps.data : null);
  expect(parsed.items.map((item) => [item.state, item.workingDirectory])).toEqual([
    ['missing', null],
  ]);
});

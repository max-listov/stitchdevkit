import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../../src/host-apps/contract.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../../src/host-apps/driver-contract.ts';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export function makeObservation(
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

export function makeFakeDriver(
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

export function makeBaseSnapshot(
  overrides: Partial<HostAppsSnapshot> = {},
): HostAppsSnapshot {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v3',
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

export async function createProjectWithPassport(
  root: string,
  name: string,
): Promise<string> {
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

export function renderOwnedUnit(
  standId: string,
  roleId: string,
  projectRoot: string,
): string {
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

import { expect, test } from 'bun:test';
import { readSystemdResources } from '../src/epochs/systemd-resources.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';

const targets = [{ id: 'worker', unit: 'sample.service', logRelativePath: null }];
function properties(overrides: Record<string, string> = {}) {
  return Object.entries({
    Id: 'sample.service',
    LoadState: 'loaded',
    ActiveState: 'active',
    SubState: 'running',
    MainPID: '42',
    NRestarts: '2',
    ActiveEnterTimestampMonotonic: '3000000',
    InvocationID: 'a'.repeat(32),
    MemoryCurrent: '1024',
    ...overrides,
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}
function driver(first: Record<string, string> = {}, next = first) {
  let calls = 0;
  return createDefaultHostAppsDriver({
    capture: async () => ({
      exitCode: 0,
      stdout: properties(calls++ === 0 ? first : next),
      stderr: '',
    }),
  });
}

test('systemd resources use the shared parsed observation and measured boot clock', async () => {
  const read = await readSystemdResources(targets, {
    driver: driver(),
    readUptimeSeconds: async () => 10,
  });
  expect(read.unavailable).toEqual([]);
  expect(read.rows).toEqual([
    {
      target: 'worker',
      processName: 'sample.service',
      state: 'active',
      pid: 42,
      restarts: 2,
      uptimeMs: 7000,
      memoryBytes: 1024,
      cpuPercent: null,
      releaseSha: null,
    },
  ]);
});

const refusalControls: [string, Record<string, string>, string][] = [
  ['missing unit', { LoadState: 'not-found' }, 'systemd-unit-not-loaded'],
  ['missing PID', { MainPID: '0' }, 'systemd-process-missing'],
  [
    'missing start',
    { ActiveEnterTimestampMonotonic: '' },
    'systemd-start-clock-unavailable',
  ],
  [
    'future start',
    { ActiveEnterTimestampMonotonic: '11000000' },
    'systemd-start-clock-unavailable',
  ],
  ['missing restart counter', { NRestarts: '' }, 'systemd-restarts-unavailable'],
];
for (const [label, fields, reason] of refusalControls) {
  test(`${label} never becomes invented uptime`, async () => {
    const read = await readSystemdResources(targets, {
      driver: driver(fields),
      readUptimeSeconds: async () => 10,
    });
    expect(read.rows).toEqual([]);
    expect(read.unavailable).toEqual([{ target: 'worker', reason }]);
  });
}

test('a stopped unit has null uptime, not a measured zero', async () => {
  const read = await readSystemdResources(targets, {
    driver: driver({ ActiveState: 'inactive', SubState: 'dead', MainPID: '0' }),
    readUptimeSeconds: async () => 10,
  });
  expect(read.rows[0]?.uptimeMs).toBeNull();
  expect(read.rows[0]?.pid).toBeNull();
});

test('a replaced process is refused across the boot-clock read', async () => {
  const read = await readSystemdResources(targets, {
    driver: driver({}, { MainPID: '43' }),
    readUptimeSeconds: async () => 10,
  });
  expect(read.rows).toEqual([]);
  expect(read.unavailable).toEqual([
    { target: 'worker', reason: 'systemd-process-changed' },
  ]);
});

test('unavailable or invalid boot clocks retain their reason', async () => {
  for (const readUptimeSeconds of [
    async () => {
      throw new Error('boot read denied');
    },
    async () => Number.NaN,
  ]) {
    const read = await readSystemdResources(targets, {
      driver: driver(),
      readUptimeSeconds,
    });
    expect(read.rows).toEqual([]);
    expect(read.unavailable[0]?.reason).toContain('systemd-boot-clock-');
  }
});

test('unavailable systemd stays unavailable and an empty target set performs no reads', async () => {
  const unavailable = createDefaultHostAppsDriver({
    capture: async () => ({ exitCode: 1, stdout: '', stderr: 'denied' }),
  });
  expect(
    (await readSystemdResources(targets, { driver: unavailable })).unavailable[0]?.reason,
  ).toContain('systemd-observation-unavailable');
  expect(
    await readSystemdResources([], {
      driver: {
        observe: async () => {
          throw new Error('must not run');
        },
      },
    }),
  ).toEqual({ rows: [], unavailable: [] });
});

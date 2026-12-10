import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { admitRunPlaceHeadroom } from '../src/node/memory/run-headroom.ts';
import { StandStateUnreadableError } from '../src/node/memory/stand-state-unreadable.ts';
import { ReleaseMemoryFileSchema } from '../src/node/policy/release-memory-contract.ts';
import { BUDGET, fakeSystemd, GIB } from './fixtures/release-memory-systemd-fixture.ts';

/*
 * A run that adopts the pause of a run that died owns the return of those stands. When the
 * preparation fails after the adoption (here: systemd cannot be read for a stand still warming
 * up), the run is still admitted, so the adopted stand must come back then, not stay stopped for
 * the whole run and after it until somebody next reads the records.
 */

const tempRoot = temporaryRoots();

const memory = ReleaseMemoryFileSchema.parse({
  schema: 'release-memory/v1',
  pauseSystemd: [
    { unit: 'dev-api.service', reason: 'dev api' },
    { unit: 'dev-web.service', reason: 'dev web server' },
  ],
});

const deadProcess = {
  platform: 'linux',
  bootId: 'dead-boot',
  namespace: 'pid:[1]',
  startId: '1',
};

async function records(input: { warming: boolean }) {
  const directory = path.join(await tempRoot('adopted-pause-'), 'pauses');
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, '888810.json'),
    JSON.stringify({
      schema: 'release-memory-pause/v1',
      pid: 888_810,
      process: deadProcess,
      stands: ['dev-api.service'],
      standKinds: { 'dev-api.service': 'systemd' },
      pausedAt: '2026-12-08T05:00:00.000Z',
    }),
  );
  if (input.warming)
    await writeFile(
      path.join(directory, '888811.json'),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: 888_811,
        process: deadProcess,
        stands: ['dev-web.service'],
        standKinds: { 'dev-web.service': 'systemd' },
        pausedAt: '2026-12-08T05:00:00.000Z',
        returnedAt: new Date(Date.now() - 1_000).toISOString(),
      }),
    );
  return directory;
}

async function admitWithWarmingFailure(directory: string, failOnWarmingCheck: boolean) {
  const sys = fakeSystemd({ online: [], held: ['dev-api.service', 'dev-web.service'] });
  const baseOnline = sys.systemd.online;
  sys.systemd.online = async (units) => {
    if (failOnWarmingCheck && units.includes('dev-web.service')) {
      throw new StandStateUnreadableError({
        supervisor: 'systemd',
        stands: units,
        reason: 'systemctl show gave no readable unit state',
      });
    }
    return baseOnline(units);
  };
  const lines: string[] = [];
  const admission = await admitRunPlaceHeadroom({
    budget: BUDGET,
    policyDirectory: path.dirname(directory),
    recordsDirectory: directory,
    otherRunsActive: false,
    report: (line) => lines.push(line),
    measure: async () => ({ availableMemoryBytes: 40 * GIB, freeDiskBytes: 20 * GIB }),
    deps: {
      readMemory: () => memory,
      systemd: sys.systemd,
    },
  });
  return { admission, sys, lines };
}

const pendingPauses = async (directory: string) => {
  const pending: string[] = [];
  for (const name of await readdir(directory)) {
    if (!name.endsWith('.json')) continue;
    const record = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
    if (record.returnedAt === undefined) pending.push(...record.stands);
  }
  return pending;
};

test('an adopted stand comes back when the preparation then cannot read systemd, and the run is admitted', async () => {
  const directory = await records({ warming: true });
  const { admission, sys, lines } = await admitWithWarmingFailure(directory, true);
  expect(admission.status).toBe('admitted');
  if (admission.status === 'admitted') await admission.restore();
  expect(sys.calls).toContain('systemd:start:dev-api.service');
  expect(sys.online.has('dev-api.service')).toBe(true);
  expect(await pendingPauses(directory)).toEqual([]);
  expect(lines.join('\n')).toContain('stand-state-unreadable');
});

test('control: without the unreadable warm-up the adopted stand is returned by the run at its end', async () => {
  const directory = await records({ warming: false });
  const { admission, sys } = await admitWithWarmingFailure(directory, false);
  expect(admission.status).toBe('admitted');
  if (admission.status !== 'admitted') return;
  await admission.restore();
  expect(sys.calls).toContain('systemd:start:dev-api.service');
  expect(await pendingPauses(directory)).toEqual([]);
});

/*
 * The adoption record is written before the stands it could not adopt are recovered. A failure
 * of that recovery is a failure after the record: the adopted stand comes back whichever way the
 * preparation then ends, thrown or admitted.
 */
async function recordsWithUndeclaredStand() {
  const directory = path.join(await tempRoot('adopted-and-undeclared-'), 'pauses');
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, '888812.json'),
    JSON.stringify({
      schema: 'release-memory-pause/v1',
      pid: 888_812,
      process: deadProcess,
      stands: ['dev-api.service', 'dev-old.service'],
      standKinds: { 'dev-api.service': 'systemd', 'dev-old.service': 'systemd' },
      pausedAt: '2026-12-08T05:00:00.000Z',
    }),
  );
  return directory;
}

/** What this process's own record still holds paused; the dead owner's record is the next reader's. */
const ownPending = async (directory: string) => {
  const own = await readFile(path.join(directory, `${process.pid}.json`), 'utf8').catch(
    () => null,
  );
  if (own === null) return [];
  const record = JSON.parse(own);
  return record.returnedAt === undefined ? record.stands : [];
};

async function admitWith(
  directory: string,
  systemd: ReturnType<typeof fakeSystemd>['systemd'],
) {
  return admitRunPlaceHeadroom({
    budget: BUDGET,
    policyDirectory: path.dirname(directory),
    recordsDirectory: directory,
    otherRunsActive: false,
    report: () => {},
    measure: async () => ({ availableMemoryBytes: 40 * GIB, freeDiskBytes: 20 * GIB }),
    deps: {
      readMemory: () => memory,
      systemd,
    },
  });
}

test('an adopted stand comes back when starting a stand it could not adopt fails and the admission throws', async () => {
  const directory = await recordsWithUndeclaredStand();
  const fake = fakeSystemd({ online: [], held: ['dev-api.service', 'dev-old.service'] });
  const start = fake.systemd.start;
  fake.systemd.start = async (names) => {
    if (names.includes('dev-old.service')) {
      fake.calls.push(`systemd:start-failed:${names.join(',')}`);
      throw new Error('systemctl start dev-old.service exited 1');
    }
    await start(names);
  };
  await expect(admitWith(directory, fake.systemd)).rejects.toThrow('dev-old.service');
  expect(fake.calls).toContain('systemd:start-failed:dev-old.service');
  expect(fake.calls).toContain('systemd:start:dev-api.service');
  expect(fake.online.has('dev-api.service')).toBe(true);
  expect(await ownPending(directory)).toEqual([]);
});

test('an adopted stand comes back when the recovery cannot read systemd and the run is admitted', async () => {
  const directory = await recordsWithUndeclaredStand();
  const fake = fakeSystemd({ online: [], held: ['dev-api.service', 'dev-old.service'] });
  const held = fake.systemd.held;
  let reads = 0;
  fake.systemd.held = async (names) => {
    reads += 1;
    if (reads === 2)
      throw new StandStateUnreadableError({
        supervisor: 'systemd',
        stands: names ?? [],
        reason: 'systemctl show exited 1',
      });
    return held(names);
  };
  const admission = await admitWith(directory, fake.systemd);
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(admission.status).toBe('admitted');
  expect(fake.calls).toContain('systemd:start:dev-api.service');
  expect(fake.online.has('dev-api.service')).toBe(true);
  if (admission.status === 'admitted') await admission.restore();
  expect(await ownPending(directory)).toEqual([]);
});

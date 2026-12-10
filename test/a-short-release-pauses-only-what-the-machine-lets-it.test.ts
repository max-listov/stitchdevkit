import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import {
  appendPauseHistory,
  type NodeMemoryPauseHistoryEntry,
  readPauseHistory,
} from '../packages/sdk/release/src/node/memory/pause-history.ts';
import {
  PAUSE_CONTEXT_DIRECTORY,
  PauseRecordReadError,
  readReleaseMemoryPauseOrNull,
  writePause,
} from '../packages/sdk/release/src/node/memory/pause-records.ts';
import {
  type PausingProcess,
  pauseStandsForRun,
  RETURN_SETTLE_MS,
  readReleaseMemory,
  recoverReleaseMemoryPause,
} from '../packages/sdk/release/src/node/memory/stand-pause.ts';
import {
  eachStandAtOnce,
  type SystemdStandControl,
  systemdDriftProbe,
} from '../packages/sdk/release/src/node/memory/systemd-stand-control.ts';
import {
  type ReleaseMemory,
  releaseMemoryListDrift,
} from '../packages/sdk/release/src/node/policy/release-memory-contract.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * A run pauses stands and returns them through its own session. The tests below speak of «the
 * release»: one run after another in this process, each returning what it paused, in order.
 */
const owed: (() => Promise<void>)[] = [];
async function pauseForRelease(
  input: Parameters<typeof pauseStandsForRun>[0],
): Promise<string[]> {
  const session = await pauseStandsForRun(input);
  if (session.paused.length > 0) owed.push(session.restore);
  return session.paused;
}
let returning: Promise<void> | undefined;
async function restoreReleaseMemory(): Promise<void> {
  returning ??= (async () => {
    for (let restore = owed.shift(); restore; restore = owed.shift()) await restore();
  })().finally(() => {
    returning = undefined;
  });
  await returning;
}

/** Systemd holds a stopped stand as well as a running one: `held` defaults to every stand named here. */
function recordingSystemd(
  online: string[],
  fallen: string[] | null = [],
  held: string[] | null = ['stand-frontend.service', 'stand-backend.service', ...online],
) {
  const running = new Set(online);
  const calls: string[] = [];
  const systemd: SystemdStandControl = {
    online: async (units) => units.filter((unit) => running.has(unit)),
    fallen: async (units) =>
      fallen === null ? null : units.filter((unit) => fallen.includes(unit)),
    held: async (units) =>
      held === null
        ? null
        : units === undefined
          ? [...held]
          : units.filter((unit) => held.includes(unit)),
    stop: async (units) => {
      calls.push(`stop ${units.join(',')}`);
      for (const unit of units) running.delete(unit);
    },
    start: async (units) => {
      calls.push(`start ${units.join(',')}`);
      for (const unit of units) running.add(unit);
    },
    sliceServices: async () => (held === null ? null : [...held]),
  };
  return { systemd, calls, running };
}

async function pauseRecordFiles(records: string): Promise<string[]> {
  return (await readdir(records)).filter((entry) => entry.endsWith('.json')).sort();
}

async function contextRecordFiles(records: string): Promise<string[]> {
  const dir = path.join(records, PAUSE_CONTEXT_DIRECTORY);
  try {
    return (await readdir(dir)).filter((entry) => entry.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

/** The stands of each record a return has marked, which is every record once a release ended. */
async function returnedStands(records: string): Promise<string[][]> {
  const marked: string[][] = [];
  for (const name of await pauseRecordFiles(records)) {
    const record = JSON.parse(await readFile(path.join(records, name), 'utf8'));
    expect(record.returnedAt).toBeString();
    marked.push(record.stands);
  }
  return marked;
}

const memory: ReleaseMemory = {
  schema: 'release-memory/v1',
  pauseSystemd: [
    { unit: 'stand-frontend.service', reason: 'dev frontend holds 2.3 GB' },
    { unit: 'stand-backend.service', reason: 'dev backend' },
  ],
  systemdSlice: 'dev-stands.slice',
};

test('concurrent signal and finally returns wait for the same stand restoration and receipt removal', async () => {
  const records = path.join(await tempRoot('release-memory-overlap-'), 'pauses');
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const online = new Set(['stand-frontend.service']);
  let calls = 0;
  await pauseForRelease({
    memory,
    records,
    report: () => {},
    systemd: {
      online: async (units) => units.filter((unit) => online.has(unit)),
      fallen: async () => [],
      held: async () => ['stand-frontend.service'],
      stop: async (units) => {
        for (const unit of units) online.delete(unit);
      },
      start: async (units) => {
        calls += 1;
        for (const unit of units) online.add(unit);
        started.resolve();
        await finish.promise;
      },
      sliceServices: async () => ['stand-frontend.service'],
    },
  });
  const first = restoreReleaseMemory();
  await started.promise;
  let returned = false;
  const second = restoreReleaseMemory().then(() => {
    returned = true;
  });
  try {
    expect(await pauseRecordFiles(records)).toHaveLength(1);
    expect(returned).toBe(false);
    expect(calls).toBe(1);
  } finally {
    finish.resolve();
    await Promise.all([first, second]);
  }
  expect(returned).toBe(true);
  expect(calls).toBe(1);
  expect(await returnedStands(records)).toEqual([['stand-frontend.service']]);
});

test('only what runs is paused, and it comes back once when the release ends', async () => {
  const { systemd, calls } = recordingSystemd(['stand-frontend.service']);
  const lines: string[] = [];
  const records = path.join(await tempRoot('release-memory-pause-'), 'pauses');
  const paused = await pauseForRelease({
    memory,
    systemd,
    report: (line) => lines.push(line),
    records,
  });
  const record = path.join(records, `${process.pid}.json`);
  expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({
    schema: 'release-memory-pause/v1',
    pid: process.pid,
    stands: ['stand-frontend.service'],
    standKinds: { 'stand-frontend.service': 'systemd' },
  });
  expect(paused).toEqual(['stand-frontend.service']);
  expect(calls).toEqual(['stop stand-frontend.service']);
  expect(lines).toContain(
    '→ release memory: paused stand-frontend.service — dev frontend holds 2.3 GB',
  );
  await restoreReleaseMemory();
  await restoreReleaseMemory();
  expect(calls).toEqual(['stop stand-frontend.service', 'start stand-frontend.service']);
  expect(lines).toContain('→ release memory: started stand-frontend.service again');
  expect(await returnedStands(records)).toEqual([['stand-frontend.service']]);
});

test('stands a release paused and never returned are started by the next one, and only those', async () => {
  const records = path.join(await tempRoot('release-memory-orphan-'), 'pauses');
  const paused = recordingSystemd(['stand-frontend.service', 'stand-backend.service']);
  await pauseForRelease({ memory, systemd: paused.systemd, report: () => {}, records });
  /* The process that paused them ended without its return: only its record is left. */
  const next = recordingSystemd([]);
  const lines: string[] = [];
  const recover = (owner: PausingProcess) =>
    recoverReleaseMemoryPause({
      records,
      systemd: next.systemd,
      report: (line) => lines.push(line),
      owner: async () => owner,
    });
  expect(await recover('running')).toEqual([]);
  expect(await recover('unknown')).toEqual([]);
  expect(lines.at(-1)).toContain('cannot be told running or gone; left paused');
  expect(next.calls).toEqual([]);
  expect(await recover('gone')).toEqual([
    'stand-frontend.service',
    'stand-backend.service',
  ]);
  expect(next.calls).toEqual(['start stand-frontend.service,stand-backend.service']);
  expect(lines.at(-1)).toContain('ended without returning them');
  expect(await pauseRecordFiles(records)).toEqual([]);
  expect(await contextRecordFiles(records)).toEqual([]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      pid: process.pid,
      interrupted: true,
      outcome: 'returned',
      detail: 'recovered-after-owner-exit',
    },
  ]);
  expect(await recover('gone')).toEqual([]);
  /* The pausing process here is this test: its own return has nothing left to start. */
  await restoreReleaseMemory();
});

test('a return that cannot start the stands says how to finish it by hand', async () => {
  const records = path.join(await tempRoot('release-memory-failed-'), 'pauses');
  await pauseForRelease({
    memory,
    systemd: recordingSystemd(['stand-backend.service']).systemd,
    report: () => {},
    records,
  });
  const failing: SystemdStandControl = {
    online: async () => [],
    fallen: async () => [],
    held: async () => ['stand-backend.service'],
    stop: async () => {},
    start: async () => {
      throw new Error('unit stand-backend.service not found');
    },
    sliceServices: async () => ['stand-backend.service'],
  };
  await expect(
    recoverReleaseMemoryPause({
      records,
      systemd: failing,
      report: () => {},
      owner: async () => 'gone',
    }),
  ).rejects.toThrow('start them with systemctl and remove');
  await restoreReleaseMemory();
});

test('a stand systemd no longer holds while it was paused is named and the rest come back', async () => {
  const records = path.join(await tempRoot('release-memory-gone-'), 'pauses');
  let held = ['stand-frontend.service', 'stand-backend.service'];
  const online = new Set(held);
  const started: string[] = [];
  const lines: string[] = [];
  await pauseForRelease({
    memory,
    records,
    report: (line) => lines.push(line),
    systemd: {
      online: async (units) =>
        units.filter((unit) => online.has(unit) && held.includes(unit)),
      fallen: async () => [],
      held: async () => held,
      stop: async (units) => {
        for (const unit of units) online.delete(unit);
      },
      start: async (units) => {
        started.push(...units);
        for (const unit of units) online.add(unit);
      },
      sliceServices: async () => held,
    },
  });
  held = ['stand-frontend.service'];
  await restoreReleaseMemory();
  expect(started).toEqual(['stand-frontend.service']);
  expect(lines).toContain('→ release memory: started stand-frontend.service again');
  expect(lines).toContain(
    '→ release memory: stand-backend.service left systemd while paused (no loaded unit of that name exists now); nothing to start — their owner restores them',
  );
  expect(await returnedStands(records)).toEqual([['stand-frontend.service']]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'left-down',
      interrupted: false,
      detail: 'left-systemd',
      stands: [{ name: 'stand-backend.service', reason: 'dev backend' }],
    },
    {
      outcome: 'returned',
      interrupted: false,
      detail: null,
      stands: [{ name: 'stand-frontend.service', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
});

test('a release that ended without returning a stand systemd has since unloaded leaves nothing to start', async () => {
  const records = path.join(await tempRoot('release-memory-gone-orphan-'), 'pauses');
  await pauseForRelease({
    memory,
    systemd: recordingSystemd(['stand-backend.service']).systemd,
    report: () => {},
    records,
  });
  const { systemd, calls } = recordingSystemd([], [], []);
  const lines: string[] = [];
  await recoverReleaseMemoryPause({
    records,
    systemd,
    report: (line) => lines.push(line),
    owner: async () => 'gone',
  });
  expect(calls).toEqual([]);
  expect(lines.join('\n')).toContain('stand-backend.service left systemd while paused');
  expect(await pauseRecordFiles(records)).toEqual([]);
  expect(await contextRecordFiles(records)).toEqual([]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'left-down',
      interrupted: true,
      detail: 'left-systemd',
      stands: [{ name: 'stand-backend.service', reason: 'dev backend' }],
    },
  ]);
  await restoreReleaseMemory();
});

test('a release that pauses nothing writes nothing', async () => {
  const { systemd, calls } = recordingSystemd([]);
  const records = path.join(await tempRoot('release-memory-none-'), 'pauses');
  expect(await pauseForRelease({ memory, systemd, report: () => {}, records })).toEqual(
    [],
  );
  expect(await readdir(records).catch(() => 'none')).toBe('none');
  await restoreReleaseMemory();
  expect(calls).toEqual([]);
});

test('a machine without the file lets a release pause nothing; a malformed or legacy pausePm2 file is refused', async () => {
  const root = await tempRoot('release-memory-');
  expect(readReleaseMemory(root)).toBeNull();
  await writeFile(
    path.join(root, 'release-memory.json'),
    JSON.stringify({
      schema: 'release-memory/v1',
      pauseSystemd: [{ unit: 'x.service' }],
    }),
  );
  expect(() => readReleaseMemory(root)).toThrow('release-memory-unreadable');

  await writeFile(
    path.join(root, 'release-memory.json'),
    JSON.stringify({
      schema: 'release-memory/v1',
      pausePm2: [{ name: 'legacy-stand', reason: 'removed supervisor' }],
    }),
  );
  expect(() => readReleaseMemory(root)).toThrow('release-memory-unreadable');
});

test('a returned stand systemd gave up on is started once more, and named when it falls again', async () => {
  const records = path.join(await tempRoot('release-memory-fallen-'), 'pauses');
  await pauseForRelease({
    memory,
    systemd: recordingSystemd(['stand-frontend.service', 'stand-backend.service'])
      .systemd,
    report: () => {},
    records,
  });
  await restoreReleaseMemory();
  const lines: string[] = [];
  const settle = (systemd: SystemdStandControl, afterMs: number) =>
    recoverReleaseMemoryPause({
      records,
      systemd,
      report: (line) => lines.push(line),
      /* The pausing process is this test and runs: a returned record is judged whoever wrote it. */
      owner: async () => 'running',
      now: () => Date.now() + afterMs,
    });
  /* Too soon to judge, and a systemd that cannot be read, leave the record for the next reader. */
  const fell = recordingSystemd([], ['stand-frontend.service']);
  expect(await settle(fell.systemd, RETURN_SETTLE_MS - 5_000)).toEqual([]);
  expect(await settle(recordingSystemd([], null).systemd, RETURN_SETTLE_MS)).toEqual([]);
  expect(fell.calls).toEqual([]);
  expect(await returnedStands(records)).toEqual([
    ['stand-frontend.service', 'stand-backend.service'],
  ]);

  expect(await settle(fell.systemd, RETURN_SETTLE_MS)).toEqual([
    'stand-frontend.service',
  ]);
  expect(fell.calls).toEqual(['start stand-frontend.service']);
  expect(lines.at(-1)).toContain('started stand-frontend.service once more');
  /* The second start is judged after its own settling time, not the first return's. */
  expect(await settle(fell.systemd, RETURN_SETTLE_MS)).toEqual([]);
  expect(await returnedStands(records)).toEqual([['stand-frontend.service']]);

  expect(await settle(fell.systemd, 2 * RETURN_SETTLE_MS)).toEqual([]);
  expect(fell.calls).toEqual(['start stand-frontend.service']);
  expect(lines.at(-1)).toContain('stand-frontend.service left down');
  expect(await pauseRecordFiles(records)).toEqual([]);
  expect(await contextRecordFiles(records)).toEqual([]);
  expect(
    (await readPauseHistory(records)).map((entry) => ({
      outcome: entry.outcome,
      interrupted: entry.interrupted,
      detail: entry.detail,
      stands: entry.stands.map((stand) => stand.name),
    })),
  ).toEqual([
    {
      outcome: 'left-down',
      interrupted: false,
      detail: 'fell-again-after-retry',
      stands: ['stand-frontend.service'],
    },
    {
      outcome: 'started-again',
      interrupted: false,
      detail: null,
      stands: ['stand-frontend.service'],
    },
    {
      outcome: 'returned',
      interrupted: false,
      detail: null,
      stands: ['stand-frontend.service', 'stand-backend.service'],
    },
  ]);
});

test('a legacy pause record without systemd standKinds is refused cleanly on read', async () => {
  const records = path.join(await tempRoot('release-memory-legacy-pause-'), 'pauses');
  await mkdir(records, { recursive: true });
  const own = await observeProcessInstance(process.pid);
  expect(own.state).toBe('observed');
  if (own.state !== 'observed') return;
  const legacyFile = path.join(records, '77777.json');
  await writeFile(
    legacyFile,
    JSON.stringify({
      schema: 'release-memory-pause/v1',
      pid: 77_777,
      process: own.instance,
      stands: ['legacy-stand'],
      pausedAt: '2026-12-03T05:00:00.000Z',
    }),
  );
  await expect(readReleaseMemoryPauseOrNull(legacyFile)).rejects.toThrow(
    'pause record from a previous version holds stands this version does not control: legacy-stand',
  );
});

test('returned stands are judged aloud, never under a running release, and a refused start does not stop the next release', async () => {
  const records = path.join(await tempRoot('release-memory-judged-'), 'pauses');
  await pauseForRelease({
    memory,
    systemd: recordingSystemd(['stand-frontend.service']).systemd,
    report: () => {},
    records,
  });
  await restoreReleaseMemory();
  const [returned] = await pauseRecordFiles(records);
  const lines: string[] = [];
  const fell = recordingSystemd([], ['stand-frontend.service']);
  const settle = (
    systemd: SystemdStandControl,
    afterMs: number,
    owner: PausingProcess = 'gone',
  ) =>
    recoverReleaseMemoryPause({
      records,
      systemd,
      report: (line) => lines.push(line),
      owner: async () => owner,
      now: () => Date.now() + afterMs,
    });

  /* A record nobody has judged is said, not passed over as a stand that is up. */
  await settle(fell.systemd, 0);
  expect(lines.at(-1)).toContain('stand-frontend.service returned at');
  expect(lines.at(-1)).toContain('not judged yet');
  await settle(recordingSystemd([], null).systemd, RETURN_SETTLE_MS);
  expect(lines.at(-1)).toContain(
    'systemd cannot be read to judge them; the record is kept',
  );

  /* Another release holds stands paused: the fallen stand is not started under its gates. */
  const other = path.join(records, '999999.json');
  const pausedNow = JSON.parse(
    await readFile(path.join(records, returned ?? ''), 'utf8'),
  );
  await writeFile(
    other,
    JSON.stringify({
      ...pausedNow,
      pid: 999_999,
      stands: ['stand-backend.service'],
      standKinds: { 'stand-backend.service': 'systemd' },
      returnedAt: undefined,
    }),
  );
  expect(await settle(fell.systemd, RETURN_SETTLE_MS, 'running')).toEqual([]);
  expect(fell.calls).toEqual([]);
  expect(lines.at(-1)).toContain(
    'are not judged while another release holds stands paused',
  );
  await rm(other);

  /* Systemd refuses the start: the stand is named, and the record does not stay to fail every release after. */
  const refusing: SystemdStandControl = {
    ...fell.systemd,
    start: async () => {
      throw new Error('systemctl start stand-frontend.service exited 1');
    },
  };
  expect(await settle(refusing, RETURN_SETTLE_MS)).toEqual([]);
  expect(lines.at(-1)).toContain('stand-frontend.service left down');
  expect(lines.at(-1)).toContain('systemd refused to start them once more');
  expect(await pauseRecordFiles(records)).toEqual([]);
  expect(await contextRecordFiles(records)).toEqual([]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'left-down',
      interrupted: false,
      detail: 'retry-start-failed: systemctl start stand-frontend.service exited 1',
      stands: [{ name: 'stand-frontend.service', reason: 'dev frontend holds 2.3 GB' }],
    },
    {
      outcome: 'returned',
      interrupted: false,
      detail: null,
      stands: [{ name: 'stand-frontend.service', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
  expect(await settle(refusing, RETURN_SETTLE_MS)).toEqual([]);
});

test('returned stands that stayed up cost nothing: the record goes and nothing is said', async () => {
  const records = path.join(await tempRoot('release-memory-stayed-'), 'pauses');
  await pauseForRelease({
    memory,
    systemd: recordingSystemd(['stand-frontend.service']).systemd,
    report: () => {},
    records,
  });
  await restoreReleaseMemory();
  const up = recordingSystemd(['stand-frontend.service']);
  const lines: string[] = [];
  expect(
    await recoverReleaseMemoryPause({
      records,
      systemd: up.systemd,
      report: (line) => lines.push(line),
      now: () => Date.now() + RETURN_SETTLE_MS,
    }),
  ).toEqual([]);
  expect([
    up.calls,
    lines,
    await pauseRecordFiles(records),
    await contextRecordFiles(records),
  ]).toEqual([[], [], [], []]);
  /* Settling a returned stand that stayed up appends no duplicate history row. */
  expect(await readPauseHistory(records)).toHaveLength(1);
});

test('a stand already running again is not restarted by the return', async () => {
  const records = path.join(await tempRoot('release-memory-running-'), 'pauses');
  await pauseForRelease({
    memory,
    systemd: recordingSystemd(['stand-frontend.service', 'stand-backend.service'])
      .systemd,
    report: () => {},
    records,
  });
  const next = recordingSystemd(['stand-frontend.service']);
  expect(
    await recoverReleaseMemoryPause({
      records,
      systemd: next.systemd,
      report: () => {},
      owner: async () => 'gone',
    }),
  ).toEqual(['stand-backend.service']);
  expect(next.calls).toEqual(['start stand-backend.service']);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'returned',
      interrupted: true,
      detail: 'recovered-after-owner-exit',
      stands: [{ name: 'stand-backend.service', reason: 'dev backend' }],
    },
    {
      outcome: 'started-externally',
      interrupted: true,
      detail: null,
      stands: [{ name: 'stand-frontend.service', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
  await restoreReleaseMemory();
});

test('the stands are asked all at once, and a stand that refuses is reported after the others have ended', async () => {
  const seen: string[] = [];
  const allAsked = Promise.withResolvers<void>();
  const names = ['stand-a.service', 'stand-b.service', 'stand-c.service'];
  await eachStandAtOnce(names, async (name) => {
    seen.push(`asked ${name}`);
    if (seen.length === names.length) allAsked.resolve();
    /* One after another would never ask the last, and this would not end. */
    await allAsked.promise;
    seen.push(`ended ${name}`);
  });
  expect(seen.slice(0, 3)).toEqual([
    'asked stand-a.service',
    'asked stand-b.service',
    'asked stand-c.service',
  ]);

  const ended: string[] = [];
  const refused = Promise.withResolvers<void>();
  await expect(
    eachStandAtOnce(names, async (name) => {
      if (name === 'stand-a.service') {
        refused.resolve();
        throw new Error('systemctl stop stand-a.service exited 1');
      }
      await refused.promise;
      ended.push(name);
    }),
  ).rejects.toThrow('systemctl stop stand-a.service exited 1');
  expect(ended).toEqual(['stand-b.service', 'stand-c.service']);
});

test('a list that parted from systemd names the stands on each side, and one that matches says nothing', async () => {
  const probe = (units: string[] | null) =>
    systemdDriftProbe(recordingSystemd([], [], units).systemd);
  expect(
    await releaseMemoryListDrift(
      memory,
      probe(['stand-frontend.service', 'stand-backend.service']),
    ),
  ).toBeNull();
  /* Systemd that cannot be read is not a list that is behind. */
  expect(await releaseMemoryListDrift(memory, probe(null))).toBeNull();
  const drift = await releaseMemoryListDrift(
    memory,
    probe(['stand-backend.service', 'stand-worker.service', 'stand-api.service']),
  );
  expect(drift?.absent).toEqual(['stand-frontend.service']);
  expect(drift?.unlisted).toEqual(['stand-worker.service', 'stand-api.service']);
  expect(drift?.said).toBe(
    'release-memory.json names stand-frontend.service, which systemd does not have loaded; systemd slice dev-stands.slice holds stand-worker.service, stand-api.service, which release-memory.json does not name and no release pauses',
  );
  expect(
    (await releaseMemoryListDrift(memory, probe(['stand-backend.service'])))?.said,
  ).toBe(
    'release-memory.json names stand-frontend.service, which systemd does not have loaded',
  );
});

test('a stand the machine keeps through a release is neither paused nor named as the list falling behind', async () => {
  const probe = (units: string[]) =>
    systemdDriftProbe(recordingSystemd([], [], units).systemd);
  const keeping: ReleaseMemory = {
    ...memory,
    keepSystemd: [
      {
        unit: 'stand-voice.service',
        reason: 'the owner works with it; it is small',
      },
    ],
  };
  expect(
    await releaseMemoryListDrift(
      keeping,
      probe(['stand-frontend.service', 'stand-backend.service', 'stand-voice.service']),
    ),
  ).toBeNull();
  /* The same stand left out of both lists is what the drift line exists to find. */
  expect(
    (
      await releaseMemoryListDrift(
        memory,
        probe(['stand-frontend.service', 'stand-backend.service', 'stand-voice.service']),
      )
    )?.unlisted,
  ).toEqual(['stand-voice.service']);
  /* A kept stand systemd no longer holds is behind like a paused one. */
  expect(
    (
      await releaseMemoryListDrift(
        keeping,
        probe(['stand-frontend.service', 'stand-backend.service']),
      )
    )?.absent,
  ).toEqual(['stand-voice.service']);
});

test('a stand both paused and kept is refused when the file is read', async () => {
  const root = await tempRoot('release-memory-keep-');
  await writeFile(
    path.join(root, 'release-memory.json'),
    JSON.stringify({
      schema: 'release-memory/v1',
      pauseSystemd: [{ unit: 'stand-voice.service', reason: 'dev stand' }],
      keepSystemd: [{ unit: 'stand-voice.service', reason: 'the owner works with it' }],
    }),
  );
  expect(() => readReleaseMemory(root)).toThrow(
    'keepSystemd.0.unit: stand-voice.service is both paused and kept; a stand is in one list',
  );
});

test('a stand started manually during a pause is not restarted by runRestore and clears immediately when all are online', async () => {
  const records = path.join(await tempRoot('release-memory-manual-all-'), 'pauses');
  const mock = recordingSystemd(['stand-frontend.service', 'stand-backend.service']);
  const lines: string[] = [];
  const session = await pauseStandsForRun({
    memory,
    systemd: mock.systemd,
    report: (line) => lines.push(line),
    records,
    runContext: {
      admissionId: '11111111-1111-4111-8111-111111111111',
      label: 'gate-run',
      project: 'demo-app',
      kind: 'gate',
    },
  });
  expect(session.paused).toEqual(['stand-frontend.service', 'stand-backend.service']);
  expect(mock.calls).toEqual(['stop stand-frontend.service,stand-backend.service']);
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* Operator starts both stands manually before the run ends. */
  mock.running.add('stand-frontend.service');
  mock.running.add('stand-backend.service');

  await session.restore();
  expect(mock.calls).toEqual(['stop stand-frontend.service,stand-backend.service']);
  expect(lines).toContain(
    '→ release memory: stand-frontend.service, stand-backend.service already online before return; left running',
  );
  /* Nothing left to wait 30s to settle: both record and context sidecar are removed immediately. */
  expect(await pauseRecordFiles(records)).toEqual([]);
  expect(await contextRecordFiles(records)).toEqual([]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      pid: process.pid,
      admissionId: '11111111-1111-4111-8111-111111111111',
      label: 'gate-run',
      project: 'demo-app',
      kind: 'gate',
      interrupted: false,
      outcome: 'started-externally',
      detail: null,
      stands: [
        { name: 'stand-frontend.service', reason: 'dev frontend holds 2.3 GB' },
        { name: 'stand-backend.service', reason: 'dev backend' },
      ],
    },
  ]);
});

test('when one stand is started manually during a pause, only the remaining stand is restarted and tracked for settling', async () => {
  const records = path.join(await tempRoot('release-memory-manual-partial-'), 'pauses');
  const mock = recordingSystemd(['stand-frontend.service', 'stand-backend.service']);
  const lines: string[] = [];
  const session = await pauseStandsForRun({
    memory,
    systemd: mock.systemd,
    report: (line) => lines.push(line),
    records,
  });

  mock.running.add('stand-frontend.service');
  await session.restore();

  expect(mock.calls).toEqual([
    'stop stand-frontend.service,stand-backend.service',
    'start stand-backend.service',
  ]);
  expect(lines).toContain('→ release memory: started stand-backend.service again');
  expect(lines).toContain(
    '→ release memory: stand-frontend.service already online before return; left running',
  );
  expect(await returnedStands(records)).toEqual([['stand-backend.service']]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'returned',
      interrupted: false,
      stands: [{ name: 'stand-backend.service', reason: 'dev backend' }],
    },
    {
      outcome: 'started-externally',
      interrupted: false,
      stands: [{ name: 'stand-frontend.service', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
});

test('recoverReleaseMemoryPause preserves in-flight context sidecars and sweeps only those whose process is gone', async () => {
  const records = path.join(await tempRoot('release-memory-sweep-ctx-'), 'pauses');
  const mock = recordingSystemd(['stand-frontend.service']);
  const session = await pauseStandsForRun({
    memory,
    systemd: mock.systemd,
    report: () => {},
    records,
  });
  await rm(path.join(records, `${process.pid}.json`), { force: true });
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* While the writer is still running (e.g. between writePauseContext and writePause), keep the sidecar. */
  await recoverReleaseMemoryPause({
    records,
    systemd: mock.systemd,
    report: () => {},
    owner: async () => 'running',
  });
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* When process liveness is unknown, keep the sidecar rather than risking a race. */
  await recoverReleaseMemoryPause({
    records,
    systemd: mock.systemd,
    report: () => {},
    owner: async () => 'unknown',
  });
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* Once the writer process is gone, sweep removes the orphaned sidecar. */
  await recoverReleaseMemoryPause({
    records,
    systemd: mock.systemd,
    report: () => {},
    owner: async () => 'gone',
  });
  expect(await contextRecordFiles(records)).toEqual([]);
  await session.restore();
});

test('pause records, context sidecars, and history keep exact group-readable modes under restrictive umask', async () => {
  const records = path.join(await tempRoot('release-memory-modes-'), 'pauses');
  const standPauseUrl = new URL(
    '../packages/sdk/release/src/node/memory/stand-pause.ts',
    import.meta.url,
  ).href;
  const script = `
    import { pauseStandsForRun } from ${JSON.stringify(standPauseUrl)};
    const running = new Set(['stand-frontend.service']);
    const systemd = {
      online: async (units) => units.filter((u) => running.has(u)),
      fallen: async () => [],
      held: async () => ['stand-frontend.service'],
      stop: async (units) => { for (const u of units) running.delete(u); },
      start: async (units) => { for (const u of units) running.add(u); },
      sliceServices: async () => ['stand-frontend.service'],
    };
    const session = await pauseStandsForRun({
      memory: {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'stand-frontend.service', reason: 'holds memory' }],
      },
      systemd,
      report: () => {},
      records: ${JSON.stringify(records)},
      runContext: {
        admissionId: '22222222-2222-4222-8222-222222222222',
        label: 'umask-check',
        project: 'demo-app',
        kind: 'test',
      },
    });
    await session.restore();
    console.log(String(process.pid));
  `;
  const run = await runProcess(
    ['sh', '-c', 'umask 077 && exec "$1" -e "$2"', '--', process.execPath, script],
    process.cwd(),
    { timeoutMs: 30_000 },
  );
  expect(run.exitCode).toBe(0);
  const childPid = Number(run.stdout.trim());
  expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

  const expectedDirMode = process.platform === 'linux' ? 0o2770 : 0o750;
  const modeBits = (mode: number) => mode & 0o7777;
  expect(modeBits((await stat(records)).mode)).toBe(expectedDirMode);
  expect(modeBits((await stat(path.join(records, PAUSE_CONTEXT_DIRECTORY))).mode)).toBe(
    expectedDirMode,
  );
  expect(modeBits((await stat(path.join(records, `${childPid}.json`))).mode)).toBe(0o640);
  expect(
    modeBits(
      (await stat(path.join(records, PAUSE_CONTEXT_DIRECTORY, `${childPid}.json`))).mode,
    ),
  ).toBe(0o640);
  expect(modeBits((await stat(path.join(records, 'history.jsonl'))).mode)).toBe(0o640);
});

test('readReleaseMemoryPauseOrNull returns null on missing files and rejects non-regular or corrupt records', async () => {
  const records = path.join(await tempRoot('release-memory-read-pause-'), 'pauses');
  await mkdir(records, { recursive: true });
  expect(await readReleaseMemoryPauseOrNull(path.join(records, '99999.json'))).toBeNull();

  const corruptFile = path.join(records, '10001.json');
  await writeFile(corruptFile, '{not-json');
  await expect(readReleaseMemoryPauseOrNull(corruptFile)).rejects.toThrow(
    PauseRecordReadError,
  );
  try {
    await readReleaseMemoryPauseOrNull(corruptFile);
  } catch (error) {
    expect(error).toBeInstanceOf(PauseRecordReadError);
    if (error instanceof PauseRecordReadError) {
      expect(error.reason).toBe('record-invalid');
    }
  }

  const directoryEntry = path.join(records, '10002.json');
  await mkdir(directoryEntry);
  try {
    await readReleaseMemoryPauseOrNull(directoryEntry);
    throw new Error('expected non-regular pause record to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(PauseRecordReadError);
    if (error instanceof PauseRecordReadError) {
      expect(error.reason).toBe('record-invalid');
    }
  }
});

test('recoverReleaseMemoryPause skips a pause record that vanishes concurrently between readdir and read', async () => {
  const records = path.join(await tempRoot('release-memory-race-enoent-'), 'pauses');
  await mkdir(records, { recursive: true });
  const own = await observeProcessInstance(process.pid);
  expect(own.state).toBe('observed');
  if (own.state !== 'observed') return;

  const pausedAt = '2026-12-03T05:00:00.000Z';
  await writePause(path.join(records, '10001.json'), {
    schema: 'release-memory-pause/v1',
    pid: 10_001,
    process: own.instance,
    stands: ['stand-frontend.service'],
    standKinds: { 'stand-frontend.service': 'systemd' },
    pausedAt,
  });
  await writePause(path.join(records, '10002.json'), {
    schema: 'release-memory-pause/v1',
    pid: 10_002,
    process: own.instance,
    stands: ['stand-backend.service'],
    standKinds: { 'stand-backend.service': 'systemd' },
    pausedAt,
  });

  const next = recordingSystemd([]);
  const recovered = await recoverReleaseMemoryPause({
    records,
    systemd: next.systemd,
    report: () => {},
    owner: async (pid) => {
      if (pid === 10_001) {
        /* Simulate a concurrent reader settling and unlinking 10002.json after readdir listed it. */
        await rm(path.join(records, '10002.json'), { force: true });
      }
      return 'gone';
    },
  });

  expect(recovered).toEqual(['stand-frontend.service']);
  expect(next.calls).toEqual(['start stand-frontend.service']);
  expect(await pauseRecordFiles(records)).toEqual([]);
});

test('corrupt history.jsonl never blocks runRestore, recoverReleaseMemoryPause, or settleReturnedStands', async () => {
  /* 1. runRestore completes and reports history failure on corrupt history.jsonl. */
  const restoreRecords = path.join(
    await tempRoot('release-memory-bad-hist-restore-'),
    'pauses',
  );
  const restoreSystemd = recordingSystemd(['stand-frontend.service']);
  const restoreLines: string[] = [];
  const session = await pauseStandsForRun({
    memory,
    systemd: restoreSystemd.systemd,
    report: (line) => restoreLines.push(line),
    records: restoreRecords,
  });
  await writeFile(path.join(restoreRecords, 'history.jsonl'), '{corrupt-line\n');
  await session.restore();
  expect(restoreSystemd.calls).toEqual([
    'stop stand-frontend.service',
    'start stand-frontend.service',
  ]);
  expect(await returnedStands(restoreRecords)).toEqual([['stand-frontend.service']]);
  expect(
    restoreLines.some((line) => line.includes('could not update pause history')),
  ).toBe(true);

  /* 1b. runRestore with all stands already online removes both record and context despite corrupt history.jsonl. */
  const manualRecords = path.join(
    await tempRoot('release-memory-bad-hist-manual-'),
    'pauses',
  );
  const manualSystemd = recordingSystemd(['stand-frontend.service']);
  const manualLines: string[] = [];
  const manualSession = await pauseStandsForRun({
    memory,
    systemd: manualSystemd.systemd,
    report: (line) => manualLines.push(line),
    records: manualRecords,
  });
  manualSystemd.running.add('stand-frontend.service');
  await writeFile(path.join(manualRecords, 'history.jsonl'), '{corrupt-line\n');
  await manualSession.restore();
  expect(await pauseRecordFiles(manualRecords)).toEqual([]);
  expect(await contextRecordFiles(manualRecords)).toEqual([]);
  expect(
    manualLines.some((line) => line.includes('could not update pause history')),
  ).toBe(true);

  /* 2. recoverReleaseMemoryPause recovers orphaned stands and clears files despite corrupt history.jsonl. */
  const recoverRecords = path.join(
    await tempRoot('release-memory-bad-hist-recover-'),
    'pauses',
  );
  const pausedSystemd = recordingSystemd(['stand-frontend.service']);
  const orphanSession = await pauseStandsForRun({
    memory,
    systemd: pausedSystemd.systemd,
    report: () => {},
    records: recoverRecords,
  });
  await writeFile(path.join(recoverRecords, 'history.jsonl'), '{corrupt-line\n');
  const recoverSystemd = recordingSystemd([]);
  const recoverLines: string[] = [];
  expect(
    await recoverReleaseMemoryPause({
      records: recoverRecords,
      systemd: recoverSystemd.systemd,
      report: (line) => recoverLines.push(line),
      owner: async () => 'gone',
    }),
  ).toEqual(['stand-frontend.service']);
  expect(await pauseRecordFiles(recoverRecords)).toEqual([]);
  expect(await contextRecordFiles(recoverRecords)).toEqual([]);
  expect(
    recoverLines.some((line) => line.includes('could not update pause history')),
  ).toBe(true);
  await orphanSession.restore();

  /* 3. settleReturnedStands retries and eventually removes record + context despite corrupt history.jsonl. */
  const settleRecords = path.join(
    await tempRoot('release-memory-bad-hist-settle-'),
    'pauses',
  );
  const settleStartSystemd = recordingSystemd(['stand-frontend.service']);
  const settleSession = await pauseStandsForRun({
    memory,
    systemd: settleStartSystemd.systemd,
    report: () => {},
    records: settleRecords,
  });
  await settleSession.restore();
  await writeFile(path.join(settleRecords, 'history.jsonl'), '{corrupt-line\n');

  const fell = recordingSystemd([], ['stand-frontend.service']);
  const settleLines: string[] = [];
  expect(
    await recoverReleaseMemoryPause({
      records: settleRecords,
      systemd: fell.systemd,
      report: (line) => settleLines.push(line),
      owner: async () => 'gone',
      now: () => Date.now() + RETURN_SETTLE_MS,
    }),
  ).toEqual(['stand-frontend.service']);
  expect(fell.calls).toEqual(['start stand-frontend.service']);
  expect(await returnedStands(settleRecords)).toEqual([['stand-frontend.service']]);
  expect(
    settleLines.some((line) => line.includes('could not update pause history')),
  ).toBe(true);

  settleLines.length = 0;
  expect(
    await recoverReleaseMemoryPause({
      records: settleRecords,
      systemd: fell.systemd,
      report: (line) => settleLines.push(line),
      owner: async () => 'gone',
      now: () => Date.now() + 2 * RETURN_SETTLE_MS,
    }),
  ).toEqual([]);
  expect(await pauseRecordFiles(settleRecords)).toEqual([]);
  expect(await contextRecordFiles(settleRecords)).toEqual([]);
  expect(
    settleLines.some((line) => line.includes('could not update pause history')),
  ).toBe(true);
});

test('corrupt context sidecar never blocks recoverReleaseMemoryPause or settleReturnedStands', async () => {
  /* Orphaned recovery tolerates corrupt context/<pid>.json. */
  const orphanRecords = path.join(
    await tempRoot('release-memory-bad-ctx-orphan-'),
    'pauses',
  );
  const session = await pauseStandsForRun({
    memory,
    systemd: recordingSystemd(['stand-frontend.service']).systemd,
    report: () => {},
    records: orphanRecords,
  });
  await writeFile(
    path.join(orphanRecords, PAUSE_CONTEXT_DIRECTORY, `${process.pid}.json`),
    '{corrupt-context',
  );
  const recoverSystemd = recordingSystemd([]);
  expect(
    await recoverReleaseMemoryPause({
      records: orphanRecords,
      systemd: recoverSystemd.systemd,
      report: () => {},
      owner: async () => 'gone',
    }),
  ).toEqual(['stand-frontend.service']);
  expect(await pauseRecordFiles(orphanRecords)).toEqual([]);
  expect(await contextRecordFiles(orphanRecords)).toEqual([]);
  expect(await readPauseHistory(orphanRecords)).toMatchObject([
    {
      label: null,
      interrupted: true,
      outcome: 'returned',
      stands: [{ name: 'stand-frontend.service', reason: null }],
    },
  ]);
  await session.restore();

  /* Returned stand settlement tolerates corrupt context/<pid>.json. */
  const settleRecords = path.join(
    await tempRoot('release-memory-bad-ctx-settle-'),
    'pauses',
  );
  const settleSession = await pauseStandsForRun({
    memory,
    systemd: recordingSystemd(['stand-frontend.service']).systemd,
    report: () => {},
    records: settleRecords,
  });
  await settleSession.restore();
  await writeFile(
    path.join(settleRecords, PAUSE_CONTEXT_DIRECTORY, `${process.pid}.json`),
    '{corrupt-context',
  );
  const fell = recordingSystemd([], ['stand-frontend.service']);
  expect(
    await recoverReleaseMemoryPause({
      records: settleRecords,
      systemd: fell.systemd,
      report: () => {},
      owner: async () => 'gone',
      now: () => Date.now() + RETURN_SETTLE_MS,
    }),
  ).toEqual(['stand-frontend.service']);
  expect(fell.calls).toEqual(['start stand-frontend.service']);
  expect(await readPauseHistory(settleRecords)).toMatchObject([
    {
      label: null,
      interrupted: false,
      outcome: 'started-again',
      stands: [{ name: 'stand-frontend.service', reason: null }],
    },
    {
      outcome: 'returned',
    },
  ]);
});

test('pause history prunes entries older than 7 days, caps at 1024 newest entries, and serializes concurrent appends', async () => {
  const makeEntry = (pid: number, endedMs: number): NodeMemoryPauseHistoryEntry => ({
    schema: 'release-memory-pause-history/v1',
    pid,
    admissionId: null,
    label: `run-${pid}`,
    project: 'demo-app',
    kind: 'gate',
    stands: [{ name: 'stand-frontend.service', reason: 'holds memory' }],
    pausedAt: new Date(endedMs - 1_000).toISOString(),
    endedAt: new Date(endedMs).toISOString(),
    interrupted: false,
    outcome: 'returned',
    detail: null,
  });

  const baseMs = Date.parse('2026-12-03T12:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1_000;

  /* 1. 7-day pruning removes entries older than 7 days and keeps recent ones. */
  const pruneRecords = path.join(await tempRoot('release-memory-hist-prune-'), 'pauses');
  await appendPauseHistory(pruneRecords, [makeEntry(1, baseMs - 8 * dayMs)], {
    nowMs: baseMs - 8 * dayMs,
  });
  await appendPauseHistory(pruneRecords, [makeEntry(2, baseMs - dayMs)], {
    nowMs: baseMs,
  });
  const pruned = await readPauseHistory(pruneRecords);
  expect(pruned.map((entry) => entry.pid)).toEqual([2]);

  /* 2. 1,024-entry cap drops oldest entries beyond 1,024. */
  const capRecords = path.join(await tempRoot('release-memory-hist-cap-'), 'pauses');
  const total = 1_030;
  const batch = Array.from({ length: total }, (_, index) =>
    makeEntry(index + 1, baseMs - (total - index) * 1_000),
  );
  await appendPauseHistory(capRecords, batch, { nowMs: baseMs });
  const capped = await readPauseHistory(capRecords);
  expect(capped).toHaveLength(1_024);
  expect(capped[0]?.pid).toBe(1_030);
  expect(capped.at(-1)?.pid).toBe(7);

  /* 3. Concurrent appends under .history.lock preserve every entry with no lost lines or corruption. */
  const concurrentRecords = path.join(
    await tempRoot('release-memory-hist-lock-'),
    'pauses',
  );
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      appendPauseHistory(
        concurrentRecords,
        [makeEntry(200 + index, baseMs - (12 - index) * 1_000)],
        { nowMs: baseMs },
      ),
    ),
  );
  const concurrent = await readPauseHistory(concurrentRecords);
  expect(concurrent).toHaveLength(12);
  expect(concurrent.map((entry) => entry.pid).sort((a, b) => a - b)).toEqual(
    Array.from({ length: 12 }, (_, index) => 200 + index),
  );
});

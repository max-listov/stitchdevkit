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
  eachStandAtOnce,
  fallenAmong,
  type PausingProcess,
  type Pm2Control,
  pauseStandsForRun,
  RETURN_SETTLE_MS,
  readReleaseMemory,
  recoverReleaseMemoryPause,
} from '../packages/sdk/release/src/node/memory/stand-pause.ts';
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

/** PM2 holds a stopped stand as well as a running one: `held` defaults to every stand named here. */
function recordingPm2(
  online: string[],
  fallen: string[] | null = [],
  held: string[] = ['stand-frontend', 'stand-backend', ...online],
) {
  const running = new Set(online);
  const calls: string[] = [];
  const pm2: Pm2Control = {
    online: async (names) => names.filter((name) => running.has(name)),
    fallen: async (names) =>
      fallen === null ? null : names.filter((name) => fallen.includes(name)),
    held: async () => held,
    stop: async (names) => {
      calls.push(`stop ${names.join(',')}`);
      for (const name of names) running.delete(name);
    },
    start: async (names) => {
      calls.push(`start ${names.join(',')}`);
      for (const name of names) running.add(name);
    },
  };
  return { pm2, calls, running };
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
  pausePm2: [
    { name: 'stand-frontend', reason: 'dev frontend holds 2.3 GB' },
    { name: 'stand-backend', reason: 'dev backend' },
  ],
};

test('concurrent signal and finally returns wait for the same stand restoration and receipt removal', async () => {
  const records = path.join(await tempRoot('release-memory-overlap-'), 'pauses');
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const online = new Set(['stand-frontend']);
  let calls = 0;
  await pauseForRelease({
    memory,
    records,
    report: () => {},
    pm2: {
      online: async (names) => names.filter((name) => online.has(name)),
      fallen: async () => [],
      held: async () => ['stand-frontend'],
      stop: async (names) => {
        for (const name of names) online.delete(name);
      },
      start: async (names) => {
        calls += 1;
        for (const name of names) online.add(name);
        started.resolve();
        await finish.promise;
      },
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
  expect(await returnedStands(records)).toEqual([['stand-frontend']]);
});

test('only what runs is paused, and it comes back once when the release ends', async () => {
  const { pm2, calls } = recordingPm2(['stand-frontend']);
  const lines: string[] = [];
  const records = path.join(await tempRoot('release-memory-pause-'), 'pauses');
  const paused = await pauseForRelease({
    memory,
    pm2,
    report: (line) => lines.push(line),
    records,
  });
  const record = path.join(records, `${process.pid}.json`);
  expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({
    schema: 'release-memory-pause/v1',
    pid: process.pid,
    stands: ['stand-frontend'],
  });
  expect(paused).toEqual(['stand-frontend']);
  expect(calls).toEqual(['stop stand-frontend']);
  expect(lines).toContain(
    '→ release memory: paused stand-frontend — dev frontend holds 2.3 GB',
  );
  await restoreReleaseMemory();
  await restoreReleaseMemory();
  expect(calls).toEqual(['stop stand-frontend', 'start stand-frontend']);
  expect(lines).toContain('→ release memory: started stand-frontend again');
  expect(await returnedStands(records)).toEqual([['stand-frontend']]);
});

test('stands a release paused and never returned are started by the next one, and only those', async () => {
  const records = path.join(await tempRoot('release-memory-orphan-'), 'pauses');
  const paused = recordingPm2(['stand-frontend', 'stand-backend']);
  await pauseForRelease({ memory, pm2: paused.pm2, report: () => {}, records });
  /* The process that paused them ended without its return: only its record is left. */
  const next = recordingPm2([]);
  const lines: string[] = [];
  const recover = (owner: PausingProcess) =>
    recoverReleaseMemoryPause({
      records,
      pm2: next.pm2,
      report: (line) => lines.push(line),
      owner: async () => owner,
    });
  expect(await recover('running')).toEqual([]);
  expect(await recover('unknown')).toEqual([]);
  expect(lines.at(-1)).toContain('cannot be told running or gone; left paused');
  expect(next.calls).toEqual([]);
  expect(await recover('gone')).toEqual(['stand-frontend', 'stand-backend']);
  expect(next.calls).toEqual(['start stand-frontend,stand-backend']);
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
    pm2: recordingPm2(['stand-backend']).pm2,
    report: () => {},
    records,
  });
  const failing: Pm2Control = {
    online: async () => [],
    fallen: async () => [],
    held: async () => ['stand-backend'],
    stop: async () => {},
    start: async () => {
      throw new Error('process stand-backend not found');
    },
  };
  await expect(
    recoverReleaseMemoryPause({
      records,
      pm2: failing,
      report: () => {},
      owner: async () => 'gone',
    }),
  ).rejects.toThrow('start them with pm2 and remove');
  await restoreReleaseMemory();
});

/*
 * A PM2 daemon restarted from an old dump while a release held its stands forgot two of them, and
 * `pm2 start <name>` read each name as a script path: the release ended in that failure's stack
 * and said nothing of the stands it did return. A name PM2 no longer holds is named, not started.
 */
test('a stand PM2 forgot while it was paused is named and the rest come back', async () => {
  const records = path.join(await tempRoot('release-memory-gone-'), 'pauses');
  let held = ['stand-frontend', 'stand-backend'];
  const online = new Set(held);
  const started: string[] = [];
  const lines: string[] = [];
  await pauseForRelease({
    memory,
    records,
    report: (line) => lines.push(line),
    pm2: {
      online: async (names) =>
        names.filter((name) => online.has(name) && held.includes(name)),
      fallen: async () => [],
      held: async () => held,
      stop: async (names) => {
        for (const name of names) online.delete(name);
      },
      start: async (names) => {
        started.push(...names);
        for (const name of names) online.add(name);
      },
    },
  });
  held = ['stand-frontend'];
  await restoreReleaseMemory();
  expect(started).toEqual(['stand-frontend']);
  expect(lines).toContain('→ release memory: started stand-frontend again');
  expect(lines).toContain(
    '→ release memory: stand-backend left PM2 while paused (no app of that name is registered now); nothing to start — their owner registers them again',
  );
  expect(await returnedStands(records)).toEqual([['stand-frontend']]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'left-down',
      interrupted: false,
      detail: 'left-pm2',
      stands: [{ name: 'stand-backend', reason: 'dev backend' }],
    },
    {
      outcome: 'returned',
      interrupted: false,
      detail: null,
      stands: [{ name: 'stand-frontend', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
});

test('a release that ended without returning a stand PM2 has since forgotten leaves nothing to start', async () => {
  const records = path.join(await tempRoot('release-memory-gone-orphan-'), 'pauses');
  await pauseForRelease({
    memory,
    pm2: recordingPm2(['stand-backend']).pm2,
    report: () => {},
    records,
  });
  const { pm2, calls } = recordingPm2([], [], []);
  const lines: string[] = [];
  await recoverReleaseMemoryPause({
    records,
    pm2,
    report: (line) => lines.push(line),
    owner: async () => 'gone',
  });
  expect(calls).toEqual([]);
  expect(lines.join('\n')).toContain('stand-backend left PM2 while paused');
  expect(await pauseRecordFiles(records)).toEqual([]);
  expect(await contextRecordFiles(records)).toEqual([]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'left-down',
      interrupted: true,
      detail: 'left-pm2',
      stands: [{ name: 'stand-backend', reason: 'dev backend' }],
    },
  ]);
  await restoreReleaseMemory();
});

test('a release that pauses nothing writes nothing', async () => {
  const { pm2, calls } = recordingPm2([]);
  const records = path.join(await tempRoot('release-memory-none-'), 'pauses');
  expect(await pauseForRelease({ memory, pm2, report: () => {}, records })).toEqual([]);
  expect(await readdir(records).catch(() => 'none')).toBe('none');
  await restoreReleaseMemory();
  expect(calls).toEqual([]);
});

test('a machine without the file lets a release pause nothing; a malformed one is refused', async () => {
  const root = await tempRoot('release-memory-');
  expect(readReleaseMemory(root)).toBeNull();
  await writeFile(
    path.join(root, 'release-memory.json'),
    JSON.stringify({ schema: 'release-memory/v1', pausePm2: [{ name: 'x' }] }),
  );
  expect(() => readReleaseMemory(root)).toThrow('release-memory-unreadable');
});

test('a returned stand PM2 gave up on is started once more, and named when it falls again', async () => {
  const records = path.join(await tempRoot('release-memory-fallen-'), 'pauses');
  await pauseForRelease({
    memory,
    pm2: recordingPm2(['stand-frontend', 'stand-backend']).pm2,
    report: () => {},
    records,
  });
  await restoreReleaseMemory();
  const lines: string[] = [];
  const settle = (pm2: Pm2Control, afterMs: number) =>
    recoverReleaseMemoryPause({
      records,
      pm2,
      report: (line) => lines.push(line),
      /* The pausing process is this test and runs: a returned record is judged whoever wrote it. */
      owner: async () => 'running',
      now: () => Date.now() + afterMs,
    });
  /* Too soon to judge, and a PM2 that cannot be read, leave the record for the next reader. */
  const fell = recordingPm2([], ['stand-frontend']);
  expect(await settle(fell.pm2, RETURN_SETTLE_MS - 5_000)).toEqual([]);
  expect(await settle(recordingPm2([], null).pm2, RETURN_SETTLE_MS)).toEqual([]);
  expect(fell.calls).toEqual([]);
  expect(await returnedStands(records)).toEqual([['stand-frontend', 'stand-backend']]);

  expect(await settle(fell.pm2, RETURN_SETTLE_MS)).toEqual(['stand-frontend']);
  expect(fell.calls).toEqual(['start stand-frontend']);
  expect(lines.at(-1)).toContain('started stand-frontend once more');
  /* The second start is judged after its own settling time, not the first return's. */
  expect(await settle(fell.pm2, RETURN_SETTLE_MS)).toEqual([]);
  expect(await returnedStands(records)).toEqual([['stand-frontend']]);

  expect(await settle(fell.pm2, 2 * RETURN_SETTLE_MS)).toEqual([]);
  expect(fell.calls).toEqual(['start stand-frontend']);
  expect(lines.at(-1)).toContain('stand-frontend left down');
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
      stands: ['stand-frontend'],
    },
    {
      outcome: 'started-again',
      interrupted: false,
      detail: null,
      stands: ['stand-frontend'],
    },
    {
      outcome: 'returned',
      interrupted: false,
      detail: null,
      stands: ['stand-frontend', 'stand-backend'],
    },
  ]);
});

test('a stand is fallen when PM2 holds it and neither runs it nor was asked to stop it', () => {
  const held = (name: string, status?: string) => ({
    name,
    pm2_env: status === undefined ? {} : { status },
  });
  expect(
    fallenAmong(
      ['up', 'starting', 'asked', 'gave-up', 'delayed', 'unstated', 'unknown-to-pm2'],
      [
        held('up', 'online'),
        held('starting', 'launching'),
        held('asked', 'stopped'),
        held('gave-up', 'errored'),
        /* What PM2 shows for an app with a restart delay once it has given up on it. */
        held('delayed', 'waiting restart'),
        held('unstated'),
        held('somebody-else', 'errored'),
      ],
    ),
  ).toEqual(['gave-up', 'delayed', 'unstated']);
});

test('returned stands are judged aloud, never under a running release, and a refused start does not stop the next release', async () => {
  const records = path.join(await tempRoot('release-memory-judged-'), 'pauses');
  await pauseForRelease({
    memory,
    pm2: recordingPm2(['stand-frontend']).pm2,
    report: () => {},
    records,
  });
  await restoreReleaseMemory();
  const [returned] = await pauseRecordFiles(records);
  const lines: string[] = [];
  const fell = recordingPm2([], ['stand-frontend']);
  const settle = (pm2: Pm2Control, afterMs: number, owner: PausingProcess = 'gone') =>
    recoverReleaseMemoryPause({
      records,
      pm2,
      report: (line) => lines.push(line),
      owner: async () => owner,
      now: () => Date.now() + afterMs,
    });

  /* A record nobody has judged is said, not passed over as a stand that is up. */
  await settle(fell.pm2, 0);
  expect(lines.at(-1)).toContain('stand-frontend returned at');
  expect(lines.at(-1)).toContain('not judged yet');
  await settle(recordingPm2([], null).pm2, RETURN_SETTLE_MS);
  expect(lines.at(-1)).toContain('PM2 cannot be read to judge them; the record is kept');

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
      stands: ['stand-backend'],
      returnedAt: undefined,
    }),
  );
  expect(await settle(fell.pm2, RETURN_SETTLE_MS, 'running')).toEqual([]);
  expect(fell.calls).toEqual([]);
  expect(lines.at(-1)).toContain(
    'are not judged while another release holds stands paused',
  );
  await rm(other);

  /* PM2 refuses the start: the stand is named, and the record does not stay to fail every release after. */
  const refusing: Pm2Control = {
    ...fell.pm2,
    start: async () => {
      throw new Error('pm2 start stand-frontend exited 1');
    },
  };
  expect(await settle(refusing, RETURN_SETTLE_MS)).toEqual([]);
  expect(lines.at(-1)).toContain('stand-frontend left down');
  expect(lines.at(-1)).toContain('PM2 refused to start them once more');
  expect(await pauseRecordFiles(records)).toEqual([]);
  expect(await contextRecordFiles(records)).toEqual([]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'left-down',
      interrupted: false,
      detail: 'retry-start-failed: pm2 start stand-frontend exited 1',
      stands: [{ name: 'stand-frontend', reason: 'dev frontend holds 2.3 GB' }],
    },
    {
      outcome: 'returned',
      interrupted: false,
      detail: null,
      stands: [{ name: 'stand-frontend', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
  expect(await settle(refusing, RETURN_SETTLE_MS)).toEqual([]);
});

test('returned stands that stayed up cost nothing: the record goes and nothing is said', async () => {
  const records = path.join(await tempRoot('release-memory-stayed-'), 'pauses');
  await pauseForRelease({
    memory,
    pm2: recordingPm2(['stand-frontend']).pm2,
    report: () => {},
    records,
  });
  await restoreReleaseMemory();
  const up = recordingPm2(['stand-frontend']);
  const lines: string[] = [];
  expect(
    await recoverReleaseMemoryPause({
      records,
      pm2: up.pm2,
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
    pm2: recordingPm2(['stand-frontend', 'stand-backend']).pm2,
    report: () => {},
    records,
  });
  const next = recordingPm2(['stand-frontend']);
  expect(
    await recoverReleaseMemoryPause({
      records,
      pm2: next.pm2,
      report: () => {},
      owner: async () => 'gone',
    }),
  ).toEqual(['stand-backend']);
  expect(next.calls).toEqual(['start stand-backend']);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'returned',
      interrupted: true,
      detail: 'recovered-after-owner-exit',
      stands: [{ name: 'stand-backend', reason: 'dev backend' }],
    },
    {
      outcome: 'started-externally',
      interrupted: true,
      detail: null,
      stands: [{ name: 'stand-frontend', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
  await restoreReleaseMemory();
});

test('the stands are asked all at once, and a stand that refuses is reported after the others have ended', async () => {
  const seen: string[] = [];
  const allAsked = Promise.withResolvers<void>();
  const names = ['stand-a', 'stand-b', 'stand-c'];
  await eachStandAtOnce(names, async (name) => {
    seen.push(`asked ${name}`);
    if (seen.length === names.length) allAsked.resolve();
    /* One after another would never ask the last, and this would not end. */
    await allAsked.promise;
    seen.push(`ended ${name}`);
  });
  expect(seen.slice(0, 3)).toEqual(['asked stand-a', 'asked stand-b', 'asked stand-c']);

  const ended: string[] = [];
  const refused = Promise.withResolvers<void>();
  await expect(
    eachStandAtOnce(names, async (name) => {
      if (name === 'stand-a') {
        refused.resolve();
        throw new Error('pm2 stop stand-a exited 1');
      }
      await refused.promise;
      ended.push(name);
    }),
  ).rejects.toThrow('pm2 stop stand-a exited 1');
  expect(ended).toEqual(['stand-b', 'stand-c']);
});

test('a list that parted from PM2 names the stands on each side, and one that matches says nothing', async () => {
  const held = (names: string[] | null) => ({ held: async () => names });
  expect(
    await releaseMemoryListDrift(memory, held(['stand-frontend', 'stand-backend'])),
  ).toBeNull();
  /* PM2 that cannot be read is not a list that is behind. */
  expect(await releaseMemoryListDrift(memory, held(null))).toBeNull();
  const drift = await releaseMemoryListDrift(
    memory,
    held(['stand-backend', 'stand-worker', 'stand-api']),
  );
  expect(drift?.absent).toEqual(['stand-frontend']);
  expect(drift?.unlisted).toEqual(['stand-worker', 'stand-api']);
  expect(drift?.said).toBe(
    'release-memory.json names stand-frontend, which PM2 does not hold; PM2 holds stand-worker, stand-api, which release-memory.json does not name and no release pauses',
  );
  expect((await releaseMemoryListDrift(memory, held(['stand-backend'])))?.said).toBe(
    'release-memory.json names stand-frontend, which PM2 does not hold',
  );
});

test('a stand the machine keeps through a release is neither paused nor named as the list falling behind', async () => {
  const held = (names: string[]) => ({ held: async () => names });
  const keeping: ReleaseMemory = {
    ...memory,
    keepPm2: [{ name: 'stand-voice', reason: 'the owner works with it; it is small' }],
  };
  expect(
    await releaseMemoryListDrift(
      keeping,
      held(['stand-frontend', 'stand-backend', 'stand-voice']),
    ),
  ).toBeNull();
  /* The same stand left out of both lists is what the drift line exists to find. */
  expect(
    (
      await releaseMemoryListDrift(
        memory,
        held(['stand-frontend', 'stand-backend', 'stand-voice']),
      )
    )?.unlisted,
  ).toEqual(['stand-voice']);
  /* A kept stand PM2 no longer holds is behind like a paused one. */
  expect(
    (await releaseMemoryListDrift(keeping, held(['stand-frontend', 'stand-backend'])))
      ?.absent,
  ).toEqual(['stand-voice']);
});

test('a stand both paused and kept is refused when the file is read', async () => {
  const root = await tempRoot('release-memory-keep-');
  await writeFile(
    path.join(root, 'release-memory.json'),
    JSON.stringify({
      schema: 'release-memory/v1',
      pausePm2: [{ name: 'stand-voice', reason: 'dev stand' }],
      keepPm2: [{ name: 'stand-voice', reason: 'the owner works with it' }],
    }),
  );
  expect(() => readReleaseMemory(root)).toThrow(
    'keepPm2.0.name: stand-voice is both paused and kept; a stand is in one list',
  );
});

test('a stand started manually during a pause is not restarted by runRestore and clears immediately when all are online', async () => {
  const records = path.join(await tempRoot('release-memory-manual-all-'), 'pauses');
  const mock = recordingPm2(['stand-frontend', 'stand-backend']);
  const lines: string[] = [];
  const session = await pauseStandsForRun({
    memory,
    pm2: mock.pm2,
    report: (line) => lines.push(line),
    records,
    runContext: {
      admissionId: '11111111-1111-4111-8111-111111111111',
      label: 'gate-run',
      project: 'demo-app',
      kind: 'gate',
    },
  });
  expect(session.paused).toEqual(['stand-frontend', 'stand-backend']);
  expect(mock.calls).toEqual(['stop stand-frontend,stand-backend']);
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* Operator starts both stands manually before the run ends. */
  mock.running.add('stand-frontend');
  mock.running.add('stand-backend');

  await session.restore();
  expect(mock.calls).toEqual(['stop stand-frontend,stand-backend']);
  expect(lines).toContain(
    '→ release memory: stand-frontend, stand-backend already online before return; left running',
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
        { name: 'stand-frontend', reason: 'dev frontend holds 2.3 GB' },
        { name: 'stand-backend', reason: 'dev backend' },
      ],
    },
  ]);
});

test('when one stand is started manually during a pause, only the remaining stand is restarted and tracked for settling', async () => {
  const records = path.join(await tempRoot('release-memory-manual-partial-'), 'pauses');
  const mock = recordingPm2(['stand-frontend', 'stand-backend']);
  const lines: string[] = [];
  const session = await pauseStandsForRun({
    memory,
    pm2: mock.pm2,
    report: (line) => lines.push(line),
    records,
  });

  mock.running.add('stand-frontend');
  await session.restore();

  expect(mock.calls).toEqual([
    'stop stand-frontend,stand-backend',
    'start stand-backend',
  ]);
  expect(lines).toContain('→ release memory: started stand-backend again');
  expect(lines).toContain(
    '→ release memory: stand-frontend already online before return; left running',
  );
  expect(await returnedStands(records)).toEqual([['stand-backend']]);
  expect(await readPauseHistory(records)).toMatchObject([
    {
      outcome: 'returned',
      interrupted: false,
      stands: [{ name: 'stand-backend', reason: 'dev backend' }],
    },
    {
      outcome: 'started-externally',
      interrupted: false,
      stands: [{ name: 'stand-frontend', reason: 'dev frontend holds 2.3 GB' }],
    },
  ]);
});

test('recoverReleaseMemoryPause preserves in-flight context sidecars and sweeps only those whose process is gone', async () => {
  const records = path.join(await tempRoot('release-memory-sweep-ctx-'), 'pauses');
  const mock = recordingPm2(['stand-frontend']);
  const session = await pauseStandsForRun({
    memory,
    pm2: mock.pm2,
    report: () => {},
    records,
  });
  await rm(path.join(records, `${process.pid}.json`), { force: true });
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* While the writer is still running (e.g. between writePauseContext and writePause), keep the sidecar. */
  await recoverReleaseMemoryPause({
    records,
    pm2: mock.pm2,
    report: () => {},
    owner: async () => 'running',
  });
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* When process liveness is unknown, keep the sidecar rather than risking a race. */
  await recoverReleaseMemoryPause({
    records,
    pm2: mock.pm2,
    report: () => {},
    owner: async () => 'unknown',
  });
  expect(await contextRecordFiles(records)).toEqual([`${process.pid}.json`]);

  /* Once the writer process is gone, sweep removes the orphaned sidecar. */
  await recoverReleaseMemoryPause({
    records,
    pm2: mock.pm2,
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
    const running = new Set(['stand-frontend']);
    const pm2 = {
      online: async (names) => names.filter((n) => running.has(n)),
      fallen: async () => [],
      held: async () => ['stand-frontend'],
      stop: async (names) => { for (const n of names) running.delete(n); },
      start: async (names) => { for (const n of names) running.add(n); },
    };
    const session = await pauseStandsForRun({
      memory: {
        schema: 'release-memory/v1',
        pausePm2: [{ name: 'stand-frontend', reason: 'holds memory' }],
      },
      pm2,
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
    stands: ['stand-frontend'],
    pausedAt,
  });
  await writePause(path.join(records, '10002.json'), {
    schema: 'release-memory-pause/v1',
    pid: 10_002,
    process: own.instance,
    stands: ['stand-backend'],
    pausedAt,
  });

  const next = recordingPm2([]);
  const recovered = await recoverReleaseMemoryPause({
    records,
    pm2: next.pm2,
    report: () => {},
    owner: async (pid) => {
      if (pid === 10_001) {
        /* Simulate a concurrent reader settling and unlinking 10002.json after readdir listed it. */
        await rm(path.join(records, '10002.json'), { force: true });
      }
      return 'gone';
    },
  });

  expect(recovered).toEqual(['stand-frontend']);
  expect(next.calls).toEqual(['start stand-frontend']);
  expect(await pauseRecordFiles(records)).toEqual([]);
});

test('corrupt history.jsonl never blocks runRestore, recoverReleaseMemoryPause, or settleReturnedStands', async () => {
  /* 1. runRestore completes and reports history failure on corrupt history.jsonl. */
  const restoreRecords = path.join(
    await tempRoot('release-memory-bad-hist-restore-'),
    'pauses',
  );
  const restorePm2 = recordingPm2(['stand-frontend']);
  const restoreLines: string[] = [];
  const session = await pauseStandsForRun({
    memory,
    pm2: restorePm2.pm2,
    report: (line) => restoreLines.push(line),
    records: restoreRecords,
  });
  await writeFile(path.join(restoreRecords, 'history.jsonl'), '{corrupt-line\n');
  await session.restore();
  expect(restorePm2.calls).toEqual(['stop stand-frontend', 'start stand-frontend']);
  expect(await returnedStands(restoreRecords)).toEqual([['stand-frontend']]);
  expect(
    restoreLines.some((line) => line.includes('could not update pause history')),
  ).toBe(true);

  /* 1b. runRestore with all stands already online removes both record and context despite corrupt history.jsonl. */
  const manualRecords = path.join(
    await tempRoot('release-memory-bad-hist-manual-'),
    'pauses',
  );
  const manualPm2 = recordingPm2(['stand-frontend']);
  const manualLines: string[] = [];
  const manualSession = await pauseStandsForRun({
    memory,
    pm2: manualPm2.pm2,
    report: (line) => manualLines.push(line),
    records: manualRecords,
  });
  manualPm2.running.add('stand-frontend');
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
  const pausedPm2 = recordingPm2(['stand-frontend']);
  const orphanSession = await pauseStandsForRun({
    memory,
    pm2: pausedPm2.pm2,
    report: () => {},
    records: recoverRecords,
  });
  await writeFile(path.join(recoverRecords, 'history.jsonl'), '{corrupt-line\n');
  const recoverPm2 = recordingPm2([]);
  const recoverLines: string[] = [];
  expect(
    await recoverReleaseMemoryPause({
      records: recoverRecords,
      pm2: recoverPm2.pm2,
      report: (line) => recoverLines.push(line),
      owner: async () => 'gone',
    }),
  ).toEqual(['stand-frontend']);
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
  const settleStartPm2 = recordingPm2(['stand-frontend']);
  const settleSession = await pauseStandsForRun({
    memory,
    pm2: settleStartPm2.pm2,
    report: () => {},
    records: settleRecords,
  });
  await settleSession.restore();
  await writeFile(path.join(settleRecords, 'history.jsonl'), '{corrupt-line\n');

  const fell = recordingPm2([], ['stand-frontend']);
  const settleLines: string[] = [];
  expect(
    await recoverReleaseMemoryPause({
      records: settleRecords,
      pm2: fell.pm2,
      report: (line) => settleLines.push(line),
      owner: async () => 'gone',
      now: () => Date.now() + RETURN_SETTLE_MS,
    }),
  ).toEqual(['stand-frontend']);
  expect(fell.calls).toEqual(['start stand-frontend']);
  expect(await returnedStands(settleRecords)).toEqual([['stand-frontend']]);
  expect(
    settleLines.some((line) => line.includes('could not update pause history')),
  ).toBe(true);

  settleLines.length = 0;
  expect(
    await recoverReleaseMemoryPause({
      records: settleRecords,
      pm2: fell.pm2,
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
    pm2: recordingPm2(['stand-frontend']).pm2,
    report: () => {},
    records: orphanRecords,
  });
  await writeFile(
    path.join(orphanRecords, PAUSE_CONTEXT_DIRECTORY, `${process.pid}.json`),
    '{corrupt-context',
  );
  const recoverPm2 = recordingPm2([]);
  expect(
    await recoverReleaseMemoryPause({
      records: orphanRecords,
      pm2: recoverPm2.pm2,
      report: () => {},
      owner: async () => 'gone',
    }),
  ).toEqual(['stand-frontend']);
  expect(await pauseRecordFiles(orphanRecords)).toEqual([]);
  expect(await contextRecordFiles(orphanRecords)).toEqual([]);
  expect(await readPauseHistory(orphanRecords)).toMatchObject([
    {
      label: null,
      interrupted: true,
      outcome: 'returned',
      stands: [{ name: 'stand-frontend', reason: null }],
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
    pm2: recordingPm2(['stand-frontend']).pm2,
    report: () => {},
    records: settleRecords,
  });
  await settleSession.restore();
  await writeFile(
    path.join(settleRecords, PAUSE_CONTEXT_DIRECTORY, `${process.pid}.json`),
    '{corrupt-context',
  );
  const fell = recordingPm2([], ['stand-frontend']);
  expect(
    await recoverReleaseMemoryPause({
      records: settleRecords,
      pm2: fell.pm2,
      report: () => {},
      owner: async () => 'gone',
      now: () => Date.now() + RETURN_SETTLE_MS,
    }),
  ).toEqual(['stand-frontend']);
  expect(fell.calls).toEqual(['start stand-frontend']);
  expect(await readPauseHistory(settleRecords)).toMatchObject([
    {
      label: null,
      interrupted: false,
      outcome: 'started-again',
      stands: [{ name: 'stand-frontend', reason: null }],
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
    stands: [{ name: 'stand-frontend', reason: 'holds memory' }],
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

import { expect, test } from 'bun:test';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  eachStandAtOnce,
  fallenAmong,
  type PausingProcess,
  type Pm2Control,
  pauseForRelease,
  RETURN_SETTLE_MS,
  readReleaseMemory,
  recoverReleaseMemoryPause,
  restoreReleaseMemory,
} from '../packages/sdk/release/src/node/memory/stand-pause.ts';
import {
  type ReleaseMemory,
  releaseMemoryListDrift,
} from '../packages/sdk/release/src/node/policy/release-memory-contract.ts';
import { spawnUnderTest } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const tempRoot = temporaryRoots();

/** PM2 holds a stopped stand as well as a running one: `held` defaults to every stand named here. */
function recordingPm2(
  online: string[],
  fallen: string[] | null = [],
  held: string[] = ['stand-frontend', 'stand-backend', ...online],
) {
  const calls: string[] = [];
  const pm2: Pm2Control = {
    online: async (names) => names.filter((name) => online.includes(name)),
    fallen: async (names) =>
      fallen === null ? null : names.filter((name) => fallen.includes(name)),
    held: async () => held,
    stop: async (names) => {
      calls.push(`stop ${names.join(',')}`);
    },
    start: async (names) => {
      calls.push(`start ${names.join(',')}`);
    },
  };
  return { pm2, calls };
}

/** The stands of each record a return has marked, which is every record once a release ended. */
async function returnedStands(records: string): Promise<string[][]> {
  const marked: string[][] = [];
  for (const name of await readdir(records)) {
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
  let calls = 0;
  await pauseForRelease({
    memory,
    records,
    report: () => {},
    pm2: {
      online: async () => ['stand-frontend'],
      fallen: async () => [],
      held: async () => ['stand-frontend'],
      stop: async () => {},
      start: async () => {
        calls += 1;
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
    expect(await readdir(records)).toHaveLength(1);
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
  expect(await readdir(records)).toEqual([]);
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
  const started: string[] = [];
  const lines: string[] = [];
  await pauseForRelease({
    memory,
    records,
    report: (line) => lines.push(line),
    pm2: {
      online: async (names) => names.filter((name) => held.includes(name)),
      fallen: async () => [],
      held: async () => held,
      stop: async () => {},
      start: async (names) => {
        started.push(...names);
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
  expect(await returnedStands(records)).toEqual([['stand-frontend', 'stand-backend']]);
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
  expect(await readdir(records)).toEqual([]);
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

test('a release ended by SIGTERM returns the stands it paused before it exits', async () => {
  const root = await tempRoot('release-memory-signal-');
  const calls = path.join(root, 'pm2-calls');
  const records = path.join(root, 'pauses');
  const ready = path.join(root, 'ready');
  const script = path.join(root, 'release.ts');
  await writeFile(
    script,
    [
      `import { appendFileSync, writeFileSync } from 'node:fs';`,
      `import { pauseForRelease } from ${JSON.stringify(path.join(import.meta.dir, '../packages/sdk/release/src/node/memory/stand-pause.ts'))};`,
      `import { runWithinReleaseLifetime } from ${JSON.stringify(path.join(import.meta.dir, '../scripts/release-transaction/lifetime.ts'))};`,
      `import { runHostCommand } from ${JSON.stringify(path.join(import.meta.dir, '../scripts/release-transaction/host-command.ts'))};`,
      'const pm2 = {',
      '  online: async (names) => names,',
      '  fallen: async () => [],',
      `  held: async () => ${JSON.stringify(memory.pausePm2.map((entry) => entry.name))},`,
      `  stop: async (names) => appendFileSync(${JSON.stringify(calls)}, 'stop ' + names.join(',') + '\\n'),`,
      `  start: async (names) => appendFileSync(${JSON.stringify(calls)}, 'start ' + names.join(',') + '\\n'),`,
      '};',
      'process.exitCode = await runWithinReleaseLifetime(async (signal) => {',
      `await pauseForRelease({ memory: ${JSON.stringify(memory)}, pm2, report: () => {}, records: ${JSON.stringify(records)} });`,
      `writeFileSync(${JSON.stringify(ready)}, 'ready');`,
      `await runHostCommand({argv: ['sleep', '60'], cwd: ${JSON.stringify(root)}, timeoutMs: 90000, signal});`,
      'return 0;',
      '});',
      '',
    ].join('\n'),
  );
  const release = spawnUnderTest([process.execPath, script], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  await until(() => Bun.file(ready).exists(), 20_000);
  expect(await readdir(records)).toEqual([`${release.pid}.json`]);
  release.kill('SIGTERM');
  expect(await release.exited).toBe(143);
  expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual([
    'stop stand-frontend,stand-backend',
    'start stand-frontend,stand-backend',
  ]);
  expect(await returnedStands(records)).toEqual([['stand-frontend', 'stand-backend']]);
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
  expect(await readdir(records)).toEqual([]);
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
  const [returned] = await readdir(records);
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
  expect(await readdir(records)).toEqual([]);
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
  expect([up.calls, lines, await readdir(records)]).toEqual([[], [], []]);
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

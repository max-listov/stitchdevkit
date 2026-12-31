import { expect, test } from 'bun:test';
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  followNodeRunChanges,
  type RunChange,
  type RunChangesPage,
  readNodeQueue,
  readNodeRunChanges,
  readNodeRunHistory,
} from 'stitchdevkit/release/run-observation';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { NODE_RUN_QUEUE_ENVIRONMENT } from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import {
  appendRunChange,
  changedRun,
  readRunChanges,
  runChangesDirectory,
} from '../../src/run-changes.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import { recordRun, settleKilledRuns } from '../../src/run-record.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
/** What a program that shows runs may wait for the end of one. */
const SOON_MS = 2_000;

/** A machine with one place and no budgets, and the runs started on it. */
async function node() {
  const nodeRoot = await tempRoot('run-over-');
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const stateRoot = path.join(nodeRoot, 'queue-state');
  await mkdir(path.dirname(profileFile), { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await writeNodeSettings(path.dirname(profileFile), {
    places: 1,
    'short-places': 0,
    'queue-folder': stateRoot,
  });
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(Bun.env))
    if (
      value !== undefined &&
      !['DEVKIT_NODE_RUN', NODE_RUN_QUEUE_ENVIRONMENT, 'DEVKIT_RUN_PROGRESS'].includes(
        name,
      )
    )
      environment[name] = value;
  const queue = async () => {
    const read = await readNodeQueue({ profileFile });
    if (read.status !== 'ok') throw new Error(`the queue is ${read.status}`);
    return read;
  };
  return {
    profileFile,
    stateRoot,
    queue,
    /** Work that goes on until its file is there, and then ends with the code in it. */
    run: (label: string) => {
      const go = path.join(nodeRoot, `${label}.go`);
      const child = spawnUnderTest(
        [
          process.execPath,
          RUN_PLACE_CLI,
          '--label',
          label,
          '--kind',
          'test',
          '--',
          process.execPath,
          '-e',
          /* Asked anew each time: a `Bun.file` looked at before it was there reads as empty for ever. */
          `const go = () => Bun.file(${JSON.stringify(go)});
           while (!(await go().exists())) await Bun.sleep(20);
           process.exit(Number(await go().text()));`,
        ],
        {
          cwd: nodeRoot,
          env: { ...environment, [NODE_ROOT_ENVIRONMENT]: nodeRoot },
          stdout: 'ignore',
          stderr: 'ignore',
        },
      );
      return {
        child,
        /** The launcher alone, as an out-of-memory kill takes it; its orphaned work is stopped after. */
        killed: async () => {
          process.kill(child.pid, 'SIGKILL');
          await child.exited;
        },
        ends: async (code: number) => {
          await writeFile(`${go}.new`, String(code));
          await rename(`${go}.new`, go);
          await child.exited;
        },
      };
    },
    holds: (label: string) =>
      untilRead(
        async () => (await queue()).holders.find((one) => one.label === label)?.id,
        (id) => id !== undefined,
        20_000,
        `${label} has the place`,
      ),
    waits: (label: string) =>
      untilRead(
        async () => (await queue()).waiters.find((one) => one.label === label)?.id,
        (id) => typeof id === 'string',
        20_000,
        `${label} waits`,
      ),
  };
}

/** Everything told so far, and when it was heard. */
function listen(profileFile: string, after: string | null = null) {
  const stop = new AbortController();
  const heard: { change: RunChange; atMs: number }[] = [];
  const pages: RunChangesPage[] = [];
  const done = (async () => {
    for await (const page of followNodeRunChanges({
      profileFile,
      after,
      signal: stop.signal,
    })) {
      pages.push(page);
      if (page.status === 'ok')
        for (const change of page.changes) heard.push({ change, atMs: Date.now() });
    }
  })();
  const of = (label: string) => heard.filter(({ change }) => change.label === label);
  return {
    pages,
    types: (label: string) => of(label).map(({ change }) => change.type),
    hears: (label: string, type: RunChange['type']) =>
      untilRead(
        () => of(label).find(({ change }) => change.type === type),
        (one) => one !== undefined,
        10_000,
        `${label} ${type}`,
      ),
    stop: async () => {
      stop.abort();
      await done;
    },
  };
}

test('a run has one number from the line to the history, and its end is heard at once', async () => {
  const { holds, profileFile, run, stateRoot, waits } = await node();
  /* A history nobody can read whole: whoever hears of an end does not read it. */
  await mkdir(path.join(stateRoot, 'run-progress/history/runs/broken.jsonl'), {
    recursive: true,
  });
  const listener = listen(profileFile);
  await until(() => listener.pages.length === 1);
  const first = run('first');
  await holds('first');
  const second = run('second');
  const number = await waits('second');
  await first.ends(0);
  expect((await listener.hears('first', 'finished'))?.change).toMatchObject({
    status: 'passed',
  });
  expect(await holds('second')).toBe(number ?? '');
  await second.ends(3);
  const end = await listener.hears('second', 'finished');
  if (end?.change.type !== 'finished') throw new Error('no end');
  expect(end.change).toMatchObject({ id: number, status: 'failed' });
  expect(end.atMs - Date.parse(end.change.finishedAt)).toBeLessThan(SOON_MS);
  await listener.stop();
  expect(listener.types('first')).toEqual(['started', 'finished']);
  expect(listener.types('second')).toEqual(['queued', 'started', 'finished']);
  const [history] = await readNodeRunHistory({
    profileFile,
    label: 'second',
    project: null,
  });
  expect(history?.runs.map(({ id }) => id)).toEqual([number ?? '']);
  /* Nothing is left of the number once the run is over. */
  expect(
    (await readdir(path.join(stateRoot, 'run-places'))).filter((name) =>
      /^(?:number|placed)-/.test(name),
    ),
  ).toEqual([]);
});

test('a run that is killed is heard of too, while it works and while it waits', async () => {
  const { holds, profileFile, run, waits } = await node();
  const listener = listen(profileFile);
  await until(() => listener.pages.length === 1);
  const works = run('works');
  await holds('works');
  const waiting = run('waiting');
  const number = await waits('waiting');
  const stopped = run('stopped');
  await waits('stopped');

  const killedAt = Date.now();
  waiting.child.kill('SIGKILL');
  const left = await listener.hears('waiting', 'left');
  expect(left?.change.id).toBe(number ?? '');
  expect((left?.atMs ?? 0) - killedAt).toBeLessThan(SOON_MS);

  stopped.child.kill('SIGTERM');
  await listener.hears('stopped', 'left');

  const brokenAt = Date.now();
  await works.killed();
  const end = await listener.hears('works', 'finished');
  expect(end?.change).toMatchObject({ status: 'aborted' });
  expect((end?.atMs ?? 0) - brokenAt).toBeLessThan(SOON_MS);
  // sleeps: a second telling of the same end would come with the next look at the runs.
  await Bun.sleep(1_500);
  await listener.stop();
  await stopProcessGroup(works.child);
  expect(listener.types('waiting')).toEqual(['queued', 'left']);
  expect(listener.types('stopped')).toEqual(['queued', 'left']);
  expect(listener.types('works')).toEqual(['started', 'finished']);
});

test('a program that was off hears what it missed, once', async () => {
  const { holds, profileFile, run } = await node();
  const { cursor } = await readNodeRunChanges({ profileFile });
  const ends = run('ends');
  await holds('ends');
  await ends.ends(0);
  const killed = run('killed');
  await until(async () => {
    const page = await readNodeRunChanges({ profileFile, after: cursor });
    return (
      page.status === 'ok' && page.changes.some((change) => change.label === 'killed')
    );
  }, 20_000);
  await killed.killed();

  const listener = listen(profileFile, cursor);
  await listener.hears('killed', 'finished');
  await listener.stop();
  await stopProcessGroup(killed.child);
  expect(listener.types('ends')).toEqual(['started', 'finished']);
  expect(listener.types('killed')).toEqual(['started', 'finished']);
  const last = listener.pages.at(-1);
  expect(await readNodeRunChanges({ profileFile, after: last?.cursor })).toMatchObject({
    status: 'ok',
    changes: [],
  });
});

test('a run that is killed with its place and before it began is told as gone', async () => {
  const { profileFile, queue, stateRoot } = await node();
  const { cursor } = await readNodeRunChanges({ profileFile });
  const holder = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `const { admitRun } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../src/run/admission.ts'))});
       await admitRun({
         stateRoot: ${JSON.stringify(stateRoot)},
         concurrentRuns: 1,
         label: 'early',
         holderLease: true,
         numbered: { visibility: 'private' },
       });
       setInterval(() => {}, 1_000);`,
    ],
    { stdout: 'ignore', stderr: 'inherit' },
  );
  const id = await untilRead(
    async () => (await queue()).holders[0]?.id,
    (one) => one !== undefined,
    20_000,
    'early has the place',
  );
  expect(await readNodeRunChanges({ profileFile, after: cursor })).toMatchObject({
    changes: [],
  });
  holder.kill('SIGKILL');
  await holder.exited;
  const read = await readNodeRunChanges({ profileFile, after: cursor });
  expect(read).toMatchObject({ changes: [{ type: 'left', id, label: 'early' }] });
  expect(await readNodeRunChanges({ profileFile, after: read.cursor })).toMatchObject({
    changes: [],
  });
});

test('a run inside another one keeps the number of its place when it follows a plan', async () => {
  const progressRoot = path.join(await tempRoot('run-inside-'), 'run-progress');
  const admissionId = crypto.randomUUID();
  const outer = await openRunProgress({
    kind: 'gate',
    label: 'outer',
    steps: [{ name: 'one', wave: 1 }],
    environment: {},
    actor: null,
    progressRoot,
  });
  await withNodeRunPlace({
    label: 'inner',
    report: () => {},
    inside: () => Promise.reject(new Error('not inside')),
    unmanaged: () => Promise.reject(new Error('not unmanaged')),
    granted: async ({ environment }) => {
      const plan = await openRunProgress({
        kind: 'test',
        label: 'plan',
        steps: [{ name: 'only', wave: 1 }],
        environment: environment === 'ambient' ? {} : environment.declared,
        actor: null,
      });
      await plan.startStep('only');
      await plan.finishStep('only', 'passed');
      await plan.finish('passed');
      return 0;
    },
    deps: {
      held: () => null,
      interrupts: { on: () => {}, off: () => {} },
      disk: null,
      ambientEnvironment: outer.childEnvironment(),
      take: async () => ({
        status: 'granted',
        held: null,
        wrapper: [],
        memoryMb: null,
        admissionId,
        progressRoot,
        progressVisibility: 'private',
        project: null,
        actor: null,
        release: async () => {},
      }),
    },
  });
  await outer.finish('passed');
  const runs = (await readNodeRunHistory({ progressRoot })).flatMap(
    (entry) => entry.runs,
  );
  expect(runs.map(({ id, label }) => [id, label]).sort()).toEqual(
    [
      [admissionId, 'plan'],
      [outer.id ?? '', 'outer'],
    ].sort(),
  );
  expect(runs.find(({ id }) => id === admissionId)).toMatchObject({
    parentId: outer.id,
    steps: [{ name: 'only', status: 'passed' }],
  });
});

test('a run killed after its end was told is not told of again', async () => {
  const root = path.join(await tempRoot('run-told-'), 'run-progress');
  const recorder = await recordRun(
    {
      root,
      visibility: 'private',
      id: crypto.randomUUID(),
      parentId: null,
      label: 'told',
      kind: 'test',
      project: null,
      actor: null,
      task: null,
      moreTasks: [],
      deliveries: [],
      queuedAt: null,
      environment: {},
      cwd: null,
      scopeUnit: null,
    },
    { planned: async () => null, report: () => {} },
  );
  const open = path.join(root, 'history/runs/open');
  const [name = ''] = (await readdir(open)).filter((one) => one.endsWith('.json'));
  const record = await readFile(path.join(open, name), 'utf8');
  await recorder.end('passed', null);
  /* What a kill between the telling and the removal of the record leaves. */
  await writeFile(path.join(open, name), record);
  await writeFile(path.join(open, name.replace('.json', '.lock')), '');
  expect(await settleKilledRuns(root, 'private', 'leased')).toBe(0);
  expect(await readdir(open)).toEqual([]);
  const page = await readRunChanges(root, {
    after: `${new Date(Date.now() - DAY_MS).toISOString().slice(0, 10)}:0`,
    limit: 9,
  });
  expect(page.status === 'ok' ? page.changes.map(({ type }) => type) : page).toEqual([
    'started',
    'finished',
  ]);
});

const NOON = new Date('2026-12-31T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1_000;

const queuedAt = (at: Date, label: string): RunChange => ({
  ...changedRun(
    {
      id: crypto.randomUUID(),
      parentId: null,
      label,
      project: null,
      kind: null,
      task: null,
      cwd: null,
    },
    at,
  ),
  type: 'queued',
});

async function labelsAfter(root: string, after: string, now: Date, limit = 100) {
  const page = await readRunChanges(root, { after, limit, now });
  if (page.status !== 'ok') return page;
  return { ...page, changes: page.changes.map(({ label }) => label) };
}

test('a reading goes on across midnight, in parts, and leaves a line that is still being written', async () => {
  const root = await tempRoot('run-journal-');
  const append = (at: Date, label: string) =>
    appendRunChange(root, queuedAt(at, label), 'private');
  const tomorrow = new Date(NOON.getTime() + DAY_MS);
  await append(NOON, 'before');
  const start = (await readRunChanges(root, { after: null, limit: 9, now: NOON })).cursor;
  await append(NOON, 'one');
  await append(tomorrow, 'two');
  const part = await labelsAfter(root, start, tomorrow, 1);
  expect(part).toMatchObject({ changes: ['one'], more: true });
  const rest = await labelsAfter(root, part.cursor, tomorrow);
  expect(rest).toMatchObject({ changes: ['two'], more: false });
  /* Begun before midnight and written after it. */
  await append(NOON, 'late');
  const late = await labelsAfter(root, rest.cursor, tomorrow);
  expect(late).toMatchObject({ changes: ['late'] });

  const file = path.join(runChangesDirectory(root), '2027-01-01.jsonl');
  const line = JSON.stringify(queuedAt(tomorrow, 'whole'));
  await appendFile(file, `not a change\n${line.slice(0, 20)}`);
  const cut = await labelsAfter(root, late.cursor, tomorrow);
  expect(cut).toMatchObject({ changes: [], unreadable: 1 });
  await appendFile(file, `${line.slice(20)}\n`);
  expect(await labelsAfter(root, cut.cursor, tomorrow)).toMatchObject({
    changes: ['whole'],
    unreadable: 0,
  });
});

test('a cursor whose changes are gone is said to be expired, and a quiet machine expires none', async () => {
  const root = await tempRoot('run-journal-');
  await appendRunChange(root, queuedAt(NOON, 'old'), 'private');
  const old = '2026-12-31:0';
  const later = new Date(NOON.getTime() + 40 * DAY_MS);
  expect(await readRunChanges(root, { after: old, limit: 9, now: later })).toMatchObject({
    status: 'expired',
  });
  const { cursor } = await readRunChanges(root, { after: null, limit: 9, now: later });
  expect(await readRunChanges(root, { after: cursor, limit: 9, now: later })).toEqual({
    status: 'ok',
    changes: [],
    cursor,
    more: false,
    unreadable: 0,
  });
  await appendRunChange(root, queuedAt(later, 'new'), 'private');
  expect(await readdir(runChangesDirectory(root))).toEqual(['2027-02-09.jsonl']);
  expect(await labelsAfter(root, cursor, later)).toMatchObject({ changes: ['new'] });
  const file = path.join(runChangesDirectory(root), '2027-02-09.jsonl');
  const { size } = await stat(file);
  await unlink(file);
  expect(
    await readRunChanges(root, { after: `2027-02-09:${size}`, limit: 9, now: later }),
  ).toMatchObject({ status: 'expired' });
  await expect(readRunChanges(root, { after: 'nowhere', limit: 9 })).rejects.toThrow(
    'run-changes-cursor-invalid',
  );
});

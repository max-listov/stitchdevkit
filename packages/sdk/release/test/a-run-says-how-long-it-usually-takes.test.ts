import { expect, test } from 'bun:test';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  openRunProgress,
  type RunTime,
  readNodeRunHistory,
  readNodeRunProgress,
} from 'stitchdevkit/release/run-observation';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  describeRunTime,
  keepRunTime,
  readRunTimes,
  usualRunTime,
} from '../../src/run-times.ts';
import { runHistoryCli } from '../src/node/run-history-cli.ts';
import { runStepPlanInNodePlace } from '../src/node/run-step-plan.ts';
import { withNamedRun } from '../src/run/named-run.ts';

const tempRoot = temporaryRoots();
const DAY_MS = 24 * 60 * 60 * 1_000;
const BASE = Date.parse('2026-12-01T10:00:00.000Z');

/** The `index`-th run of a label, an hour after the one before it. */
function run(
  index: number,
  seconds: { build: number; send: number },
  over = {},
): RunTime {
  const durationMs = (seconds.build + seconds.send) * 1_000;
  const startedMs = BASE + index * 3_600_000;
  const step = (name: string, wave: number, took: number) =>
    ({
      name,
      wave,
      status: 'passed',
      startedAt: null,
      finishedAt: null,
      durationMs: took * 1_000,
    }) as const;
  return {
    schema: 'run-time/v1',
    repository: null,
    id: crypto.randomUUID(),
    parentId: null,
    releaseId: null,
    actor: null,
    task: null,
    moreTasks: [],
    deliveries: [],
    queuedAt: null,
    waited: null,
    usage: null,
    revision: null,
    command: null,
    shortPlace: false,
    outOfTurn: null,
    undeclaredResources: null,
    sourcesAt: null,
    stepsJudged: true,
    label: 'deliver',
    project: 'example',
    cwd: null,
    kind: 'release',
    status: 'passed',
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: new Date(startedMs + durationMs).toISOString(),
    durationMs,
    failedStep: null,
    steps: [step('build', 1, seconds.build), step('send', 2, seconds.send)],
    ...over,
  };
}

test('a run says its time, the usual one, and the step that made it slower', () => {
  const usual = [40, 60, 50].map((build, index) => run(index, { build, send: 10 }));
  const slow = run(3, { build: 52, send: 187 });
  const failed = run(4, { build: 5, send: 0 }, { status: 'failed' });
  const said = (runs: RunTime[], of: RunTime) => describeRunTime(runs, of.id);
  expect(said([...usual, slow], slow)).toBe(
    'run time: 3 min 59 s, usually 1 min 0 s (median of 3 runs); slower than usual: send 3 min 7 s, usually 10.0 s',
  );
  const even = run(3, { build: 55, send: 10 });
  expect(said([...usual, even], even)).toBe(
    'run time: 1 min 5 s, usually 1 min 0 s (median of 3 runs)',
  );
  expect(said([...usual, failed], failed)).toBe(
    'run time: 5.0 s, failed, usually 1 min 0 s (median of 3 runs)',
  );
  expect(said(usual, usual[2] ?? slow)).toBe('run time: 1 min 0 s');
  /* A failed run is short or long for its own reasons and moves no median. */
  expect(usualRunTime([...usual, failed])?.durationMs).toBe(60_000);
});

test('every finished run is kept with its steps, by label and project', async () => {
  const root = path.join(await tempRoot('run-times-'), 'run-progress');
  for (const outcome of ['passed', 'failed'] as const) {
    const session = await openRunProgress({
      kind: 'test',
      label: 'unit',
      project: 'example',
      cwd: null,
      steps: [
        { name: 'one', wave: 1 },
        { name: 'two', wave: 2 },
      ],
      progressRoot: root,
      environment: {},
      actor: null,
    });
    await session.startStep('one');
    await session.finishStep('one', outcome);
    if (outcome === 'passed') {
      await session.startStep('two');
      await session.finishStep('two', 'passed');
    }
    await session.finish(outcome);
  }
  await keepRunTime(root, run(0, { build: 1, send: 1 }), 'private');
  const [history, ...rest] = await readNodeRunHistory({
    progressRoot: root,
    label: 'unit',
    project: 'example',
  });
  expect(rest).toEqual([]);
  expect(history?.runs.map(({ status, failedStep }) => [status, failedStep])).toEqual([
    ['failed', 'one'],
    ['passed', null],
  ]);
  expect(history?.runs[0]?.steps.map(({ name, status }) => [name, status])).toEqual([
    ['one', 'failed'],
    ['two', 'pending'],
  ]);
  expect(
    (await readNodeRunHistory({ progressRoot: root })).map(({ label }) => label).sort(),
  ).toEqual(['deliver', 'unit']);
  expect(await readNodeRunHistory({ progressRoot: root, label: 'other' })).toEqual([]);
  /* An installed DevKit reads the progress folder strictly, and the times must not stop it. */
  expect((await readNodeRunProgress({ progressRoot: root })).status).toBe('ok');
});

test('a plan and a command without one both end with the line, once', async () => {
  const state = await tempRoot('run-times-named-');
  const namedRunDirectory = path.join(state, 'named-runs');
  const root = path.join(state, 'run-progress');
  const lines: string[] = [];
  const report = (line: string) => void lines.push(line);
  for (let index = 0; index < 4; index += 1)
    await runStepPlanInNodePlace({
      plan: {
        schema: 'run-step-plan/v1',
        steps: [{ name: 'only', argv: ['true'] }],
      },
      label: 'planned',
      kind: 'build',
      projectId: 'example',
      observeOnly: true,
      runtimeMaxSeconds: 60,
      namedRunDirectory,
      progressRoot: root,
      report,
      deps: { ambientEnvironment: { PATH: Bun.env.PATH }, execute: async () => 0 },
    });
  await withNamedRun(
    {
      label: 'plain',
      projectId: 'example',
      directory: namedRunDirectory,
      kind: 'build',
      report,
      ambientEnvironment: { PATH: Bun.env.PATH },
      failed: (code) => code !== 0,
    },
    async () => 1,
  );
  const said = lines.filter((line) => line.startsWith('→ run time: '));
  expect(said).toHaveLength(5);
  expect(said[3]).toMatch(
    /^→ run time: \d+\.\d s, usually \d+\.\d s \(median of 3 runs\)$/u,
  );
  expect(said[4]).toMatch(/^→ run time: \d+\.\d s, failed$/u);
  const history = await readNodeRunHistory({ progressRoot: root });
  expect(
    history.map(({ label, totalRuns, runs }) => [
      label,
      totalRuns,
      runs[0]?.steps.length,
    ]),
  ).toEqual([
    ['plain', 1, 0],
    ['planned', 4, 1],
  ]);
});

test('the file of a label keeps 90 days and two thousand runs, and one bad line costs itself', async () => {
  const root = path.join(await tempRoot('run-times-bounds-'), 'run-progress');
  const directory = path.join(root, 'history', 'runs');
  const old = run(0, { build: 1, send: 1 });
  await keepRunTime(root, old, 'private');
  const [name = ''] = await readdir(directory);
  const file = path.join(directory, name);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await appendFile(file, '{ torn\n');
  const next = run(1, { build: 1, send: 1 });
  expect(await keepRunTime(root, next, 'private')).toMatchObject({ unreadable: 1 });
  const many = Array.from({ length: 3_000 }, (_, index) =>
    run(index, { build: 1, send: 1 }),
  );
  await writeFile(file, many.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  await keepRunTime(root, run(3_000, { build: 1, send: 1 }), 'private');
  expect((await readRunTimes(root, old)).runs).toHaveLength(2_000);
  const late = run(0, { build: 1, send: 1 });
  const finished = new Date(BASE + 300 * DAY_MS).toISOString();
  await keepRunTime(root, { ...late, finishedAt: finished }, 'private');
  expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(1);
});

test('a shared node keeps a file every account of its group may append to', async () => {
  const root = path.join(await tempRoot('run-times-group-'), 'run-progress');
  await keepRunTime(root, run(0, { build: 1, send: 1 }), 'group');
  const directory = path.join(root, 'history', 'runs');
  const [name = ''] = await readdir(directory);
  expect((await stat(path.join(directory, name))).mode & 0o777).toBe(0o660);
});

test('a label says since when it is kept, and whether earlier runs may have been dropped', async () => {
  const keptAs = async (runs: RunTime[]) => {
    const progressRoot = path.join(await tempRoot('run-times-since-'), 'run-progress');
    const [first, ...rest] = runs;
    if (first === undefined) throw new Error('a label has a run');
    await keepRunTime(progressRoot, first, 'private');
    const directory = path.join(progressRoot, 'history', 'runs');
    const [name = ''] = await readdir(directory);
    await appendFile(
      path.join(directory, name),
      rest.map((entry) => `${JSON.stringify(entry)}\n`).join(''),
    );
    const [history] = await readNodeRunHistory({ progressRoot, limit: 1 });
    return [history?.oldestStartedAt, history?.olderMayBeDropped];
  };
  /** A run a minute, so that two thousand of them are a day and a half. */
  const at = (minutes: number) => run(minutes / 60, { build: 1, send: 1 });
  const since = new Date(BASE).toISOString();
  expect(await keptAs([at(0), at(1)])).toEqual([since, false]);
  expect(await keptAs(Array.from({ length: 1_999 }, (_, index) => at(index)))).toEqual([
    since,
    false,
  ]);
  /* Each of the three bounds: the number of runs, their bytes and their age. */
  expect(await keptAs(Array.from({ length: 2_000 }, (_, index) => at(index)))).toEqual([
    since,
    true,
  ]);
  const long = {
    failedStep: 'x'.repeat(200),
    task: 'y'.repeat(200),
    cwd: `/${'z'.repeat(4_000)}`,
  };
  expect(
    await keptAs(Array.from({ length: 900 }, (_, index) => ({ ...at(index), ...long }))),
  ).toEqual([since, true]);
  expect(await keptAs([at(0), at(85 * 24 * 60)])).toEqual([since, true]);
});

test('the command shows the last runs of a label, or every label', async () => {
  const progressRoot = path.join(await tempRoot('run-times-cli-'), 'run-progress');
  const cwd = await tempRoot('run-times-cwd-');
  await mkdir(cwd, { recursive: true });
  for (const [index, send] of [10, 12, 11, 180].entries())
    await keepRunTime(
      progressRoot,
      run(
        index,
        { build: 40, send },
        /* The last one stood in the line for a minute and a half before it started. */
        index === 3
          ? { queuedAt: new Date(BASE + index * 3_600_000 - 90_000).toISOString() }
          : {},
      ),
      'private',
    );
  const ask = async (...args: string[]) => {
    const out: string[] = [];
    const errors: string[] = [];
    const code = await runHistoryCli(args, {
      write: (line) => out.push(line),
      writeError: (line) => errors.push(line),
      cwd,
      progressRoot,
    });
    return { code, out, errors };
  };
  expect((await ask('--label', 'deliver', '--limit', '2')).out).toEqual([
    'deliver · example: 4 run(s) since 2026-12-01 10:00Z',
    'usual time: 51.5 s, the median of the last 4 passed runs',
    'ended              in line     time        outcome  by  longest steps',
    '2026-12-01 13:03Z  1 min 30 s  3 min 40 s  passed   -   send 3 min 0 s (usually 11.5 s), build 40.0 s',
    '2026-12-01 12:00Z  -           51.0 s      passed   -   build 40.0 s, send 11.0 s',
  ]);
  expect((await ask()).out).toEqual([
    'label    project  repository  runs  usual   last        ended',
    'deliver  example  -           4     51.5 s  3 min 40 s  2026-12-01 13:03Z',
  ]);
  const json = await ask('--label', 'deliver', '--json');
  expect(JSON.parse(json.out.join(''))).toMatchObject({
    schema: 'run-history/v1',
    histories: [{ label: 'deliver', totalRuns: 4, usual: { runs: 4 } }],
  });
  expect((await ask('--label', 'nobody', '--project', 'example')).out).toEqual([
    'no finished run is kept for nobody of example; --all-projects looks beyond it',
  ]);
  expect((await ask('--limit', 'many')).code).toBe(64);
});

test('two repositories of a project have a usual time each', async () => {
  const folder = await tempRoot('run-repositories-');
  const root = path.join(folder, 'run-progress');
  const inRepository = async (name: string) => {
    const cwd = path.join(folder, name, 'packages/one');
    await mkdir(cwd, { recursive: true });
    await writeFile(
      path.join(folder, name, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: `owner/${name}`, project: 'example' } }),
    );
    return cwd;
  };
  const [large, small] = await Promise.all(['shop', 'shop-dev'].map(inRepository));
  /* Kept before a repository was written down. */
  await keepRunTime(root, run(0, { build: 80, send: 10 }), 'private');
  for (const index of [1, 2, 3])
    await keepRunTime(
      root,
      run(index, { build: 80, send: 10 }, { cwd: large }),
      'private',
    );
  for (const index of [4, 5, 6, 7])
    await keepRunTime(root, run(index, { build: 5, send: 1 }, { cwd: small }), 'private');
  const last = run(8, { build: 82, send: 10 }, { cwd: large });
  const { runs } = await keepRunTime(root, last, 'private');
  expect(runs.at(-1)?.repository).toBe('owner/shop');
  expect(describeRunTime(runs, last.id)).toBe(
    'run time: 1 min 32 s, usually 1 min 30 s (median of 3 runs)',
  );
  const histories = await readNodeRunHistory({ progressRoot: root, label: 'deliver' });
  expect(
    histories.map(({ repository, totalRuns, usual }) => [
      repository,
      totalRuns,
      usual?.durationMs ?? null,
    ]),
  ).toEqual([
    ['owner/shop', 4, 90_000],
    ['owner/shop-dev', 4, 6_000],
    [null, 1, null],
  ]);
});

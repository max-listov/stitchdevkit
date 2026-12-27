import { expect, test } from 'bun:test';
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type RunTime,
  readNodeRunHistory,
  readNodeRunProgress,
} from 'stitchdevkit/release/run-observation';
import { requireProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { Actor } from '../../src/actor.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import { releaseRunEnvironment } from '../../src/run-record.ts';
import { TerminalCommandSignal } from '../../src/terminal-command.ts';
import { readWorktreeRevision } from '../../src/worktree-revision.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';

const tempRoot = temporaryRoots();

const ACTOR: Actor = {
  kind: 'agent',
  harness: 'AgentRuntime',
  model: null,
  address: 'dev:session/01',
  title: null,
};

/** Work in a scripted place that was waited for, as `devkit run --task` takes one. */
async function inPlace(
  progressRoot: string,
  granted: (environment: Record<string, string | undefined>) => Promise<number>,
  over: { ambient?: Record<string, string>; waitMs?: number } = {},
): Promise<string> {
  const admissionId = crypto.randomUUID();
  await withNodeRunPlace({
    label: 'suite',
    kind: 'test',
    task: 'task-7',
    report: () => {},
    inside: () => Promise.reject(new Error('not inside')),
    unmanaged: () => Promise.reject(new Error('not unmanaged')),
    granted: ({ environment }) =>
      granted(environment === 'ambient' ? {} : environment.declared),
    deps: {
      held: () => null,
      interrupts: { on: () => {}, off: () => {} },
      disk: null,
      ambientEnvironment: over.ambient ?? {},
      take: async () => {
        // sleeps: the time the run stands in line for its place.
        await Bun.sleep(over.waitMs ?? 0);
        return {
          status: 'granted',
          held: null,
          wrapper: [],
          memoryMb: null,
          admissionId,
          progressRoot,
          progressVisibility: 'private',
          project: 'probe',
          actor: ACTOR,
          release: async () => {},
        };
      },
    },
    // tolerates: how the run ended is read from its record, which is the subject.
  }).catch(() => null);
  return admissionId;
}

async function historyOf(progressRoot: string): Promise<RunTime[]> {
  return (await readNodeRunHistory({ progressRoot })).flatMap(({ runs }) => runs);
}

const spanMs = (from: string | null, to: string): number =>
  Date.parse(to) - Date.parse(from ?? '');

test('a run says who started it, for what task, how long it waited and what it spent', async () => {
  const progressRoot = path.join(await tempRoot('run-record-'), 'run-progress');
  const releaseId = crypto.randomUUID();
  const id = await inPlace(
    progressRoot,
    async (environment) => {
      const plan = await openRunProgress({
        kind: 'test',
        label: 'inner',
        steps: [{ name: 'burn', wave: 1 }],
        environment,
        actor: ACTOR,
      });
      await plan.startStep('burn');
      await requireProcess(
        ['bun', '-e', 'while (process.cpuUsage().user < 300_000);'],
        process.cwd(),
      );
      await plan.finishStep('burn', 'passed');
      await plan.finish('passed');
      return 0;
    },
    { ambient: releaseRunEnvironment(releaseId), waitMs: 300 },
  );
  const [run, ...rest] = await historyOf(progressRoot);
  expect(rest).toEqual([]);
  if (run === undefined) throw new Error('the run left no record');
  expect(run).toMatchObject({
    id,
    parentId: null,
    releaseId,
    label: 'suite',
    cwd: process.cwd(),
    status: 'passed',
    actor: ACTOR,
    task: 'task-7',
    steps: [{ name: 'burn', status: 'passed' }],
    revision: await readWorktreeRevision(process.cwd()),
  });
  expect(spanMs(run.queuedAt, run.startedAt)).toBeGreaterThanOrEqual(290);
  const [step] = run.steps;
  expect(spanMs(step?.startedAt ?? null, step?.finishedAt ?? '')).toBe(
    step?.durationMs ?? -1,
  );
  expect(run.usage?.cpuMs).toBeGreaterThanOrEqual(300);
  /* Without a scope the memory is what the processes below the run held. */
  expect(run.usage?.peakMemoryBytes).toBeGreaterThan(1_000_000);
  /* What a run writes while it lives goes with it. */
  expect(await readdir(path.join(progressRoot, 'history/runs/open'))).toEqual([]);
});

test('a plan inside a run has the name of the one who started it, also when its file was lost', async () => {
  const progressRoot = path.join(await tempRoot('run-record-name-'), 'run-progress');
  const names = async () => {
    const snapshot = await readNodeRunProgress({ progressRoot });
    return snapshot.status === 'ok' ? snapshot.runs.map(({ actor }) => actor) : snapshot;
  };
  await inPlace(progressRoot, async (environment) => {
    const plan = await openRunProgress({
      kind: 'test',
      label: 'inner',
      steps: [{ name: 'only', wave: 1 }],
      environment,
    });
    expect(await names()).toEqual([ACTOR]);
    await rm(path.join(progressRoot, '.actors', `${plan.id}.json`));
    expect(await names()).toEqual([undefined]);
    await plan.finish('passed');
    return 0;
  });
  expect(await names()).toEqual([ACTOR]);
});

test('a run its operator stopped is kept as aborted, with the step it was cut at', async () => {
  const progressRoot = path.join(await tempRoot('run-record-'), 'run-progress');
  await inPlace(progressRoot, async (environment) => {
    const plan = await openRunProgress({
      kind: 'test',
      label: 'inner',
      steps: [
        { name: 'first', wave: 1 },
        { name: 'second', wave: 2 },
      ],
      environment,
      actor: null,
    });
    await plan.startStep('first');
    throw new TerminalCommandSignal('SIGTERM');
  });
  const [history] = await readNodeRunHistory({ progressRoot });
  expect(history).toMatchObject({
    usual: null,
    runs: [
      {
        status: 'aborted',
        failedStep: null,
        actor: ACTOR,
        steps: [
          { name: 'first', status: 'running', finishedAt: null, durationMs: null },
          { name: 'second', status: 'pending', startedAt: null },
        ],
      },
    ],
  });
});

test('a run that was killed is told by whoever reads next, once', async () => {
  const state = await tempRoot('run-record-killed-');
  const progressRoot = path.join(state, 'run-progress');
  const open = path.join(progressRoot, 'history/runs/open');
  const child = spawnUnderTest(
    [
      ...['bun', '-e'],
      `const { withNamedRun } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../src/run/named-run.ts'))});
       await withNamedRun({ label: 'long', projectId: 'probe', directory: ${JSON.stringify(path.join(state, 'named-runs'))}, failed: (code) => code !== 0 }, () => new Promise(() => setInterval(() => {}, 1000)));`,
    ],
    { cwd: process.cwd() },
  );
  /* The record itself: the file it is written through stands there a moment before it. */
  await until(async () =>
    (await readdir(open).catch(() => [])).some((name) =>
      /^[0-9a-f-]{36}\.json$/u.test(name),
    ),
  );
  expect(await historyOf(progressRoot)).toEqual([]);
  child.kill('SIGKILL');
  await child.exited;
  const [killed, ...rest] = await historyOf(progressRoot);
  expect(rest).toEqual([]);
  expect(killed).toMatchObject({ label: 'long', status: 'aborted', project: 'probe' });
  /* The next run of the node gives it its line, and it is still one run. */
  await inPlace(progressRoot, async () => 0);
  expect(await readdir(open)).toEqual([]);
  expect(
    (await historyOf(progressRoot)).map(({ label, status }) => [label, status]).sort(),
  ).toEqual([
    ['long', 'aborted'],
    ['suite', 'passed'],
  ]);
});

test('a run inside a step of another one names it', async () => {
  const progressRoot = path.join(await tempRoot('run-record-nested-'), 'run-progress');
  const outer = await inPlace(progressRoot, async (environment) => {
    const plan = await openRunProgress({
      kind: 'release',
      label: 'inner',
      steps: [{ name: 'gate', wave: 1 }],
      environment,
      actor: null,
    });
    const child = { ...environment, ...plan.childEnvironment() };
    const ambient = Object.fromEntries(
      Object.entries(child).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, value]],
      ),
    );
    await inPlace(progressRoot, async () => 1, { ambient });
    /* A plan followed in a place of its own is one run, not two. */
    await inPlace(
      progressRoot,
      async (own) => {
        const nested = await openRunProgress({
          kind: 'build',
          label: 'bundle',
          steps: [{ name: 'only', wave: 1 }],
          environment: own,
          actor: null,
        });
        await nested.finish('passed');
        return 0;
      },
      { ambient },
    );
    await plan.finish('passed');
    return 0;
  });
  const runs = await historyOf(progressRoot);
  expect(
    runs
      .map(({ label, parentId, status, task }) => [label, parentId, status, task])
      .sort(),
  ).toEqual(
    [
      ['suite', null, 'passed', 'task-7'],
      ['suite', outer, 'failed', 'task-7'],
      ['bundle', outer, 'passed', 'task-7'],
    ].sort(),
  );
});

test('the runs of a period are read at once, a line of an earlier DevKit among them', async () => {
  const progressRoot = path.join(await tempRoot('run-record-period-'), 'run-progress');
  const directory = path.join(progressRoot, 'history/runs');
  await mkdir(directory, { recursive: true });
  const earlier = (label: string, hour: number) => ({
    schema: 'run-time/v1',
    id: crypto.randomUUID(),
    label,
    project: null,
    kind: 'gate',
    status: 'passed',
    startedAt: `2026-12-01T${hour}:00:00.000Z`,
    finishedAt: `2026-12-01T${hour}:30:00.000Z`,
    durationMs: 1_800_000,
    failedStep: null,
    steps: [{ name: 'only', wave: 1, status: 'passed', durationMs: 1_800_000 }],
  });
  for (const [label, hours] of [
    ['gate', [10, 12, 14]],
    ['build', [10]],
  ] as const)
    for (const hour of hours)
      await appendFile(
        path.join(directory, `${label}.jsonl`),
        `${JSON.stringify(earlier(label, hour))}\n`,
      );
  const read = await readNodeRunHistory({
    progressRoot,
    since: new Date('2026-12-01T12:10:00Z'),
    until: new Date('2026-12-01T14:00:00Z'),
  });
  expect(read).toMatchObject([
    { label: 'gate', totalRuns: 3, usual: { runs: 3 }, runs: [{}] },
  ]);
  /* What was not measured then is not a zero. */
  expect(read[0]?.runs[0]).toMatchObject({
    startedAt: '2026-12-01T12:00:00.000Z',
    cwd: null,
    actor: null,
    queuedAt: null,
    usage: null,
    revision: null,
    steps: [{ startedAt: null, durationMs: 1_800_000 }],
  });
});

test('the same code has one fingerprint, committed or not, and an edit another', async () => {
  const root = await tempRoot('run-revision-');
  const git = (...args: string[]) =>
    requireProcess(
      ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      root,
    );
  expect(await readWorktreeRevision(root)).toBeNull();
  await git('init', '-q', '-b', 'main');
  await writeFile(path.join(root, 'a.txt'), 'one');
  const uncommitted = await readWorktreeRevision(root);
  expect(uncommitted?.commit).toBeNull();
  await git('add', 'a.txt');
  await git('commit', '-qm', 'one');
  const committed = await readWorktreeRevision(root);
  expect(committed?.tree).toBe(uncommitted?.tree ?? '');
  expect(committed?.commit).toMatch(/^[0-9a-f]{40}$/u);
  await writeFile(path.join(root, 'a.txt'), 'two');
  const edited = await readWorktreeRevision(root);
  expect(edited?.commit).toBe(committed?.commit ?? '');
  expect(edited?.tree).not.toBe(committed?.tree ?? '');
  await writeFile(path.join(root, 'b.txt'), 'new');
  expect((await readWorktreeRevision(root))?.tree).not.toBe(edited?.tree ?? '');
  expect(await readFile(path.join(root, '.git/HEAD'), 'utf8')).toContain('main');
});

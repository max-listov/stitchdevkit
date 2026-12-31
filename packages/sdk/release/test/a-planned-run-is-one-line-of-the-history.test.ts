import { expect, test } from 'bun:test';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { openRunProgress } from 'stitchdevkit/release/run-observation';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { type RunTime, RunTimeSchema } from '../../src/run-times.ts';
import { runHistoryCli } from '../src/node/run-history-cli.ts';
import { withNamedRun } from '../src/run/named-run.ts';

const tempRoot = temporaryRoots();

/** The lines as they lie in the files, which a reader that knows nothing of a repeated `id` counts. */
async function rawLines(progressRoot: string): Promise<RunTime[]> {
  const directory = path.join(progressRoot, 'history/runs');
  const files = (await readdir(directory)).filter((name) => name.endsWith('.jsonl'));
  const texts = await Promise.all(
    files.map((name) => readFile(path.join(directory, name), 'utf8')),
  );
  return texts
    .flatMap((text) => text.split('\n'))
    .filter((line) => line !== '')
    .map((line) => RunTimeSchema.parse(JSON.parse(line)));
}

async function followPlan(
  outcome: 'passed' | 'failed',
  environment: Record<string, string | undefined>,
  progressRoot?: string,
): Promise<void> {
  const plan = await openRunProgress({
    kind: 'test',
    label: 'inner',
    project: 'probe',
    steps: [{ name: 'only', wave: 1 }],
    environment,
    actor: null,
    ...(progressRoot === undefined ? {} : { progressRoot }),
  });
  await plan.startStep('only');
  await plan.finishStep('only', outcome);
  await plan.finish(outcome);
}

/** A named run that follows a plan; `before` acts while the run is open. */
async function plannedRun(input: {
  outcome: 'passed' | 'failed';
  judged?: false;
  before?: (progressRoot: string) => Promise<void>;
}): Promise<string> {
  const state = await tempRoot('run-line-');
  const progressRoot = path.join(state, 'run-progress');
  await withNamedRun(
    {
      label: 'suite',
      projectId: 'probe',
      directory: path.join(state, 'named-runs'),
      kind: 'test',
      report: () => {},
      ambientEnvironment: { PATH: Bun.env.PATH },
      ...(input.judged === false ? {} : { failed: (code: number) => code !== 0 }),
    },
    async ({ environment }) => {
      await input.before?.(progressRoot);
      await followPlan(
        input.outcome,
        environment === 'ambient' ? {} : environment.declared,
      );
      return input.outcome === 'passed' ? 0 : 1;
    },
  );
  return progressRoot;
}

test.each(['passed', 'failed'] as const)(
  'a run with a plan that %s is one line, with what it spent',
  async (outcome) => {
    const lines = await rawLines(await plannedRun({ outcome }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      label: 'suite',
      status: outcome,
      failedStep: outcome === 'failed' ? 'only' : null,
      stepsJudged: true,
      usage: expect.objectContaining({ cpuMs: expect.any(Number) }),
      steps: [{ name: 'only', status: outcome }],
    });
  },
);

test('a plan whose holder is not known to keep the run writes its line itself', async () => {
  const lines = await rawLines(
    await plannedRun({
      outcome: 'passed',
      /* Without the record nobody can tell that the holder will keep the run, so both do. */
      before: (progressRoot) =>
        rm(path.join(progressRoot, 'history/runs/open'), { recursive: true }),
    }),
  );
  expect(lines).toHaveLength(2);
  expect(new Set(lines.map(({ id }) => id)).size).toBe(1);
  expect(lines.map(({ usage }) => usage === null)).toEqual([true, false]);
});

test('a run its launcher does not judge is kept as its plan ended', async () => {
  const lines = await rawLines(await plannedRun({ outcome: 'failed', judged: false }));
  expect(lines.map(({ status, label }) => [label, status])).toEqual([
    ['suite', 'failed'],
  ]);
});

test('a plan outside every run is kept, and the command shows it', async () => {
  const progressRoot = path.join(await tempRoot('run-line-alone-'), 'run-progress');
  await followPlan('passed', {}, progressRoot);
  expect((await rawLines(progressRoot)).map(({ label }) => label)).toEqual(['inner']);
  const shown: string[] = [];
  await runHistoryCli(['--label', 'inner', '--project', 'probe', '--json'], {
    write: (line) => shown.push(line),
    writeError: (line) => shown.push(line),
    progressRoot,
  });
  expect(JSON.parse(shown.join('\n'))).toMatchObject({
    histories: [{ label: 'inner', totalRuns: 1, runs: [{ status: 'passed' }] }],
  });
});

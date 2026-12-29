import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type RunTime, readNodeRunHistory } from 'stitchdevkit/release/run-observation';
import { isProcessRunning } from 'stitchkit/process';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import { readRunProgressFiles } from '../../src/run-progress-files.ts';
import { parseCountedProgress } from '../src/node/counted-progress.ts';
import { stepLines } from '../src/node/step-lines.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

/** `devkit run --observe-only` of one shell program, with its records in a folder of the test. */
async function counted(flags: readonly string[], script: string) {
  const root = await tempRoot('run-counted-');
  const argv = [
    ...['bun', '-e'],
    `const { runNodePlaceCli } = await import(${JSON.stringify(CLI)});
     process.exit(await runNodePlaceCli(${JSON.stringify([
       ...[
         '--label',
         'film',
         '--kind',
         'build',
         '--project',
         'example',
         '--observe-only',
       ],
       ...flags,
       ...['--', 'sh', '-c', script],
     ])}, { namedRunDirectory: ${JSON.stringify(path.join(root, 'named-runs'))} }));`,
  ] as const satisfies readonly [string, ...string[]];
  const progressRoot = path.join(root, 'run-progress');
  const run = async (): Promise<RunTime | undefined> =>
    (await readNodeRunHistory({ progressRoot }))[0]?.runs[0];
  return { argv, progressRoot, run, root };
}

const stepsOf = (run: RunTime | undefined) =>
  run?.steps.map(({ name, status }) => [name, status]);

test('a program that prints its frames shows them as steps, and every byte of it passes', async () => {
  const { argv, run, root } = await counted(
    ['--progress-match', '^\\[film\\] ([0-9]+)/', '--progress-total', '40'],
    'for n in $(seq 1 40); do echo "[film] $n/40"; done; echo note >&2; printf last',
  );
  const { exitCode, stdout, stderr } = await runProcess(argv, root);
  expect(exitCode).toBe(0);
  expect(stdout.split('\n')).toHaveLength(41);
  expect(stdout).toEndWith('[film] 40/40\nlast');
  expect(stderr).toStartWith('note\n');
  const kept = await run();
  expect(kept).toMatchObject({ label: 'film', status: 'passed', failedStep: null });
  expect(kept?.steps).toHaveLength(20);
  expect(stepsOf(kept)?.[0]).toEqual(['step 1–2', 'passed']);
  expect(stepsOf(kept)?.at(-1)).toEqual(['step 39–40', 'passed']);
});

test('a step that failed is kept as failed when the program goes on after it', async () => {
  const flags = [
    ...['--sources-at', '2026-01-31T12:00:00+02:00', '--progress-match', '^end'],
    ...['--progress-steps', 'names,freeze,look,last'],
  ];
  const script = 'echo end; echo "freeze: FAILED"; echo end; echo end; echo tail; exit 3';
  const said = await counted([...flags, '--progress-failed', 'FAILED$'], script);
  expect((await runProcess(said.argv, said.root)).exitCode).toBe(3);
  const kept = await said.run();
  expect(kept).toMatchObject({
    status: 'failed',
    failedStep: 'freeze',
    sourcesAt: '2026-01-31T10:00:00.000Z',
    stepsJudged: true,
  });
  expect(stepsOf(kept)).toEqual([
    ['names', 'passed'],
    ['freeze', 'failed'],
    ['look', 'passed'],
    ['last', 'skipped'],
  ]);

  /* Without the expression nobody can say it, and the record says that nobody can. */
  const silent = await counted(flags, script);
  await runProcess(silent.argv, silent.root);
  expect(await silent.run()).toMatchObject({ failedStep: 'last', stepsJudged: false });

  const well = await counted(
    [...flags, '--progress-failed', 'FAILED$'],
    'echo "end FAILED"; echo end; echo end; echo end',
  );
  const { exitCode, stderr } = await runProcess(well.argv, well.root);
  expect(exitCode).toBe(1);
  expect(stderr).toContain(
    'run-progress-step-failed: the command exited 0 and called names failed',
  );
});

test('a program that ends well before it did what it was to do has failed', async () => {
  const { argv, run, root } = await counted(
    [
      ...['--progress-match', '^frame', '--progress-total', '3'],
      ...['--progress-name', 'frame'],
    ],
    'echo frame; echo frame; echo other',
  );
  const { exitCode, stderr } = await runProcess(argv, root);
  expect(exitCode).toBe(1);
  expect(stderr).toContain('run-progress-incomplete: the command exited 0 with 2 of 3');
  const kept = await run();
  expect(kept).toMatchObject({ status: 'failed', failedStep: 'frame 3' });
  expect(stepsOf(kept)).toEqual([
    ['frame 1', 'passed'],
    ['frame 2', 'passed'],
    ['frame 3', 'failed'],
  ]);
});

test('named steps, and the exit code of the program itself', async () => {
  const { argv, run, root } = await counted(
    ['--progress-match', '^done ', '--progress-steps', 'read, convert, send'],
    'echo done read; exit 7',
  );
  expect((await runProcess(argv, root)).exitCode).toBe(7);
  expect(stepsOf(await run())).toEqual([
    ['read', 'passed'],
    ['convert', 'failed'],
    ['send', 'pending'],
  ]);
});

test.each([
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const)(
  'a reader sees the step of a working program, and %s cuts it there',
  async (signal, code) => {
    const { argv, progressRoot, run, root } = await counted(
      [
        '--progress-match',
        '([0-9]+)%',
        '--progress-total',
        '100',
        '--progress-name',
        '%',
      ],
      'printf "5%%\\r12%%\\r"; echo $$ > program.pid; exec sleep 600',
    );
    const child = spawnUnderTest([...argv], { cwd: root });
    const current = async () =>
      (await readRunProgressFiles(progressRoot).catch(() => []))[0]?.currentStep;
    await until(async () => (await current())?.name === '% 11–15');
    expect(await current()).toMatchObject({ number: 3, of: 20 });
    const pid = Number(await readFile(path.join(root, 'program.pid'), 'utf8'));
    child.kill(signal);
    expect(await child.exited).toBe(code);
    /* The program is in a group of its own, and goes with the run that started it. */
    expect(isProcessRunning(pid)).toBe(false);
    const kept = await run();
    expect(kept?.status).toBe('aborted');
    expect(stepsOf(kept)?.slice(0, 4)).toEqual([
      ['% 1–5', 'passed'],
      ['% 6–10', 'passed'],
      ['% 11–15', 'running'],
      ['% 16–20', 'pending'],
    ]);
  },
);

test('what a program leaves behind does not hold the run', async () => {
  const { argv, run, root } = await counted(
    ['--progress-match', '^one', '--progress-total', '1'],
    'sleep 30 & echo one',
  );
  const started = performance.now();
  expect((await runProcess(argv, root)).exitCode).toBe(0);
  expect(performance.now() - started).toBeLessThan(25_000);
  expect((await run())?.status).toBe('passed');
});

test('lines are counted across chunks, colours and bars, and never backwards', async () => {
  const progress = parseCountedProgress(
    new Map([
      ['--progress-match', '^at ([0-9]+)'],
      ['--progress-total', '9'],
    ]),
  );
  if (progress === null) throw new Error('the flags declare a count');
  const progressRoot = await tempRoot('run-lines-');
  const session = await openRunProgress({
    ...{ kind: 'build', label: 'film', progressRoot, environment: {} },
    steps: progress.steps.map(({ name }) => ({ name, wave: 1 })),
  });
  const lines = stepLines(progress, session);
  const bytes = new TextEncoder();
  const seen: number[] = [];
  const write = (text: string, channel: 'stdout' | 'stderr') => {
    lines.write(bytes.encode(text), channel);
    seen.push(lines.standing().done);
  };
  write('at 1\nat ', 'stdout');
  write('at 9', 'stderr');
  write('2\r\u001b[32mat 3\u001b[0m\r\nat 2\nnot at 8\n', 'stdout');
  expect(seen).toEqual([1, 1, 3]);
  await lines.end();
  expect(lines.standing().done).toBe(9);
  await session.finish('passed');
});

test('a line that names its step ends that one, and a step taken on later is kept too', async () => {
  const flags = [
    ...['--progress-match', '^(?:also )?done [0-9]+ (?<step>[\\w-]+)'],
    ...['--progress-failed', '^FAIL (?<step>[\\w-]+):'],
    ...['--progress-steps', 'names,freeze,look,last'],
  ];
  const said = await counted(
    flags,
    [
      'echo "done 1 look"; echo "FAIL freeze: 3 s"; echo "done 2 names"; echo "done 3 freeze"',
      'echo "also done 35 menu"; echo "FAIL sound: none"; echo "also done 36 sound"; exit 1',
    ].join('; '),
  );
  expect((await runProcess(said.argv, said.root)).exitCode).toBe(1);
  const kept = await said.run();
  expect(kept).toMatchObject({ failedStep: 'freeze', stepsJudged: true });
  /* The one it said nothing of is not passed, and nobody calls it failed. */
  expect(stepsOf(kept)).toEqual([
    ['names', 'passed'],
    ['freeze', 'failed'],
    ['look', 'passed'],
    ['last', 'skipped'],
    ['menu', 'passed'],
    ['sound', 'failed'],
  ]);

  const short = await counted(flags, 'echo "done 1 look"; echo "also done 5 menu"');
  const { exitCode, stderr } = await runProcess(short.argv, short.root);
  expect(exitCode).toBe(1);
  expect(stderr).toContain('run-progress-incomplete: the command exited 0 with 2 of 5');

  const whole = await counted(
    flags,
    'for n in last look freeze names menu; do echo "done 1 $n"; done',
  );
  expect((await runProcess(whole.argv, whole.root)).exitCode).toBe(0);
  expect(stepsOf(await whole.run())?.map(([, status]) => status)).toEqual(
    Array.from({ length: 5 }, () => 'passed'),
  );
});

test('half a declaration is refused before anything starts', () => {
  const parse = (...flags: [string, string][]) => parseCountedProgress(new Map(flags));
  expect(parse()).toBeNull();
  const match: [string, string] = ['--progress-match', 'x'];
  expect(() => parse(['--progress-total', '3'])).toThrow('--progress-match says');
  expect(() => parse(match)).toThrow('--progress-total <number>');
  expect(() =>
    parse(match, ['--progress-total', '3'], ['--progress-steps', 'a']),
  ).toThrow('one of --progress-total');
  expect(() => parse(match, ['--progress-total', '0'])).toThrow('whole number');
  expect(() => parse(match, ['--progress-steps', 'a,a'])).toThrow('different names');
  expect(() => parse(['--progress-match', '('], ['--progress-total', '1'])).toThrow(
    'no regular expression',
  );
  const { steps } = parse(match, ['--progress-total', '378']) ?? { steps: [] };
  expect(steps).toHaveLength(20);
  expect(steps[0]).toEqual({ name: 'step 1–18', upTo: 18 });
  expect(steps.at(-1)?.upTo).toBe(378);
});

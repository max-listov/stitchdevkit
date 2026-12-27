import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HeldNodeRun } from '../packages/sdk/release/src/node/held-run.ts';
import type { RunScratch } from '../packages/sdk/src/run-scratch.ts';
import type { runTerminalCommand } from '../packages/sdk/src/terminal-command.ts';
import { parseLcov } from '../scripts/coverage-floor.ts';
import { completeJunit, coverageResultsFile } from '../scripts/coverage-test-report.ts';
import {
  coveragePhases,
  DEFAULT_TEST_WORKERS,
  laneWorkers,
  runTestsWithCoverage,
  suiteTimingsFile,
  TEST_WORKERS_ENVIRONMENT,
  testWorkers,
} from '../scripts/coverage-test-run.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();
const SEPARATE_TEST_FILES = [
  'test/consumer-canary.test.ts',
  'test/packed-graph.test.ts',
  'test/native-protocol.test.ts',
  'test/install-matrix.test.ts',
  'test/update-matrix.test.ts',
  'test/public-bytes.test.ts',
];

async function fixture() {
  const root = await temp('devkit-coverage-command-');
  const coverage = path.join(root, 'coverage');
  const project = path.join(root, 'project');
  const files = [
    ...SEPARATE_TEST_FILES,
    'other/consumer-canary.test.ts',
    'test/ordinary.spec.ts',
  ];
  await mkdir(coverage);
  await mkdir(project);
  await writeFile(
    path.join(project, 'sample.ts'),
    [
      'export function choice(flag: boolean) {',
      '  if (flag) {',
      '    return 1;',
      '  }',
      '  return 2;',
      '}',
    ].join('\n'),
  );
  for (const [index, file] of files.entries()) {
    const modulePath = path.relative(path.dirname(file), 'sample.ts');
    await mkdir(path.dirname(path.join(project, file)), { recursive: true });
    await writeFile(
      path.join(project, file),
      [
        "import { test, expect } from 'bun:test';",
        `import { choice } from ${JSON.stringify(`./${modulePath}`)};`,
        'test(' +
          JSON.stringify(`case-${index}`) +
          ', () => expect(choice(' +
          (index < 3) +
          ')).toBe(' +
          (index < 3 ? 1 : 2) +
          '));',
        ...(index === 4 ? ["test.skip('needs a manager & fixture', () => {});"] : []),
      ].join('\n'),
    );
  }
  const events: string[] = [];
  let exceed: ((reason: string) => void | Promise<void>) | undefined;
  const scratch: RunScratch = {
    root,
    measure: async () => 0,
    assertWithinCeiling: async () => {
      events.push('assert');
    },
    release: async () => {},
    disarm: () => {},
    watchCeiling: (input) => {
      events.push('watch');
      exceed = input.onExceeded;
      return () => {
        events.push('unwatch');
      };
    },
  };
  return {
    root,
    coverage,
    project,
    files,
    scratch,
    events,
    exceed: async () => {
      await exceed?.('fixture-scratch-ceiling-exceeded');
    },
  };
}

test('actual Bun discovery partitions exact owning files once, preserves spec and adjacent names, and merges coverage', async () => {
  const setup = await fixture();
  await runTestsWithCoverage(setup.coverage, setup.scratch, null, {
    cwd: setup.project,
    separateFiles: SEPARATE_TEST_FILES,
    log: () => {},
  });
  const junit = await readFile(coverageResultsFile(setup.coverage), 'utf8');
  const report = completeJunit(junit);
  expect(report.files.map((file) => file.file).sort()).toEqual(setup.files.toSorted());
  expect(report.tests).toBe(setup.files.length + 1);
  expect(report.skipped).toEqual(['needs a manager & fixture']);
  for (let i = 0; i < setup.files.length; i += 1)
    expect(junit.split(`name="case-${i}"`)).toHaveLength(2);
  const lcov = await readFile(path.join(setup.coverage, 'lcov.info'), 'utf8');
  const sample = parseLcov(lcov).get('sample.ts');
  expect(sample).toBeDefined();
  expect(sample?.hit).toBe(sample?.found);
  expect(setup.events.filter((event) => event === 'watch')).toHaveLength(1);
  expect(setup.events.filter((event) => event === 'unwatch')).toHaveLength(1);
}, 30_000);

test('an actual failed heavy phase stops the run and publishes no combined success report', async () => {
  const setup = await fixture();
  await writeFile(
    path.join(setup.project, SEPARATE_TEST_FILES[0] ?? ''),
    "import {test} from 'bun:test';\ntest('intended phase failure',()=>{ throw new Error('fixed negative control'); });\n",
  );
  await expect(
    runTestsWithCoverage(setup.coverage, setup.scratch, null, {
      cwd: setup.project,
      separateFiles: SEPARATE_TEST_FILES,
      log: () => {},
    }),
  ).rejects.toThrow('exit code 1');
  await expect(readFile(coverageResultsFile(setup.coverage))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(
    readFile(path.join(setup.coverage, 'separate-1/results.xml')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
  expect(setup.events.filter((event) => event === 'watch')).toHaveLength(1);
  expect(setup.events.at(-1)).toBe('unwatch');
}, 30_000);

test('missing reports, abort and scratch overrun prevent every following phase, without renewing the watchdog', async () => {
  for (const reason of ['report', 'abort', 'ceiling']) {
    const setup = await fixture();
    const controller = new AbortController();
    let launches = 0;
    const execute: typeof runTerminalCommand = async () => {
      launches += 1;
      if (reason === 'abort') controller.abort(new Error('fixture external abort'));
      if (reason === 'ceiling') await setup.exceed();
      return 0;
    };
    await expect(
      runTestsWithCoverage(setup.coverage, setup.scratch, null, {
        cwd: setup.project,
        separateFiles: SEPARATE_TEST_FILES,
        execute,
        signal: controller.signal,
        log: () => {},
      }),
    ).rejects.toThrow(
      reason === 'abort'
        ? 'fixture external abort'
        : reason === 'ceiling'
          ? 'fixture-scratch-ceiling-exceeded'
          : 'ENOENT',
    );
    expect(launches).toBe(1);
    expect(setup.events.filter((event) => event === 'watch')).toHaveLength(1);
    expect(setup.events.at(-1)).toBe('unwatch');
    await expect(readFile(coverageResultsFile(setup.coverage))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }
});

test('duplicate or non-exact exclusions are refused before any test can be omitted', () => {
  for (const files of [['one.test.ts', 'one.test.ts'], ['../one.test.ts'], ['*.test.ts']])
    expect(() => coveragePhases('/tmp/owned-coverage', files)).toThrow('unique exact');
});

test('preparation shares the run watchdog, cancellation and scratch environment before any test starts', async () => {
  for (const failure of ['ceiling', 'abort', 'preparation']) {
    const setup = await fixture();
    const external = new AbortController();
    let launches = 0;
    let signal: AbortSignal | undefined;
    await expect(
      runTestsWithCoverage(setup.coverage, setup.scratch, null, {
        cwd: setup.project,
        signal: external.signal,
        prepare: async (input) => {
          signal = input.signal;
          expect(input.environment.TMPDIR).toBe(setup.root);
          expect(setup.events[0]).toBe('watch');
          if (failure === 'ceiling') await setup.exceed();
          if (failure === 'abort') external.abort(new Error('fixture preparation abort'));
          if (failure === 'preparation') throw new Error('fixture preparation failed');
          return {};
        },
        execute: async () => {
          launches++;
          return 0;
        },
        log: () => {},
      }),
    ).rejects.toThrow(
      failure === 'ceiling'
        ? 'fixture-scratch-ceiling-exceeded'
        : failure === 'abort'
          ? 'fixture preparation abort'
          : 'fixture preparation failed',
    );
    expect(launches).toBe(0);
    expect(signal?.aborted).toBe(failure !== 'preparation');
    expect(setup.events.filter((event) => event === 'watch')).toHaveLength(1);
    expect(setup.events.at(-1)).toBe('unwatch');
  }
});

const held = (cpuPercent: number): HeldNodeRun => ({
  unit: 'devkit-run-0123456789ab.scope',
  manager: 'system',
  scratchBytes: 1024,
  cpuPercent,
});

test('the run has the default workers outside a budget, and an operator names a count for one command', () => {
  expect(testWorkers({}, null)).toBe(DEFAULT_TEST_WORKERS);
  expect(testWorkers({ [TEST_WORKERS_ENVIRONMENT]: '' }, null)).toBe(
    DEFAULT_TEST_WORKERS,
  );
  expect(testWorkers({ [TEST_WORKERS_ENVIRONMENT]: '12' }, null)).toBe(12);
  for (const bad of ['0', '33', '2.5', 'many', '-1'])
    expect(() => testWorkers({ [TEST_WORKERS_ENVIRONMENT]: bad }, null)).toThrow(
      `test-workers-invalid: ${TEST_WORKERS_ENVIRONMENT} is "${bad}"`,
    );
});

test('inside a node budget the run has one worker per core it may use', () => {
  expect(testWorkers({}, held(1200))).toBe(12);
  expect(testWorkers({}, held(1000))).toBe(10);
  expect(testWorkers({}, held(400))).toBe(4);
  expect(testWorkers({}, held(50))).toBe(1);
  expect(testWorkers({}, held(10_000))).toBe(32);
  // The operator's count for one command still wins over the node's number.
  expect(testWorkers({ [TEST_WORKERS_ENVIRONMENT]: '3' }, held(1200))).toBe(3);
});

test('the native and installed lanes split one run budget and an override only lowers a share', () => {
  const split = (cpuPercent: number) => [
    laneWorkers('native', {}, held(cpuPercent)),
    laneWorkers('installed', {}, held(cpuPercent)),
  ];
  /* One worker per core, 2/3 native (8 native, 4 installed on 12 cores — balancing lanes below the 9-worker PID 1 contention cliff). */
  expect(split(1200)).toEqual([8, 4]);
  expect(split(600)).toEqual([4, 2]);
  expect(split(400)).toEqual([3, 1]);
  expect(split(100)).toEqual([1, 1]);
  /* Outside a node budget the lanes split the default worker count, as the suite takes it. */
  expect([laneWorkers('native', {}, null), laneWorkers('installed', {}, null)]).toEqual([
    5, 3,
  ]);
  const named = { [TEST_WORKERS_ENVIRONMENT]: '6' };
  expect(laneWorkers('native', named, held(1200))).toBe(6);
  expect(laneWorkers('installed', named, held(1200))).toBe(4);
  const fewer = { [TEST_WORKERS_ENVIRONMENT]: '2' };
  expect(laneWorkers('native', fewer, held(1200))).toBe(2);
  expect(laneWorkers('installed', fewer, held(1200))).toBe(2);
});

/* The file Bun schedules from: what a run measured, longest first, in the shape it reads. */
test("a run writes its file timings in the schedule file's shape, longest first", () => {
  const written = JSON.parse(
    suiteTimingsFile([
      { file: 'test/b.test.ts', seconds: 1.2344 },
      { file: 'test/a.test.ts', seconds: 9.5 },
      { file: 'test/c.test.ts', seconds: 1.2344 },
    ]),
  );
  expect(written.version).toBe(1);
  expect(Object.entries(written.files)).toEqual([
    ['test/a.test.ts', 9500],
    ['test/b.test.ts', 1234],
    ['test/c.test.ts', 1234],
  ]);
});

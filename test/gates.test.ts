import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  COMPILER_PLACE_CACHE_DIR_ENVIRONMENT,
  COMPILER_PROFILE_CWD_ENVIRONMENT,
} from '../packages/sdk/release/src/node/run-compiler-places.ts';
import {
  COMPILER_SLOT_COUNT_ENVIRONMENT,
  COMPILER_SLOT_LOG_ENVIRONMENT,
  COMPILER_SLOTS_ENVIRONMENT,
  COMPILER_WEIGHT_LOG_ENVIRONMENT,
  summarizeCompilerSlotLog,
} from '../packages/sdk/src/compiler-admission.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../packages/sdk/src/run-progress-contract.ts';
import { isolatedTestEnvironment } from '../scripts/coverage-test-run.ts';
import { GATE_SCRATCH_ENVIRONMENT } from '../scripts/gate-scratch-environment.ts';
import { GATE_STAGES, type GateStage, gateWaves } from '../scripts/gate-stages.ts';
import {
  formatGateTimings,
  gateStageCompilerProfileEnvironment,
  runGateStages,
  runScopePeakBytes,
} from '../scripts/gates.ts';
import {
  compilerSlotPrefix,
  parseCompilerSlotCommand,
} from './fixtures/compiler-slot-command.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const tempRoot = temporaryRoots();

/*
 * The gate used to be one shell line of `&&`, so a run had a verdict and no account of itself:
 * the log held the wall time of the test stage and the file times of nobody. A stage that
 * doubled in cost, or the one that reached the memory peak, could be found only by someone
 * running the stages by hand with a clock.
 *
 * It then ran the stages one after another, and a node that lets a run use twelve cores spent
 * most of the run with one of them busy. The stages that wait on nothing now run together, in
 * waves, and the order that matters is declared: a stage stands in a wave after the stage whose
 * work it uses.
 */
test('the stages are the ones the gate has always run, with the archive prepared before the suite needs it', () => {
  expect(gateWaves(GATE_STAGES).map((wave) => wave.map((entry) => entry.name))).toEqual([
    ['install:idempotent'],
    [
      'quality:policy',
      'quality:scan',
      'docs:check',
      'release:readiness',
      'biome:latest',
      'prepare:sdk',
      'check',
      'lint',
      'traffic-switch:check',
    ],
    ['test'],
    ['test:conformance', 'test:runtime-generations', 'test:native'],
    ['verify:sdk'],
  ]);
});

test('the install check runs alone, and every stage that uses the prepared archive stands after the one that prepares it', () => {
  const [first] = gateWaves(GATE_STAGES);
  expect(first?.map((entry) => entry.name)).toEqual(['install:idempotent']);
  const preparing = GATE_STAGES.find((entry) => entry.name === 'prepare:sdk');
  if (preparing === undefined)
    throw new Error('the gate has no stage that prepares the archive');
  const users = GATE_STAGES.filter((entry) => entry.usesPreparedSdk);
  expect(users.map((entry) => entry.name)).toEqual([
    'test',
    'test:conformance',
    'test:runtime-generations',
    'test:native',
    'verify:sdk',
  ]);
  for (const user of users) expect(user.wave, user.name).toBeGreaterThan(preparing.wave);
  /* The proof that the archive still describes the tree is the last thing the run does. */
  const verifying = GATE_STAGES.find((entry) => entry.name === 'verify:sdk');
  if (verifying === undefined)
    throw new Error('the gate has no stage that verifies the archive');
  for (const entry of GATE_STAGES)
    if (entry !== verifying) expect(entry.wave, entry.name).toBeLessThan(verifying.wave);
});

test('every stage is a package script that exists, and the gate runs through this runner', async () => {
  const root = JSON.parse(
    await readFile(path.resolve(import.meta.dir, '../package.json'), 'utf8'),
  );
  expect(root.scripts.gates).toBe('bun scripts/gates.ts');
  for (const stage of GATE_STAGES) {
    expect(stage.argv).toEqual(['bun', 'run', stage.name]);
    expect(root.scripts[stage.name], stage.name).toBeString();
  }
});

function clock(step: number): () => number {
  let tick = 0;
  return () => {
    tick += step;
    return tick;
  };
}

function stageOf(name: string, wave: number): GateStage {
  return { name, wave, argv: ['bun', 'run', name], usesPreparedSdk: false };
}

test('a green run runs every stage and records each one with its time and the peak after it', async () => {
  const ran: string[] = [];
  const peaks = [10, 20, 20, 20, 20, 20, 20, 20, 20, 30, 30, 30, 30, 30, 30];
  const { rows, waves, exitCode, wallSeconds } = await runGateStages(
    GATE_STAGES,
    async (entry) => {
      ran.push(entry.name);
      return 0;
    },
    async () => peaks.shift() ?? null,
    { now: clock(500), log: () => {} },
  );
  expect(exitCode).toBe(0);
  expect(ran.toSorted()).toEqual(GATE_STAGES.map((entry) => entry.name).toSorted());
  expect(rows.map((row) => row.stage)).toEqual(GATE_STAGES.map((entry) => entry.name));
  for (const row of rows) expect(row.seconds, row.stage).toBeGreaterThan(0);
  expect(wallSeconds).toBeGreaterThan(0);
  expect(rows.map((row) => row.scopePeakBytes)).toEqual([
    10, 20, 20, 20, 20, 20, 20, 20, 20, 30, 30, 30, 30, 30, 30,
  ]);
  /* One account per wave, in order; outside a run scope it is not measured, never zero. */
  expect(waves.map((wave) => wave.stages)).toEqual(
    gateWaves(GATE_STAGES).map((wave) => wave.map((entry) => entry.name)),
  );
  for (const wave of waves) {
    expect(wave.cpuSeconds).toBeNull();
    expect(wave.anonPeakBytes).toBeNull();
  }
});

test('the stages of a wave run together, and a wave starts when the one before it has ended', async () => {
  const events: string[] = [];
  const finish = new Map<string, () => void>();
  const overlapping = new Map<string, boolean>();
  const running = runGateStages(
    [stageOf('a', 0), stageOf('b', 1), stageOf('c', 1), stageOf('d', 2)],
    (entry, together) =>
      new Promise<number>((resolve) => {
        events.push(`start ${entry.name}`);
        overlapping.set(entry.name, together);
        finish.set(entry.name, () => {
          events.push(`end ${entry.name}`);
          resolve(0);
        });
      }),
    async () => null,
    { log: () => {} },
  );
  await until(() => events.length === 1, 5_000, 'the first wave started');
  expect(events).toEqual(['start a']);
  finish.get('a')?.();
  await until(() => events.length === 4, 5_000, 'both stages of the second wave started');
  expect(events).toEqual(['start a', 'end a', 'start b', 'start c']);
  finish.get('c')?.();
  await until(() => events.length === 5, 5_000, 'c ended');
  // sleeps: a few turns of the event loop, enough for d to have started if the wave were over.
  await Bun.sleep(5);
  /* The wave is not over while b runs, so d has not started. */
  expect(events.at(-1)).toBe('end c');
  finish.get('b')?.();
  await until(() => events.length === 7, 5_000, 'b ended and d started');
  expect(events.slice(-2)).toEqual(['end b', 'start d']);
  finish.get('d')?.();
  const { exitCode, rows } = await running;
  expect(exitCode).toBe(0);
  expect(rows.map((row) => row.stage)).toEqual(['a', 'b', 'c', 'd']);
  /* A stage alone has the terminal to itself; stages that share a wave share it, marked. */
  expect([...overlapping]).toEqual([
    ['a', false],
    ['b', true],
    ['c', true],
    ['d', false],
  ]);
});

test("a wave with failing stages runs to its end and then stops the run with the first failing stage's code", async () => {
  const ran: string[] = [];
  const stages = [
    stageOf('install', 0),
    stageOf('quality', 1),
    stageOf('docs', 1),
    stageOf('check', 1),
    stageOf('test', 2),
  ];
  const codes = new Map([
    ['quality', 4],
    ['docs', 3],
  ]);
  /* The third stage of the wave ends last, after both failures were recorded. */
  let failuresRecorded = () => {};
  const recorded = new Promise<void>((resolve) => {
    failuresRecorded = resolve;
  });
  const { rows, exitCode } = await runGateStages(
    stages,
    async (entry) => {
      if (entry.name === 'check') await recorded;
      ran.push(entry.name);
      if (entry.name === 'docs') failuresRecorded();
      return codes.get(entry.name) ?? 0;
    },
    async () => null,
    { log: () => {} },
  );
  /* The negative control: the stage after the failing wave never ran. */
  expect(ran).not.toContain('test');
  /* The last stage of the failing wave was waited for, and both failures are in the account. */
  expect(ran).toContain('check');
  expect(exitCode).toBe(4);
  expect(rows.map((row) => [row.stage, row.exitCode])).toEqual([
    ['install', 0],
    ['quality', 4],
    ['docs', 3],
    ['check', 0],
  ]);
});

test('a stage the runner cannot start is an error once its siblings have ended, not a verdict', async () => {
  const ended: string[] = [];
  const started = new Set<string>();
  let finishSibling = () => {};
  const siblingMayEnd = new Promise<void>((resolve) => {
    finishSibling = resolve;
  });
  let settled = false;
  /* Not `expect(...).rejects`: that waits for the promise inside the call, and this one is settled by the test. */
  const outcome = runGateStages(
    [stageOf('broken', 1), stageOf('sibling', 1), stageOf('later', 2)],
    async (entry) => {
      started.add(entry.name);
      if (entry.name === 'broken') throw new Error('spawn failed');
      await siblingMayEnd;
      ended.push(entry.name);
      return 0;
    },
    async () => null,
    { log: () => {} },
  ).then(
    () => null,
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  await until(() => started.size === 2, 5_000, 'both stages of the wave started');
  // sleeps: a few turns of the event loop, enough for the run to have given up if it did not wait.
  await Bun.sleep(5);
  expect(settled).toBe(false);
  finishSibling();
  const error = await outcome;
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof Error ? error.message : '').toBe('spawn failed');
  expect(ended).toEqual(['sibling']);
  /* The wave after it never started. */
  expect(started.has('later')).toBe(false);
});

test('the table names each stage, says when memory was not measured and states the wall time', () => {
  const table = formatGateTimings(
    [
      { stage: 'check', seconds: 4.25, exitCode: 0, scopePeakBytes: 2 * 1024 ** 3 },
      { stage: 'test', seconds: 300, exitCode: 0, scopePeakBytes: null },
    ],
    301.5,
  );
  expect(table).toContain('check');
  expect(table).toContain('2.00 GiB');
  expect(table).toContain('not measured here');
  expect(table).toContain('wall');
  expect(table).toContain('301.5s');
});

test('the scope peak is read only inside a run scope, and an unreadable one is not zero', async () => {
  const root = await tempRoot('gate-scope-peak-');
  const scope = '/dev.slice/dev-workload.slice/devkit-run-0123456789ab.scope';
  await mkdir(path.join(root, scope), { recursive: true });
  await writeFile(path.join(root, scope, 'memory.peak'), '3432394752\n');
  expect(await runScopePeakBytes(scope, root)).toBe(3_432_394_752);
  /* The controls: a cgroup that is not a run scope, no cgroup, and a scope whose file is missing. */
  expect(
    await runScopePeakBytes('/user.slice/user-1000.slice/session-3.scope', root),
  ).toBeNull();
  expect(await runScopePeakBytes(null, root)).toBeNull();
  expect(
    await runScopePeakBytes(
      '/dev.slice/dev-workload.slice/devkit-run-aaaaaaaaaaaa.scope',
      root,
    ),
  ).toBeNull();
});

test('isolated test environments strip the enclosing gate run-progress stream', () => {
  const env = isolatedTestEnvironment(
    {
      [RUN_PROGRESS_ENVIRONMENT]:
        '{"root":"/var/lib/stitchdevkit/run-admissions/run-progress"}',
    },
    '/tmp/scratch-example',
  );
  expect(env[RUN_PROGRESS_ENVIRONMENT]).toBeUndefined();
});

test('isolated test environments preserve enclosing compiler slots and strip gate compiler profile overrides', () => {
  const preserved = isolatedTestEnvironment(
    {
      [GATE_SCRATCH_ENVIRONMENT]: '/tmp/gate-scratch',
      [COMPILER_SLOTS_ENVIRONMENT]: '/tmp/run-places/places',
      [COMPILER_PROFILE_CWD_ENVIRONMENT]: '/repo/checkout',
      [COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]: '/cache/compiler-place-memory',
    },
    '/tmp/stage-scratch',
  );
  expect(preserved[COMPILER_SLOTS_ENVIRONMENT]).toBe('/tmp/run-places/places');
  expect(preserved[COMPILER_PROFILE_CWD_ENVIRONMENT]).toBeUndefined();
  expect(preserved[COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]).toBeUndefined();

  const fallback = isolatedTestEnvironment(
    {
      [GATE_SCRATCH_ENVIRONMENT]: '/tmp/gate-scratch',
    },
    '/tmp/stage-scratch',
  );
  expect(fallback[COMPILER_SLOTS_ENVIRONMENT]).toBe('/tmp/gate-scratch/compiler-slots');
});

test('gate stages pass profile cwd to every stage and account compiler cache only to unprivileged stages', () => {
  expect(
    gateStageCompilerProfileEnvironment({
      checkout: '/repo/checkout',
      requiresRoot: false,
      gateAccountCompilerCache: '/var/cache/account/compiler-place-memory',
    }),
  ).toEqual({
    [COMPILER_PROFILE_CWD_ENVIRONMENT]: '/repo/checkout',
    [COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]: '/var/cache/account/compiler-place-memory',
  });

  expect(
    gateStageCompilerProfileEnvironment({
      checkout: '/repo/checkout',
      requiresRoot: true,
      gateAccountCompilerCache: '/var/cache/account/compiler-place-memory',
    }),
  ).toEqual({
    [COMPILER_PROFILE_CWD_ENVIRONMENT]: '/repo/checkout',
    [COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]: undefined,
  });
});

test('compilerSlotPrefix forwards count, slot log and weight log across stripped release environments', async () => {
  const root = await tempRoot('compiler-slot-prefix-');
  const places = path.join(root, 'places');
  const slotLog = path.join(root, 'slot-log.jsonl');
  const weightLog = path.join(root, 'weights.jsonl');
  const prefix = compilerSlotPrefix({
    [COMPILER_SLOTS_ENVIRONMENT]: places,
    [COMPILER_SLOT_COUNT_ENVIRONMENT]: '2',
    [COMPILER_SLOT_LOG_ENVIRONMENT]: slotLog,
    [COMPILER_WEIGHT_LOG_ENVIRONMENT]: weightLog,
  });
  const parsed = parseCompilerSlotCommand(
    [...prefix.slice(2), 'bunx', 'tsc', '-p', 'tsconfig.json'],
    {},
  );
  expect(parsed.command).toEqual(['bunx', 'tsc', '-p', 'tsconfig.json']);
  expect(parsed.environment).toEqual({
    [COMPILER_SLOTS_ENVIRONMENT]: places,
    [COMPILER_SLOT_COUNT_ENVIRONMENT]: '2',
    [COMPILER_SLOT_LOG_ENVIRONMENT]: slotLog,
    [COMPILER_WEIGHT_LOG_ENVIRONMENT]: weightLog,
  });

  /* Positional form without flags still inherits ambient count and telemetry logs. */
  const positional = parseCompilerSlotCommand([places, 'bunx', 'tsc'], {
    [COMPILER_SLOT_COUNT_ENVIRONMENT]: '1',
    [COMPILER_SLOT_LOG_ENVIRONMENT]: slotLog,
    [COMPILER_WEIGHT_LOG_ENVIRONMENT]: weightLog,
  });
  expect(positional.command).toEqual(['bunx', 'tsc']);
  expect(positional.environment).toEqual({
    [COMPILER_SLOTS_ENVIRONMENT]: places,
    [COMPILER_SLOT_COUNT_ENVIRONMENT]: '1',
    [COMPILER_SLOT_LOG_ENVIRONMENT]: slotLog,
    [COMPILER_WEIGHT_LOG_ENVIRONMENT]: weightLog,
  });

  /* Real subprocess under a stripped environment still logs the slot hold. */
  const [executable, ...args] = [
    ...prefix,
    process.execPath,
    '-e',
    'console.log("slot-ok")',
  ];
  if (!executable) throw new Error('expected compiler slot prefix');
  const result = await runProcess([executable, ...args], root, {
    environment: { PATH: Bun.env.PATH ?? '/usr/bin:/bin', HOME: root },
    timeoutMs: 30_000,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('slot-ok');
  expect((await summarizeCompilerSlotLog(slotLog))?.calls).toBe(1);
});

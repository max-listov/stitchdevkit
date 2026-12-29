import { expect, test } from 'bun:test';
import type { HeldNodeRun } from 'stitchdevkit/release';
import {
  isolatedTestEnvironment,
  laneWorkers,
  TEST_WORKERS_ENVIRONMENT,
  testWorkers,
} from '../scripts/coverage-test-run.ts';
import {
  GATE_SELECTION_FILE_ENVIRONMENT,
  type GateSelection,
} from '../scripts/gate-selection.ts';
import {
  GATE_STAGES,
  type GateStage,
  gateLanes,
  gateStagesFor,
  gateWaves,
} from '../scripts/gate-stages.ts';
import { gateBudgetMode, runGateStages } from '../scripts/gates.ts';
import { until } from './fixtures/until.ts';

const held: HeldNodeRun = {
  unit: 'devkit-run-0123456789ab.scope',
  manager: 'system',
  scratchBytes: 1024,
  cpuPercent: 1200,
};
const stages = gateStagesFor('full', held, {});

test('a whole gate shares one worker budget without changing any command or its authority', () => {
  const identity = (entry: GateStage) => ({
    argv: entry.argv,
    root: entry.requiresRoot,
    prepared: entry.usesPreparedSdk,
  });
  const byName = (a: GateStage, b: GateStage) => a.name.localeCompare(b.name);
  expect(stages.toSorted(byName).map(identity)).toEqual(
    GATE_STAGES.toSorted(byName).map(identity),
  );
  const waves = gateWaves(stages);
  expect(waves.slice(0, 2)).toEqual(gateWaves(GATE_STAGES).slice(0, 2));
  expect(
    waves
      .slice(2)
      .map((wave) =>
        gateLanes(wave).map((lane) => lane.map((entry) => [entry.name, entry.workers])),
      ),
  ).toEqual([
    [
      [['test', 11]],
      [
        ['test:native', 3],
        ['test:runtime-generations', 3],
        ['test:conformance', undefined],
      ],
    ],
    [[['verify:sdk', undefined]]],
  ]);
  for (const entry of stages) {
    if (entry.workers === undefined) continue;
    const environment = { [TEST_WORKERS_ENVIRONMENT]: String(entry.workers) };
    const actual =
      entry.name === 'test'
        ? testWorkers(environment, held)
        : laneWorkers(
            entry.name === 'test:native' ? 'native' : 'installed',
            environment,
            held,
          );
    expect(actual).toBe(entry.workers);
    expect(
      isolatedTestEnvironment({
        ...environment,
        [GATE_SELECTION_FILE_ENVIRONMENT]: 'selection.json',
      })[TEST_WORKERS_ENVIRONMENT],
    ).toBeUndefined();
    expect(isolatedTestEnvironment(environment)[TEST_WORKERS_ENVIRONMENT]).toBe(
      String(actual),
    );
  }
});

test('a selective run, a smaller budget and explicit worker counts retain the separate waves', () => {
  expect(gateStagesFor('selective', held, {})).toEqual(GATE_STAGES);
  expect(gateStagesFor('full', null, {})).toEqual(GATE_STAGES);
  expect(gateStagesFor('full', { ...held, cpuPercent: 1199 }, {})).toEqual(GATE_STAGES);
  expect(gateStagesFor('full', held, { [TEST_WORKERS_ENVIRONMENT]: '6' })).toEqual(
    GATE_STAGES,
  );
  const [first] = stages;
  if (!first) throw new Error('Empty gate');
  expect(() => gateLanes([{ ...first, afterPrevious: true }])).toThrow(
    'Missing predecessor',
  );
  const selectiveScope = (input: {
    suite: string[];
    total: number;
    native: string[];
    nativeTotal: number;
    lane: string[];
    laneTotal: number;
  }): GateSelection => ({
    mode: 'selective',
    reason: 'selective-test',
    base: 'a'.repeat(40),
    source: { kind: 'release-tag', tag: 'v0.1.0' },
    changed: ['packages/sdk/release/src/engine/release.ts'],
    ...input,
  });
  expect(
    gateStagesFor(
      gateBudgetMode(
        selectiveScope({
          suite: ['a', 'b'],
          total: 10,
          native: ['n1', 'n2', 'n3', 'n4'],
          nativeTotal: 9,
          lane: [],
          laneTotal: 6,
        }),
      ),
      held,
      {},
    ),
  ).toEqual(stages);
  expect(
    gateStagesFor(
      gateBudgetMode(
        selectiveScope({
          suite: ['a', 'b'],
          total: 10,
          native: ['n1', 'n2', 'n3'],
          nativeTotal: 9,
          lane: ['l1', 'l2'],
          laneTotal: 6,
        }),
      ),
      held,
      {},
    ),
  ).toEqual(GATE_STAGES);
  const isolated = isolatedTestEnvironment({
    STITCHMUX_SESSION: 'session-a',
    STITCHMUX_ADDRESS: 'host:addr',
    CODEX_THREAD_ID: 'thread-1',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
    CLAUDECODE: '1',
    PATH: '/usr/bin',
  });
  expect(isolated.STITCHMUX_SESSION).toBeUndefined();
  expect(isolated.STITCHMUX_ADDRESS).toBeUndefined();
  expect(isolated.CODEX_THREAD_ID).toBeUndefined();
  expect(isolated.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
  expect(isolated.CLAUDECODE).toBeUndefined();
  expect(isolated.PATH).toBe('/usr/bin');
  const run = isolatedTestEnvironment({}, '/scratch');
  expect([
    run.BUN_JSC_useFTLJIT,
    run.BUN_JSC_numberOfGCMarkers,
    run.BUN_JSC_useConcurrentJIT,
  ]).toEqual(['false', '1', 'false']);
  // The Go collector is off only under a limit: without one a compiler would take all the memory.
  expect([run.GOGC, run.GOMEMLIMIT]).toEqual(['off', '2200MiB']);
  // A value the operator exports is kept, and outside a run nothing is set.
  const chosen = isolatedTestEnvironment({ BUN_JSC_useFTLJIT: 'true' }, '/scratch');
  expect(chosen.BUN_JSC_useFTLJIT).toBe('true');
  expect(isolated.BUN_JSC_useFTLJIT).toBeUndefined();
});

test('the native workers are reused in order while the suite runs, then verification waits for both', async () => {
  const files = stages.filter((entry) => entry.usesPreparedSdk);
  const finish = Promise.withResolvers<void>();
  const native = Promise.withResolvers<void>();
  const installed = Promise.withResolvers<void>();
  const events: string[] = [];
  const running = runGateStages(
    files,
    async (entry, overlapping) => {
      events.push(`start ${entry.name}`);
      expect(overlapping).toBe(entry.name !== 'verify:sdk');
      if (entry.name === 'test') await finish.promise;
      if (entry.name === 'test:native') await native.promise;
      if (entry.name === 'test:runtime-generations') await installed.promise;
      events.push(`end ${entry.name}`);
      return 0;
    },
    async () => null,
    { log: () => {} },
  );
  try {
    await until(() => events.includes('start test:native'), 5_000, 'native started');
    expect(events).toEqual(['start test', 'start test:native']);
    native.resolve();
    await until(
      () => events.includes('start test:runtime-generations'),
      5_000,
      'installed tests started',
    );
    expect(events.slice(2)).toEqual([
      'end test:native',
      'start test:runtime-generations',
    ]);
    installed.resolve();
    // Conformance follows the shorter reserved lane so the suite stays alone on the critical path.
    await until(
      () => events.includes('end test:conformance'),
      5_000,
      'conformance finished',
    );
    expect(events).not.toContain('end test');
    finish.resolve();
  } finally {
    native.resolve();
    installed.resolve();
    finish.resolve();
  }
  const { rows, exitCode } = await running;
  expect(exitCode).toBe(0);
  expect(rows.map((entry) => entry.stage)).toEqual(files.map((entry) => entry.name));
  expect(events).toEqual([
    'start test',
    'start test:native',
    'end test:native',
    'start test:runtime-generations',
    'end test:runtime-generations',
    'start test:conformance',
    'end test:conformance',
    'end test',
    'start verify:sdk',
    'end verify:sdk',
  ]);
});

test('a failed native stage stops its lane, waits for the suite and leaves verification unstarted', async () => {
  const failed = Promise.withResolvers<void>();
  const steps: string[] = [];
  const result = await runGateStages(
    stages.filter((entry) => entry.usesPreparedSdk),
    async (entry) => {
      if (entry.name === 'test') {
        await failed.promise;
        return 0;
      }
      return 13;
    },
    async () => null,
    {
      log: () => {},
      onStep: {
        async started(name) {
          steps.push(`start ${name}`);
        },
        async finished(name, outcome) {
          steps.push(`${outcome} ${name}`);
          if (name === 'test:native') failed.resolve();
        },
      },
    },
  );
  expect(result.exitCode).toBe(13);
  expect(result.rows.map((row) => [row.stage, row.exitCode])).toEqual([
    ['test', 0],
    ['test:native', 13],
  ]);
  expect(result.waves.map((wave) => wave.stages)).toEqual([['test', 'test:native']]);
  expect(steps).toEqual([
    'start test',
    'start test:native',
    'failed test:native',
    'passed test',
  ]);
});

test('a failed suite lets the native command finish without starting another stage', async () => {
  const failed = Promise.withResolvers<void>();
  const result = await runGateStages(
    stages.filter((entry) => entry.usesPreparedSdk),
    async (entry) => {
      if (entry.name === 'test') return 9;
      await failed.promise;
      return 0;
    },
    async () => null,
    {
      log: () => {},
      onStep: {
        async started() {},
        async finished(name) {
          if (name === 'test') failed.resolve();
        },
      },
    },
  );
  expect(result.exitCode).toBe(9);
  expect(result.rows.map((row) => [row.stage, row.exitCode])).toEqual([
    ['test', 9],
    ['test:native', 0],
  ]);
});

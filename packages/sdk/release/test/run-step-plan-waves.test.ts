import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeRunProgress } from 'stitchdevkit/release/run-observation';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { WAVE_CONCURRENCY_ENV } from '../../src/wave-runner.ts';
import type { HeldNodeRun } from '../src/node/held-run.ts';
import { readRunStepPlan, runStepPlanInNodePlace } from '../src/node/run-step-plan.ts';

const tempRoot = temporaryRoots();
const RUNTIME = process.execPath;
const UNTIL_MODULE = new URL('../../../../test/fixtures/until.ts', import.meta.url)
  .pathname;

const HELD_PLACE: HeldNodeRun = {
  unit: 'devkit-run-0123456789ab.scope',
  manager: 'system',
  scratchBytes: null,
  cpuPercent: 100,
};

describe('run-step-plan/v1 parallel waves', () => {
  test('readRunStepPlan validates wave ordering, partial wave refusal, duplicate names and maxConcurrency bounds', async () => {
    const dir = await tempRoot('step-plan-schema-');
    const writePlan = async (name: string, body: unknown) => {
      const file = path.join(dir, `${name}.json`);
      await writeFile(file, JSON.stringify(body));
      return file;
    };

    const valid = await readRunStepPlan(
      await writePlan('valid', {
        schema: 'run-step-plan/v1',
        maxConcurrency: 3,
        steps: [
          { name: 'lint', argv: ['bun', 'run', 'lint'], wave: 1 },
          { name: 'check', argv: ['bun', 'run', 'check'], wave: 1 },
          { name: 'test', argv: ['bun', 'test'], wave: 5 },
        ],
      }),
    );
    expect(valid.maxConcurrency).toBe(3);
    expect(valid.steps).toHaveLength(3);

    await expect(
      readRunStepPlan(
        await writePlan('dup-name', {
          schema: 'run-step-plan/v1',
          steps: [
            { name: 'dup', argv: ['true'], wave: 1 },
            { name: 'dup', argv: ['true'], wave: 2 },
          ],
        }),
      ),
    ).rejects.toThrow('duplicate step name');

    await expect(
      readRunStepPlan(
        await writePlan('partial-wave', {
          schema: 'run-step-plan/v1',
          steps: [
            { name: 'a', argv: ['true'], wave: 1 },
            { name: 'b', argv: ['true'] },
          ],
        }),
      ),
    ).rejects.toThrow('either every step declares wave or none do');

    await expect(
      readRunStepPlan(
        await writePlan('decreasing-wave', {
          schema: 'run-step-plan/v1',
          steps: [
            { name: 'a', argv: ['true'], wave: 2 },
            { name: 'b', argv: ['true'], wave: 1 },
          ],
        }),
      ),
    ).rejects.toThrow('must not decrease');

    await expect(
      readRunStepPlan(
        await writePlan('bad-concurrency', {
          schema: 'run-step-plan/v1',
          maxConcurrency: 33,
          steps: [{ name: 'a', argv: ['true'] }],
        }),
      ),
    ).rejects.toThrow();
  });

  test('executes parallel waves concurrently with real processes, honors per-step cwd and normalizes sparse waves in run-progress/v1', async () => {
    const dir = await tempRoot('step-plan-parallel-');
    const progressRoot = path.join(dir, 'progress');
    const subA = path.join(dir, 'pkg-a');
    const subB = path.join(dir, 'pkg-b');
    await mkdir(subA, { recursive: true });
    await mkdir(subB, { recursive: true });
    const aReady = path.join(dir, 'a.ready');
    const bReady = path.join(dir, 'b.ready');
    const aCwd = path.join(dir, 'a.cwd');
    const bCwd = path.join(dir, 'b.cwd');

    const aScript = path.join(dir, 'a.ts');
    const bScript = path.join(dir, 'b.ts');
    await writeFile(
      aScript,
      `import { until } from ${JSON.stringify(UNTIL_MODULE)};
await Bun.write(${JSON.stringify(aReady)}, Bun.env[${JSON.stringify(WAVE_CONCURRENCY_ENV)}] ?? '');
await until(() => Bun.file(${JSON.stringify(bReady)}).exists(), 15_000);
await Bun.write(${JSON.stringify(aCwd)}, process.cwd());
`,
    );
    await writeFile(
      bScript,
      `import { until } from ${JSON.stringify(UNTIL_MODULE)};
await Bun.write(${JSON.stringify(bReady)}, Bun.env[${JSON.stringify(WAVE_CONCURRENCY_ENV)}] ?? '');
await until(() => Bun.file(${JSON.stringify(aReady)}).exists(), 15_000);
await Bun.write(${JSON.stringify(bCwd)}, process.cwd());
`,
    );

    const planFile = path.join(dir, 'plan.json');
    await writeFile(
      planFile,
      JSON.stringify({
        schema: 'run-step-plan/v1',
        maxConcurrency: 2,
        steps: [
          { name: 'pkg-a', argv: [RUNTIME, aScript], cwd: subA, wave: 1 },
          { name: 'pkg-b', argv: [RUNTIME, bScript], cwd: subB, wave: 1 },
          { name: 'final', argv: [RUNTIME, '-e', 'process.exit(0)'], wave: 7 },
        ],
      }),
    );

    const outcome = await runStepPlanInNodePlace({
      plan: await readRunStepPlan(planFile),
      label: 'parallel-plan',
      kind: 'gate',
      projectId: 'sample-app',
      runtimeMaxSeconds: 120,
      progressRoot,
      report: () => {},
      deps: {
        held: () => HELD_PLACE,
      },
    });
    expect(outcome).toEqual({ status: 'ran', exitCode: 0 });
    expect(await readFile(aReady, 'utf8')).toBe('2');
    expect(await readFile(bReady, 'utf8')).toBe('2');
    expect(path.basename(await readFile(aCwd, 'utf8'))).toBe('pkg-a');
    expect(path.basename(await readFile(bCwd, 'utf8'))).toBe('pkg-b');

    const snapshot = await readNodeRunProgress({ progressRoot });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.runs).toHaveLength(1);
      expect(snapshot.runs[0]?.totalWaves).toBe(2);
      expect(snapshot.runs[0]?.status).toBe('passed');
      expect(
        snapshot.runs[0]?.steps.map((step) => [step.name, step.wave, step.status]),
      ).toEqual([
        ['pkg-a', 1, 'passed'],
        ['pkg-b', 1, 'passed'],
        ['final', 2, 'passed'],
      ]);
    }
  }, 30_000);

  test('deps.execute runs parallel wave steps bounded by maxConcurrency and records failed/skipped/pending states', async () => {
    const dir = await tempRoot('step-plan-mock-fail-');
    const progressRoot = path.join(dir, 'progress');
    const planFile = path.join(dir, 'plan.json');
    await writeFile(
      planFile,
      JSON.stringify({
        schema: 'run-step-plan/v1',
        maxConcurrency: 2,
        steps: [
          { name: 'slow-peer', argv: ['slow'], wave: 1 },
          { name: 'boom', argv: ['boom'], wave: 1 },
          { name: 'wave-two', argv: ['later'], wave: 2 },
        ],
      }),
    );

    const seenEnv = new Map<string, string>();
    let markSlowStarted: (() => void) | null = null;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    const outcome = await runStepPlanInNodePlace({
      plan: await readRunStepPlan(planFile),
      label: 'mock-fail-plan',
      kind: 'test',
      projectId: 'sample-app',
      runtimeMaxSeconds: 120,
      progressRoot,
      report: () => {},
      deps: {
        held: () => HELD_PLACE,
        execute: async (argv, env, signal) => {
          const name = argv[0] ?? '';
          if (env !== 'ambient') {
            seenEnv.set(name, env.declared[WAVE_CONCURRENCY_ENV] ?? '');
          }
          if (name === 'boom') {
            await slowStarted;
            return 3;
          }
          markSlowStarted?.();
          return await new Promise<number>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(signal.reason ?? new Error('aborted')),
              { once: true },
            );
          });
        },
      },
    });
    expect(outcome).toEqual({ status: 'ran', exitCode: 3 });
    expect(seenEnv.get('boom')).toBe('2');
    expect(seenEnv.get('slow')).toBe('2');

    const snapshot = await readNodeRunProgress({ progressRoot });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.runs[0]?.status).toBe('failed');
      expect(snapshot.runs[0]?.failedStep).toBe('boom');
      expect(snapshot.runs[0]?.steps.map((step) => [step.name, step.status])).toEqual([
        ['slow-peer', 'skipped'],
        ['boom', 'failed'],
        ['wave-two', 'pending'],
      ]);
    }
  }, 30_000);

  test('granted run with wrapper re-enters once into a 0600 temp plan file for parallel waves, passes task, and runs sequential plans directly', async () => {
    const dir = await tempRoot('step-plan-reentry-');
    const parallelPlanFile = path.join(dir, 'parallel.json');
    await writeFile(
      parallelPlanFile,
      JSON.stringify({
        schema: 'run-step-plan/v1',
        maxConcurrency: 2,
        steps: [
          { name: 'a', argv: ['echo', 'a'], wave: 1 },
          { name: 'b', argv: ['echo', 'b'], wave: 1 },
        ],
      }),
    );

    const seenTasks: Array<string | null | undefined> = [];
    const seenArgvs: Array<readonly string[]> = [];
    const observed: {
      tempPlanPath: string | null;
      mode: number | null;
      planJson: unknown;
    } = { tempPlanPath: null, mode: null, planJson: null };

    const parallelOutcome = await runStepPlanInNodePlace({
      plan: await readRunStepPlan(parallelPlanFile),
      label: 'reentry-parallel',
      kind: 'gate',
      projectId: 'sample-app',
      task: 'task-42',
      memoryMb: 2048,
      runtimeMaxSeconds: 120,
      report: () => {},
      deps: {
        held: () => null,
        disk: null,
        take: async (takeInput) => {
          seenTasks.push(takeInput.task);
          return {
            status: 'granted',
            held: HELD_PLACE,
            wrapper: ['systemd-run', '--scope', '--unit=devkit-run-test.scope'],
            memoryMb: 2048,
            release: async () => {},
          };
        },
        stop: async (scope) => ({ status: 'absent', unit: scope.unit }),
        execute: async (argv) => {
          seenArgvs.push(argv);
          const planIdx = argv.indexOf('--plan');
          const tempPlan = planIdx >= 0 ? (argv[planIdx + 1] ?? null) : null;
          observed.tempPlanPath = tempPlan;
          if (tempPlan !== null) {
            observed.mode = (await stat(tempPlan)).mode & 0o777;
            observed.planJson = JSON.parse(await readFile(tempPlan, 'utf8'));
          }
          return 0;
        },
      },
    });
    expect(parallelOutcome).toEqual({ status: 'ran', exitCode: 0 });
    expect(seenTasks).toEqual(['task-42']);
    expect(seenArgvs).toHaveLength(1);
    expect(seenArgvs[0]?.slice(0, 3)).toEqual([
      'systemd-run',
      '--scope',
      '--unit=devkit-run-test.scope',
    ]);
    expect(seenArgvs[0]).toContain('--label');
    expect(seenArgvs[0]).toContain('reentry-parallel');
    expect(seenArgvs[0]).toContain('--kind');
    expect(seenArgvs[0]).toContain('gate');
    expect(seenArgvs[0]).toContain('--project');
    expect(seenArgvs[0]).toContain('sample-app');
    expect(seenArgvs[0]).toContain('--task');
    expect(seenArgvs[0]).toContain('task-42');
    expect(seenArgvs[0]).toContain('--memory-mb');
    expect(seenArgvs[0]).toContain('2048');
    expect(observed.mode).toBe(0o600);
    expect(observed.planJson).toMatchObject({
      schema: 'run-step-plan/v1',
      maxConcurrency: 2,
    });
    expect(observed.tempPlanPath).not.toBeNull();
    if (observed.tempPlanPath !== null) {
      expect(await Bun.file(observed.tempPlanPath).exists()).toBe(false);
    }

    /* Negative control: sequential plan with wrapper does not re-enter. */
    const sequentialPlanFile = path.join(dir, 'sequential.json');
    await writeFile(
      sequentialPlanFile,
      JSON.stringify({
        schema: 'run-step-plan/v1',
        steps: [
          { name: 'one', argv: ['echo', 'one'] },
          { name: 'two', argv: ['echo', 'two'] },
        ],
      }),
    );
    const sequentialArgvs: Array<readonly string[]> = [];
    const seqOutcome = await runStepPlanInNodePlace({
      plan: await readRunStepPlan(sequentialPlanFile),
      label: 'seq-plan',
      kind: 'test',
      projectId: 'sample-app',
      runtimeMaxSeconds: 120,
      progressRoot: path.join(dir, 'seq-progress'),
      report: () => {},
      deps: {
        held: () => null,
        disk: null,
        take: async () => ({
          status: 'granted',
          held: HELD_PLACE,
          wrapper: ['systemd-run', '--scope'],
          memoryMb: null,
          release: async () => {},
        }),
        stop: async (scope) => ({ status: 'absent', unit: scope.unit }),
        execute: async (argv) => {
          sequentialArgvs.push(argv);
          return 0;
        },
      },
    });
    expect(seqOutcome).toEqual({ status: 'ran', exitCode: 0 });
    expect(sequentialArgvs).toEqual([
      ['systemd-run', '--scope', 'echo', 'one'],
      ['systemd-run', '--scope', 'echo', 'two'],
    ]);
  }, 30_000);
});

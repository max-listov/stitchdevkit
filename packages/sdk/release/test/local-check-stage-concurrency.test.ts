import { expect, spyOn, test } from 'bun:test';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { runBuildResourceCommand } from '../src/build/build-resource-command.ts';
import { buildExecution } from '../src/build/build-resource-context.ts';
import { BuildResourcePolicySchema } from '../src/build/build-resource-contract.ts';
import type {
  CapturedCommand,
  StageCaptureInput,
  StageOperatorInput,
} from '../src/engine/command.ts';
import { runLocalReleaseCheck } from '../src/runner/local-check.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const command = await loadOnDemand(() => import('../src/engine/command.ts'));
const ids = ['first', 'second', 'third'];
const synthetic = (id: string) => ({
  executable: 'bun',
  args: ['-e', `'local-wave:${id}'`],
});

/** Run the actual snapshot/install/gate/build/cleanup path, isolating its scheduler from native admission. */
async function observe(
  limit: number | undefined | 'no-context',
  options: { final?: boolean; failures?: Map<string, Error>; cancel?: boolean } = {},
) {
  const fixture = await createLoopbackDeployFixture();
  const project = boundReleaseProject({
    ...fixture.config.project,
    componentCommands: {
      gates: { check: { ...synthetic('check'), phase: 'validate', dependsOn: [] } },
      builds: {
        ...Object.fromEntries(ids.map((id) => [id, synthetic(id)])),
        ...(options.final ? { final: { ...synthetic('final'), dependsOn: ids } } : {}),
      },
    },
  });
  const policy = BuildResourcePolicySchema.parse({
    memoryMb: 512,
    cpuPercent: 100,
    tasksMax: 128,
    servingMemoryMb: 128,
    waitSeconds: 5,
    runSeconds: 10,
    defaultClass: 'build',
    classes: { build: { memoryMb: 512, cpuPercent: 100, tasksMax: 128, slots: 1 } },
    ...(typeof limit === 'number' ? { stageConcurrency: limit } : {}),
  });
  const controller = new AbortController();
  const calls: string[] = [];
  const finished: string[] = [];
  let active = 0;
  let peak = 0;
  let gateFinished = false;
  let cancellationChecks = 0;
  let payloads = 0;
  let success = false;
  let error: unknown;
  const original = command.runStageCommand;
  async function operator(input: StageOperatorInput): Promise<void> {
    const id = /^'local-wave:([a-z]+)'$/.exec(input.args[1] ?? '')?.[1];
    if (input.args[0] !== '-e' || !id) {
      // Real fixture commands stay real, without opening a synthetic native build frame.
      return buildExecution.exit(() => original(input));
    }
    if (id === 'check') {
      gateFinished = true;
      return;
    }
    expect(gateFinished).toBe(true);
    calls.push(id);
    if (options.cancel) {
      controller.abort();
      // Linux admission reaches the real cancellation check before any host access.
      await runBuildResourceCommand(input, async () => {
        payloads += 1;
      });
    }
    active += 1;
    peak = Math.max(peak, active);
    try {
      if (id === 'final') expect(finished).toEqual(ids);
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      const failure = options.failures?.get(id);
      if (failure) throw failure;
    } finally {
      active -= 1;
      finished.push(id);
    }
  }
  function intercept(input: StageOperatorInput): Promise<void>;
  function intercept(input: StageCaptureInput): Promise<CapturedCommand>;
  function intercept(
    input: StageOperatorInput | StageCaptureInput,
  ): Promise<void> | Promise<CapturedCommand> {
    if (input.output === 'operator') return operator(input);
    return buildExecution.exit(() => original(input));
  }
  const runner = spyOn(command, 'runStageCommand').mockImplementation(intercept);
  const run = async () => {
    try {
      const result = await runLocalReleaseCheck({
        project,
        projectRoot: fixture.projectRoot,
      });
      expect(result).toMatchObject({ kind: 'local-check', transferable: false });
      success = true;
    } catch (caught) {
      error = caught;
    }
  };
  try {
    if (limit === 'no-context') await run();
    else
      await buildExecution.run(
        {
          policy,
          stateRoot: '/unused-local-stage-scheduler',
          platform: 'linux',
          assertNotCancelled: async () => {
            cancellationChecks += 1;
            controller.signal.throwIfAborted();
          },
        },
        run,
      );
  } finally {
    runner.mockRestore();
  }
  return { success, error, calls, finished, peak, cancellationChecks, payloads };
}

const limits: (number | undefined | 'no-context')[] = [1, 2, undefined, 'no-context'];
for (const limit of limits) {
  test(`local check builds respect node concurrency ${limit ?? 'undefined'}`, async () => {
    const seen = await observe(limit);
    expect(seen.error).toBeUndefined();
    expect(seen.success).toBe(true);
    expect(seen.calls).toEqual(ids);
    expect(seen.finished).toEqual(ids);
    expect(seen.peak).toBe(typeof limit === 'number' ? limit : ids.length);
  });
}

test('local check preserves the dependency barrier with bounded builds', async () => {
  const seen = await observe(2, { final: true });
  expect(seen.error).toBeUndefined();
  expect(seen.success).toBe(true);
  expect(seen.calls).toEqual([...ids, 'final']);
  expect(seen.finished).toEqual([...ids, 'final']);
  expect(seen.peak).toBe(2);
});

test('one failed bounded build preserves its error identity and completes independent builds', async () => {
  const failure = new Error('first build failed');
  const seen = await observe(1, { failures: new Map([['first', failure]]), final: true });
  expect(seen.success).toBe(false);
  expect(seen.error).toBe(failure);
  expect(seen.calls).toEqual(ids);
  expect(seen.finished).toEqual(ids);
});

test('multiple failed bounded builds aggregate reasons and refuse the next wave', async () => {
  const first = new Error('first build failed');
  const third = new Error('third build failed');
  const seen = await observe(2, {
    failures: new Map([
      ['first', first],
      ['third', third],
    ]),
    final: true,
  });
  expect(seen.success).toBe(false);
  expect(seen.error).toBeInstanceOf(AggregateError);
  if (!(seen.error instanceof AggregateError)) throw new Error('Expected aggregate');
  expect(seen.error.errors).toEqual([first, third]);
  expect(seen.calls).toEqual(ids);
  expect(seen.finished).toEqual(ids);
});

test('queued local builds reach real cancellation admission before payload', async () => {
  const seen = await observe(1, { cancel: true, final: true });
  expect(seen.success).toBe(false);
  expect(seen.error).toBeInstanceOf(AggregateError);
  expect(seen.calls).toEqual(ids);
  expect(seen.cancellationChecks).toBe(3);
  expect(seen.payloads).toBe(0);
  expect(seen.peak).toBe(0);
});

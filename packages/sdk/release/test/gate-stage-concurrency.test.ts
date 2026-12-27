import { expect, spyOn, test } from 'bun:test';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { runBuildResourceCommand } from '../src/build/build-resource-command.ts';
import { buildExecution } from '../src/build/build-resource-context.ts';
import { BuildResourcePolicySchema } from '../src/build/build-resource-contract.ts';
import type { ReleaseGateCommand } from '../src/contract/commands.ts';
import type {
  CapturedCommand,
  StageCaptureInput,
  StageOperatorInput,
} from '../src/engine/command.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import {
  executeEveryReleaseGate,
  executeReleaseGates,
  runReleaseGateBatches,
  sealed,
} from '../src/plan/gate-execution.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const command = await loadOnDemand(() => import('../src/engine/command.ts'));

function gate(id: string, extra: Partial<ReleaseGateCommand> = {}): ReleaseGateCommand {
  return { executable: 'bun', args: [id], phase: 'validate', dependsOn: [], ...extra };
}

function fixture(gates: Record<string, ReleaseGateCommand>) {
  const project = boundReleaseProject({
    ...portableProject,
    componentCommands: { gates, builds: {} },
  });
  const plan = planComponentRelease({
    graph: {
      schemaVersion: 2,
      universalGates: Object.keys(gates),
      universalProbes: ['public-web'],
      components: [{ id: 'application', inputs: ['**'], processes: [] }],
    },
    gateDefinitions: gates,
    changedPaths: ['application.ts'],
  });
  return { project, plan, projectRoot: '/unused-stage-scheduler-fixture' };
}

/** Observe the real gate scheduler, separately from class/cgroup admission. */
async function observe<T>(
  limit: number | undefined,
  run: () => Promise<T>,
  options: { fail?: string[]; cancel?: boolean; prerequisites?: string[] } = {},
) {
  const calls: string[] = [];
  const finished: string[] = [];
  let active = 0;
  let peak = 0;
  const activeByDomain = new Map<string, number>();
  const peakByDomain = new Map<string, number>();
  let payloads = 0;
  let cancellationChecks = 0;
  const controller = new AbortController();
  const policy = BuildResourcePolicySchema.parse({
    memoryMb: 512,
    cpuPercent: 100,
    tasksMax: 128,
    servingMemoryMb: 128,
    waitSeconds: 5,
    runSeconds: 10,
    defaultClass: 'build',
    classes: { build: { memoryMb: 512, cpuPercent: 100, tasksMax: 128, slots: 1 } },
    ...(limit === undefined ? {} : { stageConcurrency: limit }),
  });
  async function operator(input: StageOperatorInput): Promise<void> {
    const id = input.args.at(-1) ?? 'unknown';
    calls.push(id);
    if (options.cancel) {
      if (calls.length === 1) controller.abort();
      // Exercise the actual cancellation check, before any native scope or payload.
      await runBuildResourceCommand(input, async () => {
        payloads += 1;
      });
    }
    active += 1;
    peak = Math.max(peak, active);
    const domain = id.split('-')[0] ?? id;
    const domainActive = (activeByDomain.get(domain) ?? 0) + 1;
    activeByDomain.set(domain, domainActive);
    peakByDomain.set(domain, Math.max(peakByDomain.get(domain) ?? 0, domainActive));
    try {
      if (id === 'final') expect(finished).toEqual(options.prerequisites ?? []);
      // A microtask boundary proves overlap without a timing/sleep threshold.
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      if (options.fail?.includes(id)) throw new Error(`failure ${id}`);
      return;
    } finally {
      active -= 1;
      activeByDomain.set(domain, (activeByDomain.get(domain) ?? 0) - 1);
      finished.push(id);
    }
  }
  function intercept(input: StageOperatorInput): Promise<void>;
  function intercept(input: StageCaptureInput): Promise<CapturedCommand>;
  function intercept(
    input: StageOperatorInput | StageCaptureInput,
  ): Promise<void> | Promise<CapturedCommand> {
    if (input.output !== 'operator')
      throw new Error('unexpected capture in gate fixture');
    return operator(input);
  }
  const runner = spyOn(command, 'runStageCommand').mockImplementation(intercept);
  let result: T | undefined;
  let error: unknown;
  try {
    result = await buildExecution.run(
      {
        policy,
        stateRoot: '/unused-stage-scheduler-state',
        // The cancellation control enters Linux admission and aborts before host access.
        platform: 'linux',
        assertNotCancelled: async () => {
          cancellationChecks += 1;
          controller.signal.throwIfAborted();
        },
      },
      run,
    );
  } catch (caught) {
    error = caught;
  } finally {
    runner.mockRestore();
  }
  return {
    result,
    error,
    calls,
    finished,
    peak,
    payloads,
    cancellationChecks,
    peakByDomain: Object.fromEntries(peakByDomain),
  };
}

const independent = Object.fromEntries(
  ['source', 'target'].flatMap((execution) =>
    Array.from({ length: 3 }, (_, index) => {
      const id = `${execution}-${index}`;
      return [id, gate(id, { execution: execution === 'source' ? 'source' : 'target' })];
    }),
  ),
);

const modes: Array<'source' | 'target' | 'all'> = ['source', 'target', 'all'];
for (const mode of modes) {
  for (const limit of [1, 2, undefined]) {
    test(`${mode} gates respect node concurrency ${limit ?? 'undeclared'}`, async () => {
      const input = fixture(independent);
      const expected = Object.keys(independent).filter(
        (id) => mode === 'all' || id.startsWith(mode),
      );
      const observed = await observe(limit, () =>
        mode === 'all'
          ? executeEveryReleaseGate({
              project: input.project,
              projectRoot: input.projectRoot,
            })
          : executeReleaseGates({ ...input, executing: mode }),
      );
      expect(observed.error).toBeUndefined();
      expect(observed.peak).toBe(limit ?? expected.length);
      expect(observed.calls).toEqual(expected);
      expect(observed.finished).toEqual(expected);
      expect(observed.result?.gates).toEqual(expected);
      if (!observed.result) throw new Error('gate evidence missing');
      expect(sealed(observed.result)).toBe(true);
    });
  }
}

test('concurrent execution contexts retain their own node limits', async () => {
  const input = fixture(independent);
  const observed = await observe(2, async () => {
    const context = buildExecution.getStore();
    if (!context?.policy) throw new Error('node fixture context missing');
    return Promise.all([
      buildExecution.run(
        { ...context, policy: { ...context.policy, stageConcurrency: 1 } },
        () => runReleaseGateBatches({ ...input, executing: 'source' }),
      ),
      buildExecution.run(
        { ...context, policy: { ...context.policy, stageConcurrency: 3 } },
        () => runReleaseGateBatches({ ...input, executing: 'target' }),
      ),
    ]);
  });
  expect(observed.error).toBeUndefined();
  expect(observed.peakByDomain).toEqual({ source: 1, target: 3 });
  expect(observed.calls.toSorted()).toEqual(Object.keys(independent));
});

test('an executor without node context keeps the unbounded default', async () => {
  const input = fixture(independent);
  const observed = await observe(1, () =>
    buildExecution.exit(() =>
      executeEveryReleaseGate({ project: input.project, projectRoot: input.projectRoot }),
    ),
  );
  expect(observed.error).toBeUndefined();
  expect(observed.peak).toBe(6);
  expect(observed.calls).toEqual(Object.keys(independent));
});

test('a dependent wave starts after every bounded prerequisite finishes', async () => {
  const input = fixture({
    left: gate('left'),
    right: gate('right'),
    third: gate('third'),
    final: gate('final', { dependsOn: ['left', 'right', 'third'] }),
  });
  const expected = ['left', 'right', 'third'];
  const observed = await observe(2, () => runReleaseGateBatches(input), {
    prerequisites: expected,
  });
  expect(observed.error).toBeUndefined();
  expect(observed.peak).toBe(2);
  expect(observed.calls).toEqual([...expected, 'final']);
  expect(observed.result).toEqual([...expected, 'final']);
});

test('bounded failures collect every independent gate and stop the next wave', async () => {
  const input = fixture({
    left: gate('left'),
    right: gate('right'),
    third: gate('third'),
    final: gate('final', { dependsOn: ['left', 'right', 'third'] }),
  });
  const observed = await observe(1, () => runReleaseGateBatches(input), {
    fail: ['left', 'third'],
  });
  expect(observed.calls).toEqual(['left', 'right', 'third']);
  expect(observed.error).toBeInstanceOf(AggregateError);
  if (!(observed.error instanceof AggregateError)) throw new Error('aggregate missing');
  expect(observed.error.errors.map((error) => error.message)).toEqual([
    'failure left',
    'failure third',
  ]);
});

test('queued gates preserve the actual cancellation check before payload admission', async () => {
  const input = fixture(
    Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [`gate-${i}`, gate(`gate-${i}`)]),
    ),
  );
  const observed = await observe(1, () => runReleaseGateBatches(input), { cancel: true });
  expect(observed.error).toBeInstanceOf(AggregateError);
  expect(observed.calls).toHaveLength(4);
  expect(observed.cancellationChecks).toBe(4);
  expect(observed.payloads).toBe(0);
});

test('cross-phase prerequisites are still refused before any target command', async () => {
  const input = fixture({
    source: gate('source', { execution: 'source' }),
    target: gate('target', { dependsOn: ['source'], execution: 'target' }),
  });
  const refused = await observe(1, () =>
    runReleaseGateBatches({ ...input, executing: 'target' }),
  );
  expect(String(refused.error)).toContain('requires completed prerequisite source');
  expect(refused.calls).toEqual([]);
  const accepted = await observe(1, () =>
    runReleaseGateBatches({ ...input, executing: 'target', completedGates: ['source'] }),
  );
  expect(accepted.error).toBeUndefined();
  expect(accepted.calls).toEqual(['target']);
});

test('monolithic project gates retain their sentinel and exact command', async () => {
  const observed = await observe(1, () =>
    runReleaseGateBatches({
      project: portableProject,
      projectRoot: '/unused-stage-scheduler-fixture',
    }),
  );
  expect(observed.error).toBeUndefined();
  expect(observed.calls).toEqual(['gates']);
  expect(observed.result).toEqual(['project-gate']);
});

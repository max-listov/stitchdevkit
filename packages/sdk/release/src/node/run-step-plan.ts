import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CommandEnvironment } from '../../../src/command.ts';
import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import { openRunProgress } from '../../../src/run-progress.ts';
import type { RunWorkKind } from '../../../src/run-progress-contract.ts';
import type { RunFacts } from '../../../src/run-record.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import type { OutOfTurnWord } from '../../../src/run-times.ts';
import {
  normalizeWaveSteps,
  runParallelWaves,
  type WaveStepSpec,
} from '../../../src/wave-runner.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { withNamedRun } from '../run/named-run.ts';
import { type RunTasks, runTaskList } from '../run/run-description.ts';
import type { CommandRest } from './command-rest.ts';
import type { NodeRunWait } from './run-line.ts';
import { runPlaceEnvironment, withNodeRunPlace } from './run-place.ts';
import { runNodeRunCommand } from './run-place-command.ts';
import { buildScopeReentryArgv } from './run-scope-reentry.ts';

const RunStepPlanStepSchema = z.strictObject({
  name: z.string().min(1).max(200),
  argv: z.tuple([z.string().min(1)]).rest(z.string()),
  cwd: z.string().min(1).optional(),
  wave: z.int().min(1).max(1000).optional(),
});

const RunStepPlanSchema = z
  .strictObject({
    schema: z.literal('run-step-plan/v1'),
    maxConcurrency: z.int().min(1).max(32).optional(),
    steps: z.array(RunStepPlanStepSchema).min(1),
  })
  .superRefine((plan, context) => {
    const seenNames = new Set<string>();
    let hasWave = false;
    let missingWave = false;
    let previousWave = 0;
    for (const [index, step] of plan.steps.entries()) {
      if (seenNames.has(step.name)) {
        context.addIssue({
          code: 'custom',
          path: ['steps', index, 'name'],
          message: `duplicate step name: ${step.name}`,
        });
      }
      seenNames.add(step.name);
      if (step.wave === undefined) {
        missingWave = true;
      } else {
        hasWave = true;
        if (step.wave < previousWave) {
          context.addIssue({
            code: 'custom',
            path: ['steps', index, 'wave'],
            message: `step wave ${step.wave} must not decrease after wave ${previousWave}`,
          });
        }
        previousWave = step.wave;
      }
    }
    if (hasWave && missingWave) {
      context.addIssue({
        code: 'custom',
        path: ['steps'],
        message: 'either every step declares wave or none do',
      });
    }
  });
type RunStepPlan = z.infer<typeof RunStepPlanSchema>;

function mergeCommandEnvironment(
  base: CommandEnvironment,
  extra: Readonly<Record<string, string>>,
): CommandEnvironment {
  if (Object.keys(extra).length === 0) return base;
  if (base === 'ambient') return ambientEnvironmentWithoutInspector(extra);
  return { declared: { ...base.declared, ...extra } };
}

function environmentRecordOf(
  env: CommandEnvironment,
): Readonly<Record<string, string | undefined>> {
  return env === 'ambient' ? Bun.env : env.declared;
}

/** Read and validate a `run-step-plan/v1` JSON document from a file path or `-` (stdin). */
export async function readRunStepPlan(planPath: string): Promise<RunStepPlan> {
  const raw =
    planPath === '-'
      ? await new Response(Bun.stdin.stream()).text()
      : await readFile(planPath, 'utf8');
  return RunStepPlanSchema.parse(JSON.parse(raw));
}

async function executeStepsWithProgress(input: {
  plan: RunStepPlan;
  kind: RunWorkKind;
  label: string;
  projectId: string | null;
  wrapper: readonly string[];
  environment: CommandEnvironment;
  signal?: AbortSignal;
  progressRoot?: string;
  onStart?: () => void;
  report: (line: string) => void;
  execute: typeof runNodeRunCommand;
  customExecute?: typeof runNodeRunCommand;
}): Promise<number> {
  const normalized = normalizeWaveSteps(input.plan.steps);
  const progress = await openRunProgress({
    kind: input.kind,
    label: input.label,
    project: input.projectId,
    steps: normalized.map(({ step, wave }) => ({
      name: step.name,
      wave,
    })),
    ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
    environment: environmentRecordOf(input.environment),
    report: input.report,
  });
  const childEnvironment = mergeCommandEnvironment(
    input.environment,
    progress.childEnvironment(),
  );
  const waveSpecs: WaveStepSpec[] = normalized.map(({ step, wave }) => {
    const [head, ...rest] = [...input.wrapper, ...step.argv];
    if (head === undefined) throw new Error('run-step-plan-empty-command');
    return {
      name: step.name,
      argv: [head, ...rest],
      ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
      environment: childEnvironment,
      wave,
    };
  });
  const activeSteps = new Set<string>();
  const customExecute = input.customExecute;
  try {
    const result = await runParallelWaves({
      steps: waveSpecs,
      ...(input.plan.maxConcurrency === undefined
        ? {}
        : { maxConcurrency: input.plan.maxConcurrency }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      runSingleStep: (step, sig) => {
        input.onStart?.();
        return input.execute(step.argv, step.environment, sig, step.cwd);
      },
      ...(customExecute === undefined
        ? {}
        : {
            executeParallelStep: (step, env, sig) => {
              input.onStart?.();
              return customExecute(step.argv, env, sig, step.cwd);
            },
          }),
      onStepStart: async (step) => {
        input.onStart?.();
        activeSteps.add(step.name);
        await progress.startStep(step.name);
      },
      onStepFinish: async (step, outcome) => {
        activeSteps.delete(step.name);
        await progress.finishStep(step.name, outcome);
      },
    });
    if (!result.ok) {
      await progress.finish('failed', result.firstFailure.name);
      return result.firstFailure.exitCode;
    }
    await progress.finish('passed');
    return 0;
  } catch (error) {
    const remaining = [...activeSteps];
    for (const stepName of remaining) {
      await progress.finishStep(stepName, 'failed');
    }
    await progress.finish('failed', remaining[0] ?? null);
    throw error;
  }
}

/**
 * Run a declarative `run-step-plan/v1` inside one shared node place (or observed named run)
 * while publishing live step-by-step `run-progress/v1` records.
 */
export async function runStepPlanInNodePlace(input: {
  plan: RunStepPlan;
  label: string;
  kind: RunWorkKind;
  heavy?: boolean;
  projectId?: string;
  task?: RunTasks;
  facts?: RunFacts;
  memoryMb?: number;
  observeOnly?: true;
  wait?: NodeRunWait;
  /** The word that lets this run start out of turn. */
  outOfTurn?: OutOfTurnWord;
  /** Shared resources the run declares with `--needs`. */
  needs?: readonly string[];
  runtimeMaxSeconds: number;
  namedRunDirectory?: string;
  progressRoot?: string;
  onStart?: () => void;
  report: (line: string) => void;
  /** The sleep of the command this process was started for, while it waits (`command-rest.ts`). */
  rest?: CommandRest;
  deps?: Parameters<typeof withNodeRunPlace>[0]['deps'] & {
    execute?: typeof runNodeRunCommand;
  };
}): Promise<
  { status: 'refused'; message: string } | { status: 'ran'; exitCode: number }
> {
  const execute = input.deps?.execute ?? runNodeRunCommand;
  const customExecute = input.deps?.execute;
  const project = input.projectId ?? (await passportProjectOf(process.cwd()));
  if (input.observeOnly) {
    const exitCode = await withNamedRun(
      {
        label: input.label,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        report: input.report,
        kind: input.kind,
        ...(input.task === undefined ? {} : { task: input.task }),
        ...(input.facts === undefined ? {} : { facts: input.facts }),
        failed: isFailedExit,
        ...(input.namedRunDirectory === undefined
          ? {}
          : { directory: input.namedRunDirectory }),
        ...(input.deps?.ambientEnvironment === undefined
          ? {}
          : { ambientEnvironment: input.deps.ambientEnvironment }),
      },
      ({ environment }) =>
        executeStepsWithProgress({
          plan: input.plan,
          kind: input.kind,
          label: input.label,
          projectId: project,
          wrapper: [],
          environment,
          ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
          ...(input.onStart === undefined ? {} : { onStart: input.onStart }),
          report: input.report,
          execute,
          ...(customExecute === undefined ? {} : { customExecute }),
        }),
    );
    return { status: 'ran', exitCode };
  }

  const outcome = await withNodeRunPlace({
    label: input.label,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    kind: input.kind,
    ...(input.heavy ? { heavy: true } : {}),
    ...(input.task === undefined ? {} : { task: input.task }),
    ...(input.facts === undefined ? {} : { facts: input.facts }),
    ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
    runtimeMaxSeconds: input.runtimeMaxSeconds,
    ...(input.wait ? { wait: input.wait } : {}),
    ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
    ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
    steps: { names: input.plan.steps.map(({ name }) => name), fixed: true },
    argv: input.plan.steps.flatMap(({ argv }) => argv),
    report: input.report,
    ...(input.rest ? { rest: input.rest } : {}),
    ...(input.deps ? { deps: input.deps } : {}),
    failed: isFailedExit,
    inside: (held) =>
      executeStepsWithProgress({
        plan: input.plan,
        kind: input.kind,
        label: input.label,
        projectId: project,
        wrapper: [],
        environment: runPlaceEnvironment(held, {}, input.deps?.ambientEnvironment),
        ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
        ...(input.onStart === undefined ? {} : { onStart: input.onStart }),
        report: input.report,
        execute,
        ...(customExecute === undefined ? {} : { customExecute }),
      }),
    unmanaged: ({ environment }) => {
      input.report(
        '→ this node declares no run envelope: resource limits are not applied',
      );
      return executeStepsWithProgress({
        plan: input.plan,
        kind: input.kind,
        label: input.label,
        projectId: project,
        wrapper: [],
        environment,
        ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
        ...(input.onStart === undefined ? {} : { onStart: input.onStart }),
        report: input.report,
        execute,
        ...(customExecute === undefined ? {} : { customExecute }),
      });
    },
    granted: (run) => {
      /*
       * One scope for the whole plan. Each step used to open it anew under the same name, and systemd refuses
       * the name until it has forgotten the unit of the step before, some moments after that one ended.
       */
      if (input.plan.steps.length > 1 && run.wrapper.length > 0) {
        return withRunScratch(
          { prefix: 'devkit-step-plan', handleSignals: false },
          async (scratch) => {
            const tempPlanPath = path.join(scratch.root, 'plan.json');
            await writeFileExactMode(tempPlanPath, `${JSON.stringify(input.plan)}\n`, {
              mode: 0o600,
            });
            const reentryArgs: string[] = ['--label', input.label, '--kind', input.kind];
            if (input.projectId !== undefined)
              reentryArgs.push('--project', input.projectId);
            for (const task of runTaskList(input.task)) reentryArgs.push('--task', task);
            if (input.memoryMb !== undefined)
              reentryArgs.push('--memory-mb', String(input.memoryMb));
            reentryArgs.push('--plan', tempPlanPath);
            input.onStart?.();
            return execute(
              buildScopeReentryArgv(run.wrapper, reentryArgs),
              run.environment,
              run.signal,
            );
          },
        );
      }
      return executeStepsWithProgress({
        plan: input.plan,
        kind: input.kind,
        label: input.label,
        projectId: project,
        wrapper: run.wrapper,
        environment: run.environment,
        signal: run.signal,
        ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
        ...(input.onStart === undefined ? {} : { onStart: input.onStart }),
        report: input.report,
        execute,
        ...(customExecute === undefined ? {} : { customExecute }),
      });
    },
  });
  return outcome.status === 'refused'
    ? outcome
    : { status: 'ran', exitCode: outcome.value };
}

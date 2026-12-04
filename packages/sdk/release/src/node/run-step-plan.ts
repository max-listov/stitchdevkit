import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import type { CommandEnvironment } from '../../../src/index.ts';
import { openRunProgress } from '../../../src/run-progress.ts';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { withNamedRun } from '../run/named-run.ts';
import type { NodeRunWait } from './run-line.ts';
import { runPlaceEnvironment, withNodeRunPlace } from './run-place.ts';
import { runNodeRunCommand } from './run-place-command.ts';

const RunStepPlanSchema = z.strictObject({
  schema: z.literal('run-step-plan/v1'),
  steps: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(200),
        argv: z.tuple([z.string().min(1)]).rest(z.string()),
        cwd: z.string().min(1).optional(),
      }),
    )
    .min(1),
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
  kind: RunProgressKind;
  label: string;
  projectId: string | null;
  wrapper: readonly string[];
  environment: CommandEnvironment;
  signal?: AbortSignal;
  progressRoot?: string;
  report: (line: string) => void;
  execute: typeof runNodeRunCommand;
}): Promise<number> {
  const progress = await openRunProgress({
    kind: input.kind,
    label: input.label,
    project: input.projectId,
    steps: input.plan.steps.map((step, index) => ({
      name: step.name,
      wave: index + 1,
    })),
    ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
    environment: environmentRecordOf(input.environment),
    report: input.report,
  });
  const childEnvironment = mergeCommandEnvironment(
    input.environment,
    progress.childEnvironment(),
  );
  let activeStep: string | null = null;
  try {
    for (const step of input.plan.steps) {
      activeStep = step.name;
      await progress.startStep(step.name);
      const [head, ...rest] = [...input.wrapper, ...step.argv];
      if (head === undefined) throw new Error('run-step-plan-empty-command');
      const code = await input.execute(
        [head, ...rest],
        childEnvironment,
        input.signal,
        step.cwd,
      );
      if (code !== 0) {
        await progress.finishStep(step.name, 'failed');
        await progress.finish('failed', step.name);
        return code;
      }
      await progress.finishStep(step.name, 'passed');
    }
    await progress.finish('passed');
    return 0;
  } catch (error) {
    if (activeStep !== null) {
      await progress.finishStep(activeStep, 'failed');
      await progress.finish('failed', activeStep);
    } else {
      await progress.finish('failed', null);
    }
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
  kind: RunProgressKind;
  projectId?: string;
  memoryMb?: number;
  observeOnly?: true;
  wait?: NodeRunWait;
  runtimeMaxSeconds: number;
  namedRunDirectory?: string;
  progressRoot?: string;
  report: (line: string) => void;
  deps?: Parameters<typeof withNodeRunPlace>[0]['deps'] & {
    execute?: typeof runNodeRunCommand;
  };
}): Promise<
  { status: 'refused'; message: string } | { status: 'ran'; exitCode: number }
> {
  const execute = input.deps?.execute ?? runNodeRunCommand;
  const project = input.projectId ?? (await passportProjectOf(process.cwd()));
  if (input.observeOnly) {
    const exitCode = await withNamedRun(
      {
        label: input.label,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        report: input.report,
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
          report: input.report,
          execute,
        }),
    );
    return { status: 'ran', exitCode };
  }

  const outcome = await withNodeRunPlace({
    label: input.label,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    kind: input.kind,
    ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
    runtimeMaxSeconds: input.runtimeMaxSeconds,
    ...(input.wait ? { wait: input.wait } : {}),
    report: input.report,
    ...(input.deps ? { deps: input.deps } : {}),
    inside: (held) =>
      executeStepsWithProgress({
        plan: input.plan,
        kind: input.kind,
        label: input.label,
        projectId: project,
        wrapper: [],
        environment: runPlaceEnvironment(held, {}, input.deps?.ambientEnvironment),
        ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
        report: input.report,
        execute,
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
        report: input.report,
        execute,
      });
    },
    granted: (run) =>
      executeStepsWithProgress({
        plan: input.plan,
        kind: input.kind,
        label: input.label,
        projectId: project,
        wrapper: run.wrapper,
        environment: run.environment,
        signal: run.signal,
        ...(input.progressRoot ? { progressRoot: input.progressRoot } : {}),
        report: input.report,
        execute,
      }),
  });
  return outcome.status === 'refused'
    ? outcome
    : { status: 'ran', exitCode: outcome.value };
}

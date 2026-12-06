import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runLocalBuildResourceCheck } from '../build/build-resource-context.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../plan/component-plan-contract.ts';
import { executeEveryReleaseGate, executeReleaseGates } from '../plan/gate-execution.ts';
import { writeTransportGateEvidence } from '../transports/gate-evidence.ts';
import { releaseRunnerProgram } from './release-runner-program.ts';
import { type RunnerCommand, runnerOfContext } from './runner-command.ts';
import { withRunnerNodeRunPlace } from './runner-run-place.ts';

/** `gate`: run the project's gates here, and write transport evidence when a deploy asked for it. */
export const runGate: RunnerCommand = async (context) => {
  const { project, projectRoot, args } = context;
  const runner = { project, projectRoot, ...runnerOfContext(context) };
  let plan: ComponentReleasePlan | null = null;
  let evidenceOut: string | undefined;
  let excludedGates: string[] = [];
  let local = false;
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--local') {
      local = true;
      continue;
    }
    const value = args[index + 1];
    if (!flag || !value) throw new Error(`gate option requires a value: ${flag}`);
    index += 1;
    if (flag === '--plan') plan = ComponentReleasePlanSchema.parse(JSON.parse(value));
    else if (flag === '--evidence-out') evidenceOut = value;
    else if (flag === '--exclude-gates') {
      excludedGates = z
        .array(z.string().regex(/^[a-z0-9-]+$/))
        .min(1)
        .parse(JSON.parse(value));
    } else throw new Error(`Unknown gate option: ${flag}`);
  }
  if (excludedGates.length > 0 && (plan || evidenceOut)) {
    throw new Error(
      'Excluded canary gates cannot produce transport evidence or represent a release plan',
    );
  }
  await withRunnerNodeRunPlace({
    projectId: project.id,
    command: 'gate',
    args,
    invocation: releaseRunnerProgram(runner).invocation,
    action: async () => {
      const startedAt = new Date();
      const resolvedRoot = path.resolve(projectRoot);
      await project.runtime.assertCurrent(resolvedRoot);
      /*
       * Without a plan, run every gate the project knows: the plan is derived
       * later on the same transport run, and evidence listing every component
       * gate covers whatever it selects.
       */
      if (evidenceOut) await rm(path.resolve(evidenceOut), { force: true });
      const retiredDeploymentHandoff =
        context.capabilities.retiredDeploymentHandoff ?? (local ? 'local' : 'ssh');
      const executeGates = () =>
        plan
          ? executeReleaseGates({
              project,
              projectRoot: resolvedRoot,
              plan,
              retiredDeploymentHandoff,
              ...(evidenceOut ? { executing: 'source' } : {}),
            })
          : executeEveryReleaseGate({
              project,
              projectRoot: resolvedRoot,
              excludedGates,
              retiredDeploymentHandoff,
              ...(evidenceOut ? { executing: 'source' } : {}),
            });
      const execution = await runLocalBuildResourceCheck(executeGates);
      if (evidenceOut && execution.gates.length > 0) {
        await writeTransportGateEvidence({
          projectRoot: resolvedRoot,
          outputPath: evidenceOut,
          project,
          execution,
          runner,
          startedAt,
          environment: { ...(context.capabilities.environment ?? Bun.env) },
        });
      }
    },
  });
};

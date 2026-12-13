import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runLocalBuildResourceCheck } from '../build/build-resource-context.ts';
import { sshRetiredHandoffTarget } from '../deployment/project-retired-handoff.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../plan/component-plan-contract.ts';
import { executeEveryReleaseGate, executeReleaseGates } from '../plan/gate-execution.ts';
import { writeTransportGateEvidence } from '../transports/gate-evidence.ts';
import { generateBeforeGates } from './gate-generation.ts';
import { releaseRunnerProgram } from './release-runner-program.ts';
import {
  type RepositoryRunnerContext,
  type RunnerCommand,
  runnerOfContext,
} from './runner-command.ts';
import { withRunnerNodeRunPlace } from './runner-run-place.ts';

export const RELEASE_GATE_USAGE = [
  'Usage: devkit release gate [--local] [--plan <json>] [--evidence-out <file>] [--exclude-gates <json>]',
  '',
  '  --local                 probe this machine for a retired-deployment handoff before running gates',
  '  --plan <json>           execute only the gates selected by a component release plan',
  '  --evidence-out <file>   run source-side gates and write transport gate evidence to <file>',
  '  --exclude-gates <json>  exclude listed component gate ids (cannot combine with --plan or --evidence-out)',
].join('\n');

/**
 * `gate` of a project bound to its node: without `--local` the gates also ask that node whether a
 * retired deployment handed its data over, so the probe is aimed at the node the binding names.
 */
export const runGate: RunnerCommand = (context) =>
  runRepositoryGate({
    ...context,
    capabilities: {
      ...context.capabilities,
      retiredDeploymentHandoff:
        context.capabilities.retiredDeploymentHandoff ??
        (context.args.includes('--local')
          ? 'local'
          : context.project.sshHost === undefined
            ? undefined
            : sshRetiredHandoffTarget({
                ...context.project,
                sshHost: context.project.sshHost,
              })),
    },
  });

/**
 * `gate`: run the project's gates here, and write transport evidence when a deploy asked for it.
 *
 * It reads the repository half of the project only and runs offline without a deployment binding.
 * An explicit `retiredDeploymentHandoff` capability or `--local` probes for a retired-deployment
 * handoff; omitting both runs repository gates directly without contacting any node.
 */
export async function runRepositoryGate(context: RepositoryRunnerContext): Promise<void> {
  const { project, projectRoot, args } = context;
  const write = context.capabilities.write ?? console.log;
  const options = args.slice(1);
  if (options.includes('--help') || options.includes('-h')) {
    write(RELEASE_GATE_USAGE);
    return;
  }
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
        context.capabilities.retiredDeploymentHandoff ?? (local ? 'local' : undefined);
      const executeGates = () =>
        plan
          ? executeReleaseGates({
              project,
              projectRoot: resolvedRoot,
              plan,
              ...(retiredDeploymentHandoff !== undefined
                ? { retiredDeploymentHandoff }
                : {}),
              ...(evidenceOut ? { executing: 'source' } : {}),
            })
          : executeEveryReleaseGate({
              project,
              projectRoot: resolvedRoot,
              excludedGates,
              ...(retiredDeploymentHandoff !== undefined
                ? { retiredDeploymentHandoff }
                : {}),
              ...(evidenceOut ? { executing: 'source' } : {}),
            });
      /* Generation runs under the same build resource admission as the gates it prepares. */
      const execution = await runLocalBuildResourceCheck(async () => {
        await generateBeforeGates(project, resolvedRoot);
        return await executeGates();
      });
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
}

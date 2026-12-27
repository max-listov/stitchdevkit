import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runLocalBuildResourceCheck } from '../build/build-resource-context.ts';
import { sshRetiredHandoffTarget } from '../deployment/project-retired-handoff.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../plan/component-plan-contract.ts';
import { executeEveryReleaseGate, executeReleaseGates } from '../plan/gate-execution.ts';
import { RELEASE_GATE_USAGE } from '../release/command-usages.ts';
import {
  executeDirectSourceGateRun,
  operatorStateRoot,
} from '../transports/direct-gate-evidence.ts';
import { writeTransportGateEvidence } from '../transports/gate-evidence.ts';
import { generateBeforeGates } from './gate-generation.ts';
import { everySourceGatePlan, sourceGateIds } from './local-check-gates.ts';
import { releaseRunnerProgram } from './release-runner-program.ts';
import {
  type RepositoryRunnerContext,
  type RunnerCommand,
  runnerOfContext,
} from './runner-command.ts';
import { withRunnerNodeRunPlace } from './runner-run-place.ts';

type GitProofState =
  | { readonly kind: 'clean'; readonly head: string }
  | {
      readonly kind: 'dirty';
      readonly trackedChanges: number;
      readonly untrackedFiles: number;
    }
  | { readonly kind: 'not-git' };

async function inspectGitTreeForProof(root: string): Promise<GitProofState> {
  const head = await runStageCommand({
    command: 'git',
    args: ['rev-parse', 'HEAD'],
    cwd: root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (head.exitCode !== 0 || !head.stdout.trim()) return { kind: 'not-git' };
  const status = await runStageCommand({
    command: 'git',
    args: ['status', '--porcelain=v1', '--untracked-files=all'],
    cwd: root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (status.exitCode !== 0) return { kind: 'not-git' };
  const lines = status.stdout.split('\n').filter(Boolean);
  if (lines.length === 0) return { kind: 'clean', head: head.stdout.trim() };
  const trackedChanges = lines.filter((line) => !line.startsWith('?? ')).length;
  const untrackedFiles = lines.filter((line) => line.startsWith('?? ')).length;
  return { kind: 'dirty', trackedChanges, untrackedFiles };
}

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
      const sourceGates =
        !plan && !evidenceOut && excludedGates.length === 0 ? sourceGateIds(project) : [];
      const sourceGateUsesRetiredHandoff = sourceGates.some(
        (id) => project.componentCommands?.gates?.[id]?.retiredHandoff !== undefined,
      );
      if (sourceGates.length > 0 && !sourceGateUsesRetiredHandoff) {
        const gitState = await inspectGitTreeForProof(resolvedRoot);
        if (gitState.kind === 'clean') {
          operatorLine(
            '→ source gates: run on the release bench, so a release of this tree counts them',
          );
          await executeDirectSourceGateRun({
            project,
            projectRoot: resolvedRoot,
            sha: gitState.head,
            plan: everySourceGatePlan(project, sourceGates),
            stateRoot:
              context.capabilities.operatorStateRoot ?? operatorStateRoot({ project }),
            runId: `release-gate-${randomUUID()}`,
          });
          const hasTargetGates = Object.keys(project.componentCommands?.gates ?? {}).some(
            (id) => !sourceGates.includes(id),
          );
          if (hasTargetGates) {
            await runLocalBuildResourceCheck(async () => {
              await generateBeforeGates(project, resolvedRoot);
              return await executeEveryReleaseGate({
                project,
                projectRoot: resolvedRoot,
                ...(retiredDeploymentHandoff !== undefined
                  ? { retiredDeploymentHandoff }
                  : {}),
                executing: 'target',
                completedGates: sourceGates,
              });
            });
          }
          return;
        }
        if (gitState.kind === 'dirty') {
          operatorLine(
            `→ source gates: run in the working tree; nothing is recorded for a release, because the tree is dirty (tracked=${gitState.trackedChanges} untracked=${gitState.untrackedFiles})`,
          );
        }
      }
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

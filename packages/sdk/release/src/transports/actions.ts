import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import type { TransportExecutables } from './executables.ts';
import { parseWorkflowRunId, watchWorkflowRun } from './workflow-run.ts';

export function getWorkflowRunDisplayName(sha: string, subject: string): string {
  const normalizedSubject = subject.trim();
  if (!normalizedSubject) throw new Error('Release commit subject is empty');
  return `${sha.slice(0, 7)} · ${normalizedSubject}`;
}

/** The workflow the hosted transport dispatches, or a refusal that names why there is none. */
export function requireDeclaredWorkflow(project: {
  readonly githubWorkflow?: string | undefined;
}): string {
  if (project.githubWorkflow === undefined)
    throw new Error(
      'actions-workflow-undeclared: this project declares no githubWorkflow, so the hosted transport has nothing to dispatch; release it directly',
    );
  return project.githubWorkflow;
}

export async function dispatchActions(input: {
  config: ReleaseDeployConfig;
  sha: string;
  planIntent: string;
  snapshot?: { baseSha: string; parentSha: string };
  invocationId: string;
  releaseIntent?: ReleaseIntentDeclaration;
  executables: TransportExecutables;
}): Promise<number> {
  const workflow = requireDeclaredWorkflow(input.config.project);
  const subject = (
    await runStageCommand({
      command: 'git',
      args: ['show', '-s', '--format=%s', input.sha],
      cwd: input.config.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  /*
   * The dispatch sends identity and the operator's plan intent, nothing more.
   * The workflow run re-derives the plan on its own checkout through the same
   * deploy entry with the same intent, so a plan computed at dispatch time
   * cannot drift from the one the release executes.
   */
  const workflowArgs = [
    'workflow',
    'run',
    workflow,
    '--ref',
    input.config.project.branch,
    '-f',
    `sha=${input.sha}`,
    '-f',
    `releaseName=${getWorkflowRunDisplayName(input.sha, subject)}`,
    '-f',
    `planIntent=${input.planIntent}`,
    ...(input.snapshot
      ? [
          '-f',
          `snapshot=${canonicalJson({ kind: 'workspace-snapshot', sha: input.sha, baseSha: input.snapshot.baseSha, parentSha: input.snapshot.parentSha })}`,
        ]
      : []),
    ...(input.releaseIntent
      ? ['-f', `releaseIntent=${canonicalJson(input.releaseIntent)}`]
      : []),
    '-f',
    `invocationId=${input.invocationId}`,
  ];
  const dispatch = await runStageCommand({
    command: input.executables.gh,
    args: workflowArgs,
    cwd: input.config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const runId = parseWorkflowRunId(dispatch.stdout);
  await watchWorkflowRun({
    runId,
    cwd: input.config.projectRoot,
    gh: input.executables.gh,
    workflow,
    stage: 'deploy',
    project: input.config.project.id,
  });
  return runId;
}

/**
 * Compare what production executed against what the operator requested — by
 * execution content, not prose. `reason` explains why a plan came out the way
 * it did, and two legitimate derivations of one identical plan may explain
 * themselves differently ("forced full release" vs an unclassified path); one
 * consumer's operator command exited red on exactly that after production had
 * already activated and verified the release. A real divergence is still an
 * error, but it names the fields and states plainly that the release is live.
 */
export function assertPlanExecutedAsRequested(
  requested: ComponentReleasePlan,
  executed: ComponentReleasePlan,
): void {
  const requestedFields = new Map<string, unknown>(Object.entries(requested));
  const executedFields = new Map<string, unknown>(Object.entries(executed));
  const divergent = [...requestedFields.keys()]
    .filter((field) => field !== 'reason')
    .filter(
      (field) =>
        canonicalJson(executedFields.get(field) ?? null) !==
        canonicalJson(requestedFields.get(field) ?? null),
    );
  if (divergent.length > 0) {
    throw new Error(
      `Production executed a different plan than requested (fields: ${divergent.join(', ')}). ` +
        'The release is already activated and verified on production; inspect its receipt before acting.',
    );
  }
}

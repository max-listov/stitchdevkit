import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { parseGhHttpStatus, TRANSIENT_GH_STATUSES } from '../foreign-text/gh.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import type { TransportExecutables } from './executables.ts';

export async function watchWorkflowRun(input: {
  runId: number;
  cwd: string;
  gh?: string;
  attempts?: number;
  backoffMs?: number;
  execute?: StageCapture;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<void> {
  const execute = input.execute ?? runStageCommand;
  const attempts = input.attempts ?? 4;
  const backoffMs = input.backoffMs ?? 1_000;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await execute({
      command: input.gh ?? 'gh',
      args: ['run', 'watch', String(input.runId), '--exit-status'],
      cwd: input.cwd,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (result.stdout) console.log(result.stdout);
    if (result.exitCode === 0) return;
    const status = parseGhHttpStatus(`${result.stdout}\n${result.stderr}`);
    if (status === null || !TRANSIENT_GH_STATUSES.has(status)) {
      throw new Error(
        `GitHub Actions run ${input.runId} failed: ${result.stderr || result.stdout}`,
      );
    }
    if (attempt === attempts) {
      throw new Error(`GitHub Actions watch exhausted for existing run ${input.runId}`);
    }
    await (input.sleep ?? Bun.sleep)(backoffMs * attempt);
  }
}

export function getWorkflowRunDisplayName(sha: string, subject: string): string {
  const normalizedSubject = subject.trim();
  if (!normalizedSubject) throw new Error('Release commit subject is empty');
  return `${sha.slice(0, 7)} · ${normalizedSubject}`;
}

export function parseWorkflowRunId(output: string): number {
  for (const token of output.split(/\s+/)) {
    let url: URL;
    try {
      url = new URL(token);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') continue;
    const segments = url.pathname.split('/').filter(Boolean);
    const actionsIndex = segments.indexOf('actions');
    if (actionsIndex < 0 || segments[actionsIndex + 1] !== 'runs') continue;
    const runId = Number(segments[actionsIndex + 2]);
    if (Number.isSafeInteger(runId) && runId > 0) return runId;
  }
  throw new Error('GitHub Actions dispatch did not return a workflow run URL');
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

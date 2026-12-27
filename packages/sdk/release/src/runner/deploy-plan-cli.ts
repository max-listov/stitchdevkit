import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { ReleasePrewarmEvidenceSchema } from '../release/result-schema.ts';
import { parsePlanRequest } from '../transports/plan-request.ts';
import { prewarmProject, resolveRequestedPlan } from './auto-deploy.ts';

/**
 * `deploy.ts plan` resolves the plan a deploy with the same intent would
 * execute and prints or writes it as canonical JSON. The workflow's gate step
 * runs it first, so a run gates exactly the plan its deploy then re-derives —
 * one function, one intent, two calls inside one concurrency group.
 */
export async function runPlanCli(
  config: ReleaseDeployConfig,
  args: string[],
): Promise<void> {
  const request = parsePlanRequest(args);
  const { plan } = await resolveRequestedPlan(config, request);
  const serialized = `${canonicalJson(plan)}\n`;
  if (request.out) await Bun.write(request.out, serialized);
  else console.log(serialized.trimEnd());
}

export async function runPrewarmCli(
  config: ReleaseDeployConfig,
  args: string[],
): Promise<void> {
  const request = parsePlanRequest(args);
  if (request.mode !== 'direct' || request.dirty) {
    throw new Error('prewarm accepts only committed direct plan intent');
  }
  const startedAt = new Date();
  const outcome = await prewarmProject(config, request);
  const finishedAt = new Date();
  if (request.out) {
    const requiredEnvironment = [
      'GITHUB_RUN_ID',
      'GITHUB_RUN_ATTEMPT',
      'GITHUB_REPOSITORY',
      'GITHUB_WORKFLOW_REF',
    ];
    const missing = requiredEnvironment.filter((name) => !Bun.env[name]);
    if (missing.length > 0) {
      throw new Error(
        `Prewarm evidence requires a hosted runner; missing ${missing.join(', ')}`,
      );
    }
    const evidence = ReleasePrewarmEvidenceSchema.parse({
      schemaVersion: 1,
      sha: outcome.sha,
      timing: {
        id: 'prewarm',
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      },
      provenance: {
        kind: 'github-actions',
        runId: Bun.env.GITHUB_RUN_ID,
        runAttempt: Bun.env.GITHUB_RUN_ATTEMPT,
        repository: Bun.env.GITHUB_REPOSITORY,
        workflowRef: Bun.env.GITHUB_WORKFLOW_REF,
      },
    });
    await Bun.write(request.out, `${canonicalJson(evidence)}\n`);
  }
  console.log(JSON.stringify({ prewarm: outcome }));
}

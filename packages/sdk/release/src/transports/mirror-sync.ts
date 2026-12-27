import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  DeploymentAttemptsReadSchema,
  type SkippedAttempt,
} from '../deployment/deployment-attempts.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../engine/command.ts';
import { boundedGh } from './github-client.ts';
import {
  type MirrorRecord,
  readMirrorIntents,
  removeMirrorIntent,
} from './mirror-intent.ts';
import { askDeploymentNode, deploymentNodeCommand } from './node-ask.ts';
import { deploymentNodeOf } from './outcome-read.ts';

const DeploymentSchema = z.object({
  id: z.number().int().positive(),
  sha: GitShaSchema,
  created_at: UtcInstantSchema,
  payload: z.unknown(),
});
const DeploymentsSchema = z.array(DeploymentSchema);
const StatusesSchema = z.array(z.object({ state: z.string() }));
const DeploymentCreatedSchema = z.object({ id: z.number().int().positive() });

interface MirrorSyncOutcome {
  inspected: number;
  created: number;
  completed: number;
  removedIntents: number;
  skipped?: SkippedAttempt[];
}

function payloadAttemptId(payload: unknown): string | null {
  const parsed = z.object({ devkitAttemptId: z.string() }).safeParse(payload);
  return parsed.success ? parsed.data.devkitAttemptId : null;
}

function payloadInvocationId(payload: unknown): string | null {
  const parsed = z.object({ invocationId: z.uuid() }).safeParse(payload);
  return parsed.success ? parsed.data.invocationId : null;
}

/**
 * The terminal attempts of the deployment's history, as mirror records, answered by its node
 * (`apps deployment-attempts`) from the root it holds: an attempt that is not finished, or not one
 * the mirror shows, yields no record, and a file the node could not read is named in `skipped`.
 */
async function remoteAttemptRecords(
  config: ReleaseDeployConfig,
  ssh: string,
): Promise<{ records: MirrorRecord[]; skipped: SkippedAttempt[] }> {
  const { identity, node } = deploymentNodeOf(config, 'its attempt history');
  const { records, skipped } = await askDeploymentNode({
    argv: deploymentNodeCommand({ subject: 'attempts', identity, options: [] }),
    node,
    cwd: config.projectRoot,
    ssh,
    schema: DeploymentAttemptsReadSchema,
    maxBytes: STAGE_OUTPUT_MAX_BYTES,
  });
  return { records, skipped };
}

async function ghJson(input: {
  config: ReleaseDeployConfig;
  gh: string;
  endpoint: string;
  body?: unknown;
}): Promise<unknown> {
  const outcome = await boundedGh({
    gh: input.gh,
    cwd: input.config.projectRoot,
    args: ['api', input.endpoint],
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  if (outcome.exitCode !== 0) {
    throw new Error(
      outcome.stderr || outcome.stdout || `GitHub call failed: ${input.endpoint}`,
    );
  }
  return outcome.stdout ? JSON.parse(outcome.stdout) : {};
}

async function terminalState(input: {
  config: ReleaseDeployConfig;
  gh: string;
  repository: string;
  deploymentId: number;
}): Promise<string | null> {
  const statuses = StatusesSchema.parse(
    await ghJson({
      config: input.config,
      gh: input.gh,
      endpoint: `repos/${input.repository}/deployments/${input.deploymentId}/statuses?per_page=1`,
    }),
  );
  return statuses[0]?.state ?? null;
}

/** Idempotently project append-only release records into GitHub Deployments. */
export async function reconcileReleaseMirror(input: {
  config: ReleaseDeployConfig;
  records: MirrorRecord[];
  gh?: string;
}): Promise<MirrorSyncOutcome> {
  const declaration = input.config.project.mirror;
  if (!declaration) return { inspected: 0, created: 0, completed: 0, removedIntents: 0 };
  const gh = input.gh ?? 'gh';
  /*
   * Every page: GitHub answers 100 deployments at most, and an attempt whose deployment was on a
   * page not read would be created again on every reconciliation.
   */
  const deployments: z.infer<typeof DeploymentsSchema> = [];
  for (let page = 1; ; page += 1) {
    const answered = DeploymentsSchema.parse(
      await ghJson({
        config: input.config,
        gh,
        endpoint: `repos/${declaration.repository}/deployments?environment=${encodeURIComponent(declaration.environment)}&per_page=100&page=${page}`,
      }),
    );
    deployments.push(...answered);
    if (answered.length < 100) break;
  }
  const byAttempt = new Map<string, z.infer<typeof DeploymentSchema>>();
  const byInvocation = new Map<string, z.infer<typeof DeploymentSchema>>();
  for (const deployment of deployments) {
    const attemptId = payloadAttemptId(deployment.payload);
    if (attemptId) byAttempt.set(attemptId, deployment);
    const invocationId = payloadInvocationId(deployment.payload);
    if (invocationId) byInvocation.set(invocationId, deployment);
  }
  let created = 0;
  let completed = 0;
  for (const record of input.records) {
    let deployment =
      byAttempt.get(record.id) ??
      (record.invocationId ? byInvocation.get(record.invocationId) : undefined);
    if (!deployment) {
      const response = DeploymentCreatedSchema.parse(
        await ghJson({
          config: input.config,
          gh,
          endpoint: `repos/${declaration.repository}/deployments`,
          body: {
            ref: record.sha,
            environment: declaration.environment,
            auto_merge: false,
            required_contexts: [],
            description: `${record.command} ${record.startedAt}`.slice(0, 140),
            payload: {
              devkitAttemptId: record.id,
              invocationId: record.invocationId ?? null,
              command: record.command,
              startedAt: record.startedAt,
              finishedAt: record.finishedAt,
            },
          },
        }),
      );
      deployment = {
        id: response.id,
        sha: record.sha,
        created_at: record.startedAt,
        payload: { devkitAttemptId: record.id },
      };
      byAttempt.set(record.id, deployment);
      created += 1;
    }
    const current = await terminalState({
      config: input.config,
      gh,
      repository: declaration.repository,
      deploymentId: deployment.id,
    });
    const expected = record.status === 'succeeded' ? 'success' : 'error';
    if (current === expected) continue;
    await ghJson({
      config: input.config,
      gh,
      endpoint: `repos/${declaration.repository}/deployments/${deployment.id}/statuses`,
      body: {
        state: expected,
        description: `${record.stage}: ${record.detail}`.slice(0, 140),
      },
    });
    completed += 1;
  }
  return { inspected: input.records.length, created, completed, removedIntents: 0 };
}

export async function runMirrorSync(
  config: ReleaseDeployConfig,
  executables: { ssh?: string; gh?: string } = {},
): Promise<MirrorSyncOutcome> {
  if (!config.project.mirror) {
    return { inspected: 0, created: 0, completed: 0, removedIntents: 0 };
  }
  const intents = await readMirrorIntents(config);
  const remote = await remoteAttemptRecords(config, executables.ssh ?? 'ssh');
  const records = new Map<string, MirrorRecord>();
  for (const record of [...remote.records, ...intents.map((intent) => intent.record)]) {
    records.set(record.id, record);
  }
  const outcome = await reconcileReleaseMirror({
    config,
    records: [...records.values()].sort((left, right) =>
      left.startedAt.localeCompare(right.startedAt),
    ),
    gh: executables.gh,
  });
  for (const intent of intents) await removeMirrorIntent(intent.file);
  return {
    ...outcome,
    removedIntents: intents.length,
    ...(remote.skipped.length > 0 ? { skipped: remote.skipped } : {}),
  };
}

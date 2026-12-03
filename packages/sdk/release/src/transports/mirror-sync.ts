import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { boundedGh } from './github-client.ts';
import {
  type MirrorRecord,
  MirrorRecordSchema,
  readMirrorIntents,
  removeMirrorIntent,
} from './mirror-intent.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { targetSsh } from './target-ssh.ts';

const DeploymentSchema = z.object({
  id: z.number().int().positive(),
  sha: GitShaSchema,
  created_at: UtcInstantSchema,
  payload: z.unknown(),
});
const DeploymentsSchema = z.array(DeploymentSchema);
const StatusesSchema = z.array(z.object({ state: z.string() }));
const DeploymentCreatedSchema = z.object({ id: z.number().int().positive() });

/** An attempt file the reconciliation read past, and why: it is reported, never mirrored. */
interface SkippedAttempt {
  file: string;
  reason: 'too-large' | 'unreadable';
}

interface MirrorSyncOutcome {
  inspected: number;
  created: number;
  completed: number;
  removedIntents: number;
  skipped?: SkippedAttempt[];
}

/**
 * How many bytes of attempt files one remote read returns. A read's whole output is bounded by
 * `STAGE_OUTPUT_MAX_BYTES`, and one deployment's history passed it at 39 attempts (1.59 MB): the
 * reconciliation was deferred on every release. Half the bound leaves room for a file that grows
 * between the listing and the read.
 */
const ATTEMPT_BATCH_BYTES = STAGE_OUTPUT_MAX_BYTES / 2;
/** Names per read, so that one command line stays far below any argument limit. */
const ATTEMPT_BATCH_FILES = 64;
/** What a release writes under `state/runtime/attempts`: `<attempt>.json` or `<sha>-<attempt>.json`. */
const ATTEMPT_FILE = /^[A-Za-z0-9._-]+\.json$/;

function payloadAttemptId(payload: unknown): string | null {
  const parsed = z.object({ devkitAttemptId: z.string() }).safeParse(payload);
  return parsed.success ? parsed.data.devkitAttemptId : null;
}

function payloadInvocationId(payload: unknown): string | null {
  const parsed = z.object({ invocationId: z.uuid() }).safeParse(payload);
  return parsed.success ? parsed.data.invocationId : null;
}

function attemptRecord(value: unknown): MirrorRecord | null {
  const parsed = ReleaseAttemptSchema.safeParse(value);
  if (!parsed.success || !parsed.data.finishedAt) return null;
  if (parsed.data.command !== 'auto' && parsed.data.command !== 'rollback') return null;
  if (parsed.data.status !== 'verified' && parsed.data.status !== 'failed') return null;
  return MirrorRecordSchema.parse({
    schemaVersion: 1,
    id: parsed.data.attemptId,
    invocationId: parsed.data.invocationId ?? null,
    sha: parsed.data.sha,
    command: parsed.data.command === 'rollback' ? 'rollback' : 'deploy',
    status: parsed.data.status === 'verified' ? 'succeeded' : 'failed',
    stage: parsed.data.stage,
    startedAt: parsed.data.startedAt,
    finishedAt: parsed.data.finishedAt,
    detail:
      parsed.data.status === 'verified'
        ? `${parsed.data.command} verified`
        : `${parsed.data.stage}: ${parsed.data.failureKind ?? 'release failed'}`,
  });
}

/** One bounded command on the release host, its standard output as text. */
async function remoteRead(
  config: ReleaseDeployConfig,
  ssh: string,
  script: string,
  args: string[],
): Promise<string> {
  const remote = await targetSsh({
    ssh,
    target: config.project,
    remote: buildRemoteShellCommand(['bash', '-c', script, 'mirror-attempts', ...args]),
  });
  return (
    await runStageCommand({
      command: remote.command,
      args: remote.args,
      cwd: config.projectRoot,
      descendants: remote.descendants,
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
}

/** The attempt files on the host with their sizes, read with nothing of their content. */
async function listRemoteAttempts(
  config: ReleaseDeployConfig,
  ssh: string,
  attemptsRoot: string,
): Promise<{ file: string; bytes: number }[]> {
  const listing = await remoteRead(
    config,
    ssh,
    'root="$1"; [ -d "$root" ] || exit 0; for file in "$root"/*.json; do [ -f "$file" ] || continue; printf "%s\\t%s\\n" "$(wc -c < "$file")" "$(basename "$file")"; done',
    [attemptsRoot],
  );
  return listing
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [bytes = '', ...name] = line.split('\t');
      return { file: name.join('\t'), bytes: Number(bytes.trim()) };
    })
    .filter(
      (entry) => ATTEMPT_FILE.test(entry.file) && Number.isSafeInteger(entry.bytes),
    );
}

/** Groups of files whose bytes together fit one read; a file alone past it is returned apart. */
function attemptBatches(files: { file: string; bytes: number }[]): {
  batches: string[][];
  tooLarge: string[];
} {
  const batches: string[][] = [];
  const tooLarge: string[] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const entry of files) {
    if (entry.bytes > ATTEMPT_BATCH_BYTES) {
      tooLarge.push(entry.file);
      continue;
    }
    if (
      batch.length > 0 &&
      (bytes + entry.bytes > ATTEMPT_BATCH_BYTES || batch.length >= ATTEMPT_BATCH_FILES)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(entry.file);
    bytes += entry.bytes;
  }
  if (batch.length > 0) batches.push(batch);
  return { batches, tooLarge };
}

/**
 * The terminal attempts of the host's history, as mirror records.
 *
 * The history is read in bounded parts: a listing of names and sizes, then the files in groups
 * that fit one read, each file whole. Only the record a release mirrors is kept from each. An
 * attempt that is not finished, or not one the mirror shows, yields no record; a file that is
 * not an attempt, or alone larger than a read, is named in `skipped` and the rest is mirrored.
 */
export async function remoteAttemptRecords(
  config: ReleaseDeployConfig,
  ssh: string,
): Promise<{ records: MirrorRecord[]; skipped: SkippedAttempt[] }> {
  const attemptsRoot = path.join(
    releaseRuntimeRoot(config.project),
    'state',
    'runtime',
    'attempts',
  );
  const { batches, tooLarge } = attemptBatches(
    await listRemoteAttempts(config, ssh, attemptsRoot),
  );
  const skipped: SkippedAttempt[] = tooLarge.map((file) => ({
    file,
    reason: 'too-large',
  }));
  const records: MirrorRecord[] = [];
  for (const batch of batches) {
    const output = await remoteRead(
      config,
      ssh,
      'root="$1"; shift; for name in "$@"; do printf "%s\\037" "$name"; cat "$root/$name" 2>/dev/null; printf "\\036"; done',
      [attemptsRoot, ...batch],
    );
    for (const document of output.split('\u001e')) {
      const separator = document.indexOf('\u001f');
      if (separator < 0) continue;
      const file = document.slice(0, separator).trim();
      let value: unknown;
      try {
        value = JSON.parse(document.slice(separator + 1));
      } catch {
        skipped.push({ file, reason: 'unreadable' });
        continue;
      }
      const record = attemptRecord(value);
      if (record) records.push(record);
    }
  }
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

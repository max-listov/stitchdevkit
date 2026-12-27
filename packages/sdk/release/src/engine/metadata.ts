import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { computeArtifactIdentity } from '../artifact/hermetic-artifact.ts';
import { commandResourceIdentity } from '../build/build-resource-identity.ts';
import { computeReleaseIdentity } from '../release/identity.ts';
import { createRuntimeGeneration } from '../runtime/generation.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';
import {
  type ArtifactOperationEvidence,
  type ReleaseIdentity,
  ReleaseIdentitySchema,
  type ReleaseMetadata,
  ReleaseMetadataSchema,
  type ReleaseRetentionMetadata,
  ReleaseRetentionMetadataSchema,
} from './evidence-schema.ts';
import type { ReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import type { PrepareCacheEvidence } from './prepare-cache-evidence.ts';
import type { ReusedOutputBindingMap } from './reused-output.ts';
import type { ReleaseGateEvidence } from './schema-core.ts';

export async function createReleaseMetadata(
  options: ReleaseOptions,
  layout: ReleaseLayout,
  previousSha: string | null,
  gateEvidence: ReleaseGateEvidence,
  buildInputFingerprints: Record<string, string>,
  builtOutputs: readonly string[] = [],
  reusedOutputBindings: ReusedOutputBindingMap = {},
  artifactOperations: readonly ArtifactOperationEvidence[] = [],
  prepareCache: PrepareCacheEvidence | null = null,
): Promise<ReleaseMetadata> {
  const subject = (
    await runStageCommand({
      command: 'git',
      args: ['show', '-s', '--format=%s', options.sha],
      cwd: layout.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  const runtime = await options.project.runtime.assertCurrent(layout.releaseRoot);
  return ReleaseMetadataSchema.parse({
    ...commandResourceIdentity(options.project),
    runtimeGenerations: Object.fromEntries(
      options.project.processes.map((entry) => [
        entry.name,
        createRuntimeGeneration(
          {
            project: options.project,
            sha: options.sha,
            releaseRoot: layout.releaseRoot,
            stateRoot: layout.stateRoot,
            currentLink: layout.currentLink,
          },
          entry.name,
        ),
      ]),
    ),
    sha: options.sha,
    subject,
    runtime,
    preparedAt: new Date().toISOString(),
    previousSha,
    activatedAt: null,
    logOffsets: null,
    preflightProbes: {},
    preflightProbeAttempts: {},
    preflightProbeAttemptEvidence: {},
    gateEvidence,
    buildInputFingerprints,
    observationArtifactIdentity: computeArtifactIdentity({
      release: computeReleaseIdentity({ sha: options.sha, buildInputFingerprints }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: runtime.version,
    }),
    builtOutputs: [...builtOutputs].sort(),
    ...(options.plan ? { preparedPlanDigest: canonicalDigest(options.plan) } : {}),
    reusedOutputBindings,
    artifactOperations,
    prepareCache,
    processActivation: null,
    processActivationIntent: null,
    routeCheckpoints: null,
  });
}

export async function readReleaseMetadata(
  layout: ReleaseLayout,
): Promise<ReleaseMetadata> {
  const raw: unknown = JSON.parse(await readFile(layout.metadataPath, 'utf8'));
  return ReleaseMetadataSchema.parse(raw);
}

export async function readReleaseIdentity(
  layout: ReleaseLayout,
): Promise<ReleaseIdentity> {
  const raw: unknown = JSON.parse(await readFile(layout.metadataPath, 'utf8'));
  return ReleaseIdentitySchema.parse(raw);
}

export async function readReleaseRetentionMetadata(
  layout: ReleaseLayout,
): Promise<ReleaseRetentionMetadata> {
  const raw: unknown = JSON.parse(await readFile(layout.metadataPath, 'utf8'));
  return ReleaseRetentionMetadataSchema.parse(raw);
}

export async function writeReleaseMetadata(
  layout: ReleaseLayout,
  metadata: ReleaseMetadata,
): Promise<void> {
  await writeFileAtomic(layout.metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

/**
 * Add the database gates to the record once they have actually run.
 *
 * Written afterwards rather than declared in advance, and that ordering is the
 * whole discipline: evidence naming a gate before it runs is the same false
 * claim as evidence naming one that never did. A release whose database gates
 * fail stops before activation, and its metadata simply never gains them.
 */
export async function recordDatabaseGates(
  layout: ReleaseLayout,
  databaseGates: readonly string[],
): Promise<void> {
  const metadata = await readReleaseMetadata(layout);
  if (
    metadata.gateEvidence.mode !== 'executed' &&
    metadata.gateEvidence.mode !== 'split-executed'
  )
    return;
  await writeReleaseMetadata(layout, {
    ...metadata,
    gateEvidence: { ...metadata.gateEvidence, databaseGates: [...databaseGates] },
  });
}

/**
 * Whether the generation that is serving has finished moving processes onto
 * itself: a completed activation with no intent still outstanding.
 *
 * Cleanup carried this as a private predicate and prepare had no equivalent, so
 * the same question was answered in one place and guessed at in the other.
 */
export function activationIsSettled(
  retention: {
    processActivation: object | null;
    processActivationIntent: object | null;
  } | null,
): boolean {
  return (
    retention !== null &&
    retention.processActivation !== null &&
    retention.processActivationIntent === null
  );
}

/**
 * Whether anything is standing on a candidate **now**.
 *
 * `activatedAt` and `processActivation` say a generation was activated at some
 * point; they do not say it is serving. A release that failed during activation
 * and rolled back leaves both stamped on a generation the fleet has already
 * moved off — and reading them as a live binding produced a deadlock on a
 * production host: the candidate could not be replaced because it looked bound,
 * and it could not stop looking bound without a release that would have had to
 * replace it. Four gigabytes sat there through three attempts, and the only way
 * out was `rm -rf` on the release root, an operation no message names.
 *
 * The escape is positive proof rather than a relaxed rule: another generation
 * is linked as current AND its own activation is settled. If the current link
 * is missing, or the serving generation is still mid-activation, the candidate
 * stays bound exactly as before — the conservative answer is kept for every
 * state that cannot be read, because the failure it guards against is removing
 * a release that is still serving.
 */
export function candidateIsBound(state: {
  sha: string;
  activeSha: string | null;
  metadata: { activatedAt: string | null; processActivation: object | null };
  activeActivationSettled: boolean;
}): boolean {
  if (state.activeSha === state.sha) return true;
  const wasActivated =
    state.metadata.activatedAt !== null || state.metadata.processActivation !== null;
  if (!wasActivated) return false;
  const supersededByASettledActivation =
    state.activeSha !== null && state.activeActivationSettled;
  return !supersededByASettledActivation;
}

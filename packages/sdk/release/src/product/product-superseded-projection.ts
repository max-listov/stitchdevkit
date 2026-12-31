import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ActiveReleaseControlSchema } from '../engine/control.ts';
import { ReleaseCommandSchema } from '../engine/release-command-name.ts';
import { ReleaseStageSchema } from '../engine/schema-core.ts';
import { RuntimePublicationEvidenceSchema } from '../runtime/publication-evidence.ts';

/**
 * Read-only inspection verdict for a superseded calendar version on the target deployment.
 * Any missing authority, unreadable/corrupt evidence, ambiguous recovery or unverified transport
 * resolves fail-closed (`unknown`, `verified`, `running` or `not-attempted`) so release notes
 * are carried forward automatically only when the deployment proves the version attempted
 * deployment and never served.
 */
export const SupersededVersionStateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('failed-unserved') }),
  z.strictObject({ status: z.literal('verified') }),
  z.strictObject({ status: z.literal('running') }),
  z.strictObject({ status: z.literal('not-attempted') }),
  z.strictObject({ status: z.literal('unknown'), detail: z.string().min(1) }),
]);
export type SupersededVersionState = z.infer<typeof SupersededVersionStateSchema>;

/**
 * `deployment-superseded-read/v1`: whether a superseded version of a deployment was attempted and
 * never served, judged by its node from its own registry and evidence (`apps deployment-superseded`).
 */
export const DeploymentSupersededReadSchema = z.strictObject({
  schema: z.literal('deployment-superseded-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  state: SupersededVersionStateSchema,
});

const SupersededRegistryByVersionSchema = z.strictObject({
  sha: GitShaSchema,
  verifiedTargets: z.array(z.string().min(1)),
  unverifiedTargets: z.array(z.string().min(1)),
});

const SupersededRegistryByShaSchema = z.strictObject({
  unitId: z.string().min(1),
  version: z.string().min(1),
});

/**
 * Core fields of a `ReleaseAttempt` checked identically for local and remote reads so a
 * partially truncated or corrupt attempt record never slips through the remote SSH projection.
 */
const SupersededAttemptSummarySchema = z.strictObject({
  schemaVersion: z.literal(2),
  attemptId: z.uuid(),
  sha: GitShaSchema,
  command: ReleaseCommandSchema,
  status: z.enum(['running', 'rehearsed', 'verified', 'failed', 'abandoned']),
  stage: ReleaseStageSchema,
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema.nullable(),
  failureCount: z.number().int().nonnegative(),
  recovery: z.enum(['not-needed', 'rolled-back', 'manual-required', 'unavailable']),
  runtimePublication: RuntimePublicationEvidenceSchema.nullable(),
});

export const SupersededDeploymentFactsSchema = z.strictObject({
  registry: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ok'),
      byVersion: SupersededRegistryByVersionSchema.nullable(),
      bySha: SupersededRegistryByShaSchema.nullable(),
    }),
    z.strictObject({ status: z.literal('error'), detail: z.string().min(1) }),
  ]),
  receipt: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('missing') }),
    z.strictObject({
      status: z.literal('present'),
      schemaVersion: z.literal(3),
      receiptStatus: z.literal('verified'),
      sha: GitShaSchema,
    }),
    z.strictObject({ status: z.literal('error'), detail: z.string().min(1) }),
  ]),
  active: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('missing') }),
    z.strictObject({ status: z.literal('present'), raw: z.unknown() }),
    z.strictObject({ status: z.literal('error'), detail: z.string().min(1) }),
  ]),
  attempts: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('missing') }),
    z.strictObject({
      status: z.literal('ok'),
      entries: z.array(
        z.discriminatedUnion('status', [
          z.strictObject({ status: z.literal('ok'), raw: z.unknown() }),
          z.strictObject({ status: z.literal('error'), detail: z.string().min(1) }),
        ]),
      ),
    }),
    z.strictObject({ status: z.literal('error'), detail: z.string().min(1) }),
  ]),
});
export type SupersededDeploymentFacts = z.infer<typeof SupersededDeploymentFactsSchema>;

const DEPLOY_ATTEMPT_COMMANDS = new Set(['auto', 'deploy', 'bootstrap']);
const REHEARSAL_COMMANDS = new Set(['prewarm', 'rehearse']);
const SAFE_RECOVERIES = new Set(['not-needed', 'rolled-back']);
const SAFE_RUNTIME_PUBLICATION_STATUSES = new Set([
  'not-attempted',
  'not-configured',
  'refused',
]);

/** Single decision rule shared by local and remote superseded-version inspection. */
export function classifySupersededFacts(
  facts: SupersededDeploymentFacts,
  expected: { unitId: string; version: string; sha: string },
): SupersededVersionState {
  if (facts.registry.status === 'error')
    return { status: 'unknown', detail: facts.registry.detail };
  if (facts.registry.bySha !== null) {
    return {
      status: 'unknown',
      detail: `registry holds ${expected.sha.slice(0, 12)} under ${facts.registry.bySha.unitId}@${facts.registry.bySha.version}`,
    };
  }
  if (facts.registry.byVersion !== null) {
    if (facts.registry.byVersion.sha !== expected.sha) {
      return {
        status: 'unknown',
        detail: `registry entry for ${expected.unitId}@${expected.version} names a different sha`,
      };
    }
    if (facts.registry.byVersion.verifiedTargets.length > 0)
      return { status: 'verified' };
  }

  if (facts.receipt.status === 'error')
    return { status: 'unknown', detail: facts.receipt.detail };
  if (facts.receipt.status === 'present') {
    if (facts.receipt.sha !== expected.sha)
      return { status: 'unknown', detail: 'lifecycle receipt sha mismatch' };
    return { status: 'verified' };
  }

  if (facts.active.status === 'error')
    return { status: 'unknown', detail: facts.active.detail };
  if (facts.active.status === 'present') {
    const active = ActiveReleaseControlSchema.safeParse(facts.active.raw);
    if (!active.success)
      return { status: 'unknown', detail: 'active release control is invalid' };
    if (active.data.sha === expected.sha) return { status: 'running' };
  }

  if (facts.attempts.status === 'error')
    return { status: 'unknown', detail: facts.attempts.detail };
  if (facts.attempts.status === 'missing' || facts.attempts.entries.length === 0)
    return { status: 'not-attempted' };

  const attempts: z.infer<typeof SupersededAttemptSummarySchema>[] = [];
  for (const entry of facts.attempts.entries) {
    if (entry.status === 'error') return { status: 'unknown', detail: entry.detail };
    const parsed = SupersededAttemptSummarySchema.safeParse(entry.raw);
    if (!parsed.success)
      return { status: 'unknown', detail: 'archived release attempt is invalid' };
    if (parsed.data.sha !== expected.sha)
      return { status: 'unknown', detail: 'archived release attempt sha mismatch' };
    attempts.push(parsed.data);
  }

  if (attempts.some((attempt) => attempt.status === 'verified'))
    return { status: 'verified' };
  if (attempts.some((attempt) => attempt.status === 'running'))
    return { status: 'running' };
  for (const attempt of attempts) {
    if (attempt.status === 'abandoned')
      return { status: 'unknown', detail: 'superseded release has an abandoned attempt' };
    if (!SAFE_RECOVERIES.has(attempt.recovery)) {
      return {
        status: 'unknown',
        detail: `superseded release recovery is ${attempt.recovery}`,
      };
    }
    if (
      attempt.runtimePublication !== null &&
      !SAFE_RUNTIME_PUBLICATION_STATUSES.has(attempt.runtimePublication.status)
    ) {
      return {
        status: 'unknown',
        detail: `superseded release runtime publication status is ${attempt.runtimePublication.status}`,
      };
    }
    if (attempt.status === 'rehearsed' && !REHEARSAL_COMMANDS.has(attempt.command)) {
      return {
        status: 'unknown',
        detail: `unexpected rehearsed attempt for command ${attempt.command}`,
      };
    }
  }
  const hasFailedDeploy = attempts.some(
    (attempt) =>
      attempt.status === 'failed' &&
      attempt.finishedAt !== null &&
      DEPLOY_ATTEMPT_COMMANDS.has(attempt.command),
  );
  return hasFailedDeploy ? { status: 'failed-unserved' } : { status: 'not-attempted' };
}

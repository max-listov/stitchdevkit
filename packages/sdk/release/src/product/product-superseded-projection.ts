import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/index.ts';
import { ActiveReleaseControlSchema } from '../engine/control.ts';
import { ReleaseCommandSchema, ReleaseStageSchema } from '../engine/schema-core.ts';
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
export const SupersededAttemptSummarySchema = z.strictObject({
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

/**
 * Compact node-side fact projection (`<= ~1 KiB` regardless of registry size). It reads only
 * the four target deployment records for `(unitId, version, sha)` and leaves classification to
 * `classifySupersededFacts` so local and remote paths share one decision rule.
 */
export const SUPERSEDED_FACTS_PROJECTION = `
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const [runtimeRoot, registryFile, unitId, version, sha] = Bun.argv.slice(1);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
const detailOf = (error) => (error instanceof Error ? error.message : String(error));
const isAbsent = (error) => Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');

async function readRegistry() {
  try {
    const parsed = JSON.parse(await readFile(registryFile, 'utf8'));
    if (!isObject(parsed) || parsed.schema !== 'product-release-registry/v1' || !Array.isArray(parsed.publications)) {
      return { status: 'error', detail: 'invalid product-release-registry schema' };
    }
    if (parsed.unverifiedTargets !== undefined && !Array.isArray(parsed.unverifiedTargets)) {
      return { status: 'error', detail: 'invalid unverifiedTargets list' };
    }
    const unverified = [];
    for (const item of parsed.unverifiedTargets ?? []) {
      if (!isObject(item) || !isNonEmptyString(item.unitId) || !isNonEmptyString(item.version) || !isNonEmptyString(item.target)) {
        return { status: 'error', detail: 'invalid unverifiedTargets entry' };
      }
      if (item.unitId === unitId && item.version === version) unverified.push(item.target);
    }
    const unverifiedSet = new Set(unverified);
    const seen = new Set();
    let byVersion = null;
    let bySha = null;
    for (const entry of parsed.publications) {
      const release = isObject(entry) ? entry.release : null;
      const unit = isObject(release) ? release.unit : null;
      const identity = isObject(release) ? release.identity : null;
      if (
        !isObject(entry) ||
        !isObject(release) ||
        !isObject(unit) ||
        !isObject(identity) ||
        !isNonEmptyString(unit.id) ||
        !isNonEmptyString(release.version) ||
        !isNonEmptyString(identity.sha) ||
        !Array.isArray(entry.artifacts) ||
        entry.artifacts.length === 0
      ) {
        return { status: 'error', detail: 'invalid publication entry in registry' };
      }
      const key = unit.id + '@' + release.version;
      if (seen.has(key)) return { status: 'error', detail: 'duplicate product version in registry' };
      seen.add(key);
      const targets = [];
      for (const artifact of entry.artifacts) {
        if (!isObject(artifact) || !isNonEmptyString(artifact.target)) {
          return { status: 'error', detail: 'invalid artifact entry in registry' };
        }
        targets.push(artifact.target);
      }
      if (unit.id === unitId && release.version === version) {
        byVersion = {
          sha: identity.sha,
          verifiedTargets: targets.filter((target) => !unverifiedSet.has(target)),
          unverifiedTargets: targets.filter((target) => unverifiedSet.has(target)),
        };
      } else if (identity.sha === sha && bySha === null) {
        bySha = { unitId: unit.id, version: release.version };
      }
    }
    return { status: 'ok', byVersion, bySha };
  } catch (error) {
    return { status: 'error', detail: 'product-registry-unavailable: ' + detailOf(error) };
  }
}

async function readReceipt() {
  const file = path.join(runtimeRoot, 'state', 'runtime', 'receipts', sha + '.json');
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (
      !isObject(parsed) ||
      parsed.schemaVersion !== 3 ||
      parsed.status !== 'verified' ||
      !isNonEmptyString(parsed.sha) ||
      !isNonEmptyString(parsed.verifiedAt) ||
      !isObject(parsed.freshVerification) ||
      parsed.freshVerification.sha !== parsed.sha
    ) {
      return { status: 'error', detail: 'lifecycle receipt is invalid' };
    }
    return { status: 'present', schemaVersion: 3, receiptStatus: 'verified', sha: parsed.sha };
  } catch (error) {
    if (isAbsent(error)) return { status: 'missing' };
    return { status: 'error', detail: 'lifecycle receipt unreadable: ' + detailOf(error) };
  }
}

async function readActive() {
  const file = path.join(runtimeRoot, 'state', 'runtime', 'control', 'active.json');
  try {
    return { status: 'present', raw: JSON.parse(await readFile(file, 'utf8')) };
  } catch (error) {
    if (isAbsent(error)) return { status: 'missing' };
    return { status: 'error', detail: 'active control unreadable: ' + detailOf(error) };
  }
}

async function readAttempts() {
  const dir = path.join(runtimeRoot, 'state', 'runtime', 'attempts');
  let names;
  try {
    names = (await readdir(dir))
      .filter((name) => name.startsWith(sha + '-') && name.endsWith('.json'))
      .sort();
  } catch (error) {
    if (isAbsent(error)) return { status: 'missing' };
    return { status: 'error', detail: 'attempts directory unreadable: ' + detailOf(error) };
  }
  const entries = [];
  for (const name of names) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
      if (
        !isObject(parsed) ||
        typeof parsed.candidateReused !== 'boolean' ||
        (parsed.failureKind !== null && !isNonEmptyString(parsed.failureKind)) ||
        !isObject(parsed.database) ||
        !isNonEmptyString(parsed.database.mode) ||
        !isObject(parsed.releaseContent) ||
        !isNonEmptyString(parsed.releaseContent.status) ||
        !Array.isArray(parsed.stages)
      ) {
        entries.push({ status: 'error', detail: name + ' is missing required attempt structure' });
        continue;
      }
      entries.push({
        status: 'ok',
        raw: {
          schemaVersion: parsed.schemaVersion,
          attemptId: parsed.attemptId,
          sha: parsed.sha,
          command: parsed.command,
          status: parsed.status,
          stage: parsed.stage,
          startedAt: parsed.startedAt,
          finishedAt: parsed.finishedAt,
          failureCount: parsed.failureCount,
          recovery: parsed.recovery,
          runtimePublication: parsed.runtimePublication ?? null,
        },
      });
    } catch (error) {
      entries.push({ status: 'error', detail: name + ' unreadable: ' + detailOf(error) });
    }
  }
  return { status: 'ok', entries };
}

console.log(JSON.stringify({
  registry: await readRegistry(),
  receipt: await readReceipt(),
  active: await readActive(),
  attempts: await readAttempts(),
}));
`;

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

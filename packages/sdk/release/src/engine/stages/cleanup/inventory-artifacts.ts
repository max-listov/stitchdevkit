import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../../src/fs-presence.ts';
import { canonicalDigest, lstatOrNull, presenceOf } from '../../../../../src/index.ts';
import { Pm2TemporaryAttemptReferenceSchema } from '../../../process/pm2-temporary-reconciliation-contract.ts';
import type { RetentionArtifact } from '../../../release/capacity-retention-contract.ts';
import { ReleaseInvocationPointerSchema } from '../../attempt.ts';
import { BUILD_CACHE_ENTRIES_FILE } from '../../build-cache-transfer.ts';
import { ReleaseAttemptSchema } from '../../outcome-schema.ts';
import { PREPARE_CACHE_VERDICT_FILE } from '../../prepare-cache-verdict.ts';
import { type CleanupRun, inventoryChildren, measureInventoryClass } from './run.ts';

/** How long a cache or staging child must sit before an unfinished one is eligible for removal. */
const STAGING_EXPIRY_MS = 60 * 60 * 1_000;
const CACHE_ENTRY_NAME = /^[0-9a-f]{64}(?:\.next-\d+)?$/u;
const CACHE_STAGING_NAME = /\.next-/u;
const EVIDENCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const BUILD_CACHE_RETAINED_ENTRIES = 2;
const EVIDENCE_RETAINED_ENTRIES = 100_000;
const DEFAULT_EVIDENCE_TTL_DAYS = 30;

/** A root of owned cache entries, in the shape `inventoryOwnedChildren` reads. */
interface OwnedCacheRoot {
  artifactClass: 'prepare-cache' | 'build-cache' | 'gate-cache';
  ownerId: string;
  statePath: string;
  retainedEntries: number;
  validName: RegExp;
  expiryName: RegExp;
  ownBookkeeping?: ReadonlySet<string>;
}

/** Every cache root the project declares, in the order their classes are reported. */
function ownedCacheRoots(run: CleanupRun): OwnedCacheRoot[] {
  const { project } = run.options;
  const roots: OwnedCacheRoot[] = [];
  if (project.prepareCache)
    roots.push({
      artifactClass: 'prepare-cache',
      ownerId: project.prepareCache.id,
      statePath: project.prepareCache.statePath,
      retainedEntries: project.prepareCache.retainedEntries,
      validName: /^[0-9a-f]{64}(?:\.preparing-\d+-[0-9a-f-]+)?$/u,
      expiryName: /\.preparing-/u,
      ownBookkeeping: new Set([PREPARE_CACHE_VERDICT_FILE]),
    });
  for (const cache of project.buildCaches)
    roots.push({
      artifactClass: 'build-cache',
      ownerId: cache.id,
      statePath: cache.statePath,
      retainedEntries: BUILD_CACHE_RETAINED_ENTRIES,
      validName: CACHE_ENTRY_NAME,
      expiryName: CACHE_STAGING_NAME,
      ownBookkeeping: new Set([BUILD_CACHE_ENTRIES_FILE]),
    });
  for (const cache of project.gateCaches)
    roots.push({
      artifactClass: 'gate-cache',
      ownerId: cache.id,
      statePath: cache.statePath,
      retainedEntries: cache.retainedEntries,
      validName: CACHE_ENTRY_NAME,
      expiryName: CACHE_STAGING_NAME,
    });
  return roots;
}

/** The artifacts of one class summarised as inventory evidence, counting what was reused from the previous plan. */
function summarizeOwnedInventoryArtifacts(
  run: CleanupRun,
  artifacts: readonly RetentionArtifact[],
) {
  const reused = run.reusedInventoryArtifacts;
  return {
    artifacts: artifacts.length,
    bytes: artifacts.reduce((total, artifact) => total + artifact.bytes, 0),
    measuredArtifacts: artifacts.filter((artifact) => !reused.has(artifact.artifactId))
      .length,
    reusedArtifacts: artifacts.filter((artifact) => reused.has(artifact.artifactId))
      .length,
  };
}

/** The prepare, build and gate caches the project declares; entries past their retention are eligible. */
export async function inventoryOwnedCaches(
  run: CleanupRun,
): Promise<RetentionArtifact[]> {
  const artifacts: RetentionArtifact[] = [];
  for (const cache of ownedCacheRoots(run))
    artifacts.push(
      ...(await measureInventoryClass(
        run,
        cache.artifactClass,
        () =>
          inventoryChildren(run, {
            artifactClass: cache.artifactClass,
            ownerId: cache.ownerId,
            root: path.join(run.layout.stateRoot, cache.statePath),
            retainedEntries: cache.retainedEntries,
            validName: cache.validName,
            ...(cache.ownBookkeeping ? { ownBookkeeping: cache.ownBookkeeping } : {}),
            eligibleBefore: Date.now() - STAGING_EXPIRY_MS,
            expiryName: cache.expiryName,
          }),
        (found) => summarizeOwnedInventoryArtifacts(run, found),
      )),
    );
  return artifacts;
}

const ReconciledAttemptsSchema = z.looseObject({
  attempts: z.array(Pm2TemporaryAttemptReferenceSchema),
});

/**
 * The attempt files the reconciliation receipts beside them were proved from, or `null` when a
 * receipt cannot be read. The temporary PM2 history re-proves each receipt from these bytes, so
 * losing one to the TTL would turn every later history read into an answer of `unavailable`.
 */
export async function attemptsNamedByReconciliations(
  attemptsRoot: string,
): Promise<ReadonlySet<string> | null> {
  const root = path.join(path.dirname(attemptsRoot), 'pm2-temporary-reconciliations');
  const named = new Set<string>();
  try {
    const entries = await readdir(root).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    for (const entry of entries.filter((name) => name.endsWith('.json'))) {
      const receipt = ReconciledAttemptsSchema.parse(
        JSON.parse(await readFile(path.join(root, entry), 'utf8')),
      );
      for (const { sha, attemptId } of receipt.attempts)
        named.add(`${sha}-${attemptId}.json`);
    }
    return named;
  } catch (cause) {
    console.error(`cleanup-reconciliation-unreadable: ${root}`, cause);
    return null;
  }
}

/**
 * The unresolved-invocation pin of one evidence file.
 *
 * An attempt report is pinned while its attempt is `running` or `failed`; an invocation
 * pointer is pinned while the attempt it names is unresolved. Evidence whose resolution
 * cannot be read is treated as unresolved: it is kept, not swept.
 */
async function evidencePins(
  run: CleanupRun,
  invocationPointers: boolean,
  target: string,
  name: string,
  reconciled: ReadonlySet<string> | null,
): Promise<RetentionArtifact['pins']> {
  if (!name.endsWith('.json')) return [];
  if (!invocationPointers && (reconciled === null || reconciled.has(name)))
    return ['unresolved-invocation'];
  const read = await presenceOf(() => readFile(target, 'utf8'));
  if (read.status === 'absent') return [];
  if (read.status === 'unavailable') {
    console.error(`cleanup-evidence-unreadable: ${target}`, read.cause);
    return ['unresolved-invocation'];
  }
  const raw = read.value;
  if (!raw) return [];
  if (invocationPointers) {
    const pointer = ReleaseInvocationPointerSchema.safeParse(JSON.parse(raw));
    return pointer.success && run.unresolvedAttemptIds.has(pointer.data.attemptId)
      ? ['unresolved-invocation']
      : [];
  }
  const parsed = ReleaseAttemptSchema.safeParse(JSON.parse(raw));
  return parsed.success &&
    (parsed.data.status === 'running' || parsed.data.status === 'failed')
    ? ['unresolved-invocation']
    : [];
}

/** The attempt reports and invocation pointers; resolved ones older than the evidence TTL are eligible. */
export async function inventoryEvidence(run: CleanupRun): Promise<RetentionArtifact[]> {
  const { layout, options } = run;
  const evidenceCutoff =
    Date.now() -
    (options.project.retention?.evidenceTtlDays ?? DEFAULT_EVIDENCE_TTL_DAYS) *
      24 *
      60 *
      60 *
      1_000;
  const reconciled = await attemptsNamedByReconciliations(layout.attemptsRoot);
  const artifacts: RetentionArtifact[] = [];
  for (const evidenceRoot of [layout.attemptsRoot, layout.invocationsRoot]) {
    const invocationPointers = evidenceRoot === layout.invocationsRoot;
    artifacts.push(
      ...(await measureInventoryClass(
        run,
        'evidence',
        () =>
          inventoryChildren(run, {
            artifactClass: 'evidence',
            ownerId: path.basename(evidenceRoot),
            root: evidenceRoot,
            retainedEntries: EVIDENCE_RETAINED_ENTRIES,
            eligibleBefore: evidenceCutoff,
            validName: EVIDENCE_NAME,
            /*
             * A running attempt's stage log is being appended to while this pass reads it:
             * the cleanup's own commands write into it. Inventoried, its size and time
             * moved between the plan and the revalidation before each removal, so the
             * second removal of any pass found the plan "stale" and the run ended
             * `partial` on an artifact nobody meant to touch. It is not a candidate
             * either way — the attempt is unresolved — so it stays out of the inventory
             * until the attempt closes, and is judged then like every other log.
             */
            ...(invocationPointers ? {} : { ownBookkeeping: run.liveStageLogs }),
            pinsFor: (target, name) =>
              evidencePins(run, invocationPointers, target, name, reconciled),
          }),
        (found) => summarizeOwnedInventoryArtifacts(run, found),
      )),
    );
  }
  return artifacts;
}

/**
 * The `current.next-<sha>` link a switch left behind, as evidence eligible for removal.
 *
 * A symlink is owned; anything else under that name is ambiguous and is never removed. The
 * target is recorded on the run so the removal stage can find it by its artifact id.
 */
export async function inventoryTemporaryLink(
  run: CleanupRun,
): Promise<RetentionArtifact[]> {
  const { layout, options } = run;
  const temporaryLink = path.join(layout.runtimeRoot, `current.next-${options.sha}`);
  const temporaryStatus = await lstatOrNull(temporaryLink);
  if (!temporaryStatus) return [];
  const linkTarget = temporaryStatus.isSymbolicLink()
    ? await readlink(temporaryLink)
    : null;
  const identity = canonicalDigest({ temporaryLink, linkTarget });
  const artifactId = `evidence:${identity.slice(0, 40)}`;
  run.retentionTargets.set(artifactId, {
    target: temporaryLink,
    identity,
    root: layout.runtimeRoot,
    allowSymlink: true,
  });
  return [
    {
      artifactId,
      class: 'evidence',
      bytes: temporaryStatus.size,
      digest: canonicalDigest({ identity, bytes: temporaryStatus.size }),
      createdAt: temporaryStatus.mtime.toISOString(),
      owner: temporaryStatus.isSymbolicLink() ? 'owned' : 'ambiguous',
      lifecycle: 'eligible',
      pins: [],
    },
  ];
}

/** Every refused release root as an ambiguous artifact the plan retains and never removes. */
export function refusedCandidateArtifacts(run: CleanupRun): RetentionArtifact[] {
  return run.candidates
    .filter((entry) => entry.outcome === 'refused')
    .map((candidate) => ({
      artifactId: `ambiguous-${canonicalDigest(candidate).slice(0, 32)}`,
      class: 'release',
      bytes: 0,
      digest: canonicalDigest(candidate),
      createdAt: new Date(0).toISOString(),
      owner: 'ambiguous',
      lifecycle: 'retained',
      pins: [],
    }));
}

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { attemptLogFileName } from '../../../release/log-artifact-contract.ts';
import { resolveRuntimeManifestRetentionPins } from '../../../runtime/manifest-registry.ts';
import { operatorLine } from '../../command-output.ts';
import type { ReleaseRetentionMetadata } from '../../evidence-schema.ts';
import { createReleaseLayout, pathExists } from '../../layout.ts';
import { activationIsSettled, readReleaseRetentionMetadata } from '../../metadata.ts';
import { ReleaseAttemptSchema } from '../../outcome-schema.ts';
import { rollbackReachRefusal } from '../rollback-reach.ts';
import { allowedGenerations } from './generations.ts';
import { pinActiveProcessEvidence, pinIntentBoundReleases } from './process-pins.ts';
import type { CleanupRun } from './run.ts';

/**
 * Whether a release root is a checkout that nothing ever served.
 *
 * The retention window counted directories, newest first, and a release that
 * failed before it could activate is the newest directory there is — so it took
 * a generation slot and evicted a real rollback target to do it. The bytes are
 * only half the cost: the other half is the good generation displaced by a tree
 * that can never be rolled into, because there is nothing in it that ever ran.
 *
 * Measured on a shared production host, 150 GB at 100% with zero free: a
 * release failed at `verify`, rolled back correctly, and left a 2.9 GB checkout
 * holding a generation. That is a failure feeding itself — the attempt failed
 * *because* the host had no space, and keeping what it laid down makes the next
 * attempt likelier to fail the same way. On that host it was the database that
 * ran out of room, so every application on the machine went down, not only the
 * one being released.
 *
 * Absent metadata is not an answer and does not qualify: a root that never got
 * as far as writing its identity is an interrupted candidate, which has its own
 * removal path and its own proof of cleanliness.
 */
export function neverServed(
  metadata:
    | Pick<
        ReleaseRetentionMetadata,
        'activatedAt' | 'processActivation' | 'processActivationIntent'
      >
    | null
    | undefined,
): boolean {
  if (!metadata) return false;
  return (
    metadata.activatedAt === null &&
    metadata.processActivation === null &&
    metadata.processActivationIntent === null
  );
}

/**
 * A candidate is unserved for a while by design: between `prepare` and `activate` that is
 * exactly what it is, and the release this invocation is about is the one candidate cleanup
 * must never mistake for litter. In a full run its own `running` attempt says so; a caller
 * driving the stages directly has no attempt to say it with, and neither does a deferred
 * collection.
 */
function thisInvocationsCandidate(run: CleanupRun, sha: string): boolean {
  return sha === run.options.sha && sha !== run.abandonedSha;
}

/**
 * Retains the serving release and the generations the runtime manifest registry names.
 *
 * A rollback generation no rollback can reach protects nothing, so it is not pinned; every
 * other manifest generation is, and the releases that cannot be reached are remembered with
 * the refusal a rollback would meet.
 */
export async function pinManifestReleases(run: CleanupRun): Promise<void> {
  const { layout } = run;
  const manifestPins = await resolveRuntimeManifestRetentionPins({
    runtimeRoot: layout.runtimeRoot,
    releasesRoot: layout.releasesRoot,
  });
  for (const sha of manifestPins.absentRollbackReleaseShas) {
    operatorLine(
      `→ runtime manifest names ${sha.slice(0, 12)} as its rollback target, and that release is gone: nothing to pin`,
    );
  }
  if (run.activeSha) run.keep.add(run.activeSha);
  for (const sha of manifestPins.activeReleaseShas) {
    run.keep.add(sha);
    run.manifestActive.add(sha);
  }
  for (const release of run.releases) {
    if (release.interrupted) continue;
    const refusal = await rollbackReachRefusal({
      layout,
      sha: release.sha,
      activeSha: run.activeSha,
    });
    if (refusal) run.unreachable.set(release.sha, refusal);
  }
  for (const sha of manifestPins.rollbackReleaseShas) {
    if (run.unreachable.has(sha)) continue;
    run.keep.add(sha);
    run.manifestRollback.add(sha);
  }
}

/**
 * Fills the declared number of generations, newest first, with releases that can serve again.
 *
 * A release nothing ever served does not count, and neither does one no rollback can reach.
 * When the serving release has no evidence of its own nothing can be judged, so every release
 * is kept.
 */
export async function retainMinimumGenerations(run: CleanupRun): Promise<void> {
  const { options, keep } = run;
  const minimumGenerations = allowedGenerations(
    options.project,
    run.nodeGenerationCeiling,
  );
  for (const release of run.releases) {
    if (release.interrupted) continue;
    /* tolerates: retention metadata that cannot be read; it is null, which `neverServed` answers false, so the generation is kept. */
    run.retentionMetadata.set(
      release.sha,
      await readReleaseRetentionMetadata(
        createReleaseLayout({ ...options, sha: release.sha }),
      ).catch(() => null),
    );
  }
  let retainedGenerations = run.releases.filter(
    (release) => !release.interrupted && keep.has(release.sha),
  ).length;
  for (const release of run.releases) {
    if (release.interrupted || retainedGenerations >= minimumGenerations) continue;
    if (run.unreachable.has(release.sha)) continue;
    if (
      !thisInvocationsCandidate(run, release.sha) &&
      neverServed(run.retentionMetadata.get(release.sha))
    )
      continue;
    if (!keep.has(release.sha)) {
      keep.add(release.sha);
      retainedGenerations += 1;
    }
  }
  if (run.activeEvidenceMissing) {
    for (const release of run.releases) keep.add(release.sha);
  }
}

/** The serving release's retention metadata, or `null` when it has none to read. */
async function readActiveRetention(
  run: CleanupRun,
): Promise<ReleaseRetentionMetadata | null> {
  if (!run.activeSha) return null;
  const activeLayout = createReleaseLayout({ ...run.options, sha: run.activeSha });
  return (await pathExists(activeLayout.metadataPath))
    ? await readReleaseRetentionMetadata(activeLayout)
    : null;
}

/**
 * Retains what running or rolling back processes still depend on.
 *
 * Returns whether the serving release settled its activation, which also decides how the
 * unresolved attempts are pinned.
 */
export async function pinProcessBoundReleases(run: CleanupRun): Promise<boolean> {
  const activeRetention = await readActiveRetention(run);
  const activationSettled = activationIsSettled(activeRetention);
  await pinIntentBoundReleases(run, activationSettled);
  if (activeRetention && run.activeSha)
    await pinActiveProcessEvidence(run, run.activeSha, activeRetention);
  return activationSettled;
}

/**
 * Retains the releases of attempts that are still unresolved.
 *
 * `abandoned` is settled and deliberately absent from the pins. A run whose process stopped
 * existing used to hold its generation and its invocation pointer forever, because `running`
 * is a hard pin and nothing could move it off that word; closing the attempt is what gives
 * the slot back. A failed attempt keeps its report, which is retained either way, and its
 * release tree only while the serving release has not settled (or is that release): the same
 * rule as the intent pin.
 */
export async function pinUnresolvedAttempts(
  run: CleanupRun,
  activationSettled: boolean,
): Promise<void> {
  const { layout } = run;
  if (!(await pathExists(layout.attemptsRoot))) return;
  for (const entry of await readdir(layout.attemptsRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const parsed = ReleaseAttemptSchema.safeParse(
      JSON.parse(await readFile(path.join(layout.attemptsRoot, entry.name), 'utf8')),
    );
    if (
      !parsed.success ||
      (parsed.data.status !== 'running' && parsed.data.status !== 'failed')
    )
      continue;
    run.unresolvedAttemptIds.add(parsed.data.attemptId);
    if (parsed.data.status === 'running')
      run.liveStageLogs.add(attemptLogFileName(parsed.data.sha, parsed.data.attemptId));
    if (
      parsed.data.sha !== run.abandonedSha &&
      (parsed.data.status === 'running' ||
        !activationSettled ||
        parsed.data.sha === run.activeSha)
    ) {
      run.unresolvedReleaseShas.add(parsed.data.sha);
      run.keep.add(parsed.data.sha);
    }
  }
}

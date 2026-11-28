import path from 'node:path';
import type { ReleaseRetentionMetadata } from '../../evidence-schema.ts';
import type { ReleaseLayout } from '../../layout.ts';
import { createReleaseLayout } from '../../layout.ts';
import { readReleaseRetentionMetadata } from '../../metadata.ts';
import { validateRetainedProcessActivation } from '../../retained-process-activation.ts';
import type { CleanupRun } from './run.ts';

/**
 * A release root a process binding or snapshot names must be a direct child of the releases
 * root named by its own SHA. Anything else would let evidence on disk pin, and so keep, a path
 * outside the directory this cleanup owns.
 */
export function assertInsideReleasesRoot(
  layout: ReleaseLayout,
  kind: 'binding' | 'snapshot',
  releaseRoot: string,
  sha: string,
): void {
  if (
    path.dirname(releaseRoot) !== layout.releasesRoot ||
    path.basename(releaseRoot) !== sha
  )
    throw new Error(`Process ${kind} escapes releases root: ${releaseRoot}`);
}

function pinProcessRelease(
  run: CleanupRun,
  kind: 'binding' | 'snapshot',
  releaseRoot: string,
  sha: string,
): void {
  assertInsideReleasesRoot(run.layout, kind, releaseRoot, sha);
  run.keep.add(sha);
  run.processBound.add(sha);
}

/**
 * Retains the generations an unsettled activation intent names.
 *
 * An intent is written before activation and cleared when it succeeds, so a release that
 * failed at activate, verify or cleanup keeps its intent. While the serving release has not
 * settled its own activation that intent still protects a rollback that can happen; once it
 * has, the intent of an earlier attempt protects nothing and pinning by it would hold every
 * generation it named forever. The serving release's own intent is always honoured.
 */
export async function pinIntentBoundReleases(
  run: CleanupRun,
  activationSettled: boolean,
): Promise<void> {
  for (const release of run.releases) {
    if (release.interrupted) continue;
    if (activationSettled && release.sha !== run.activeSha) continue;
    const retention = await readReleaseRetentionMetadata(
      createReleaseLayout({ ...run.options, sha: release.sha }),
    );
    const intent = retention.processActivationIntent;
    if (!intent) continue;
    run.keep.add(release.sha);
    run.processBound.add(release.sha);
    for (const binding of [
      ...Object.values(intent.intendedBindings),
      ...Object.values(intent.previousBindings),
    ])
      pinProcessRelease(run, 'binding', binding.releaseRoot, binding.sha);
  }
}

/**
 * Retains what the serving release's own process evidence names: its bindings, its intent's
 * bindings and the snapshots a rollback would restore, after the evidence itself is validated.
 */
export async function pinActiveProcessEvidence(
  run: CleanupRun,
  activeSha: string,
  metadata: ReleaseRetentionMetadata,
): Promise<void> {
  await validateRetainedProcessActivation({
    options: run.options,
    layout: createReleaseLayout({ ...run.options, sha: activeSha }),
    metadata,
  });
  const bindings = [
    ...Object.values(metadata.processActivation?.bindings ?? {}),
    ...Object.values(metadata.processActivationIntent?.intendedBindings ?? {}),
    ...Object.values(metadata.processActivationIntent?.previousBindings ?? {}),
  ];
  for (const binding of bindings)
    pinProcessRelease(run, 'binding', binding.releaseRoot, binding.sha);
  const snapshots = [
    ...Object.values(metadata.processActivation?.after ?? {}),
    ...Object.values(metadata.processActivationIntent?.before ?? {}),
  ];
  for (const snapshot of snapshots)
    pinProcessRelease(run, 'snapshot', snapshot.releaseRoot, snapshot.releaseSha);
}

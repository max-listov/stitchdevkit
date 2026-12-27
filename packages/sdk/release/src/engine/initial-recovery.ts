import { lstat, readFile, unlink } from 'node:fs/promises';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  isUnsettledInitialRelease,
  unsettledServingMessage,
} from '../plan/serving-composition.ts';
import { ServingCompositionRefusal } from '../plan/serving-composition-refusal.ts';
import { operatorLine } from './command-output.ts';
import { createReleaseLayout, getActiveReleaseSha } from './layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { releaseProcessContextFor } from './release-process-context.ts';
import { restoreActivationRoutes } from './stages/activate-routes.ts';

export async function recoverInitialRelease(options: ReleaseOptions): Promise<boolean> {
  const recover = options.project.processSupervisor.recoverInitial;
  if (!recover) return false;
  const layout = createReleaseLayout(options);
  const active = await getActiveReleaseSha(layout);
  if (active && active !== options.sha)
    throw new Error('Initial recovery refuses a different active generation');
  const recovered = await recover(releaseProcessContextFor(options));
  if (!recovered) return false;
  const metadata = await readReleaseMetadata(layout);
  await restoreActivationRoutes({
    checkpoints: metadata.routeCheckpoints ?? [],
    ...(options.nodeStateRoot ? { stateRoot: options.nodeStateRoot } : {}),
    ...(options.nodeProfileFile ? { profileFile: options.nodeProfileFile } : {}),
  });
  if (active) {
    if (!(await lstat(layout.currentLink)).isSymbolicLink())
      throw new Error('Initial recovery current is not a symlink');
    await unlink(layout.currentLink);
  }
  await writeReleaseMetadata(layout, { ...metadata, processActivationIntent: null });
  return true;
}

/**
 * Unwind an unsettled initial release left behind by an earlier failed first activation (for
 * example under `manual` recovery after initial database migrations, or from a prior DevKit
 * version). Caller invariant: the deployment lock (`.deploy.lock`) is owned by the caller
 * (`release-launcher.sh` fd 9 or `runConfirmedInstallation`); do not re-acquire it here.
 */
export async function clearUnsettledInitialRelease(
  options: ReleaseOptions,
): Promise<boolean> {
  const activeSha = await getActiveReleaseSha(createReleaseLayout(options));
  if (!activeSha) return false;
  const activeOptions: ReleaseOptions = { ...options, sha: activeSha };
  const activeLayout = createReleaseLayout(activeOptions);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(activeLayout.metadataPath, 'utf8'));
  } catch {
    // tolerates: missing or unreadable active release marker; never unlink `current` without proving it is an unsettled initial release.
    return false;
  }
  if (!isUnsettledInitialRelease(raw)) return false;
  const recovered = await recoverInitialRelease(activeOptions);
  if (!recovered) {
    const environment =
      resolveReleaseObservationIdentity(options.project)?.environment ?? 'production';
    const reason = options.project.processSupervisor.recoverInitial
      ? `cannot prove all active units belong to ${activeSha}`
      : 'the process supervisor does not support initial release recovery';
    throw new ServingCompositionRefusal(
      'serving-composition-unsettled',
      `refused to clear unsettled initial release ${activeSha} automatically (${reason}); ${unsettledServingMessage(environment)}`,
    );
  }
  operatorLine(
    `↷ cleared unsettled initial release ${activeSha.slice(0, 7)} before deploying ${options.sha.slice(0, 7)}`,
  );
  return true;
}

import path from 'node:path';
import { canonicalJson } from '../../../../../src/canonical-serialization.ts';
import { isMissing } from '../../../../../src/fs-presence.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../../../contract/observation.ts';
import {
  collectDeploymentDatabaseDebt,
  releaseDeploymentDatabase,
} from '../../../deployment/database.ts';
import { expirePreviewReservations } from '../../../deployment/preview-reservation-expiry.ts';
import { readDeploymentReservations } from '../../../deployment/reservation-registry.ts';
import {
  type DeploymentRetirementDriver,
  retireDeployment,
} from '../../../deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../../../deployment/retirement-driver.ts';
import { releaseIssuedDeploymentRoot } from '../../../deployment/roots.ts';
import {
  readHostAppsCatalog,
  unregisterHostAppsDeployment,
} from '../../../host-apps/catalog.ts';
import { operatorLine } from '../../command-output.ts';
import type { ReleaseOptions } from '../../options-schema.ts';

/**
 * The owner the preview expiry never had.
 *
 * A time to live was declared, a sweep that honours it was written, and nothing
 * on any path ever called it — so the expiry was a statement about a library,
 * and previews kept their ports, their roots and their databases for as long as
 * the node lived. Cleanup is where it belongs: it is the stage that already
 * exists to give back what a release no longer needs, it runs on every deploy,
 * and it holds the one thing the sweep cannot invent — this project's way of
 * dropping a database it was given.
 *
 * Giving back the records was half of it. An expired preview kept answering on
 * its route and kept its process and port, while the registry said the port was
 * free: the next run was handed a port a dead preview still listened on. So this
 * project's expired previews are retired the way an operator retires a
 * deployment — route, then processes, then units, then the reservation and the
 * catalog row, each step durable and named where it stops — and only a completed
 * retirement goes on to give back the root and the database. A retirement that
 * stopped keeps everything after its step until a later cleanup resumes it.
 *
 * Debts of other projects are counted and never touched: this release holds one
 * project's capability, and using it on another project's database or process
 * would be a worse failure than the leak it is trying to collect. For the same reason the
 * port and root of another project's preview that the catalog still names are not taken
 * back on a lapsed lease: its process may be serving, and only its owner stops it.
 */
export async function sweepExpiredDeployments(
  options: ReleaseOptions,
  seams: {
    /** Who removes the route and stops the processes; the node's own driver by default. */
    retirementDriver?: DeploymentRetirementDriver;
    now?: () => Date;
  } = {},
): Promise<void> {
  const stateRoot = options.nodeStateRoot;
  if (!stateRoot) return;
  /*
   * A project that names no deployment has no identity to collect debts under,
   * and sweeping other projects' previews on its behalf would be this stage
   * acting for a deployment nobody declared.
   */
  const identity = resolveReleaseObservationIdentity(options.project);
  if (!identity) return;
  const projectId = identity.projectId;
  const drop = options.project.database?.ephemeral?.release;
  const clock = seams.now ? { now: seams.now } : {};
  const holding: ReleaseObservationIdentity[] = [];
  /*
   * The release being finished is never its own expired preview: whatever its reservation says,
   * it has just been deployed, and retiring it here would undo the release that runs this cleanup.
   */
  const own = canonicalJson(identity);
  const expired = (await expiredPreviewsOf(stateRoot, projectId, seams.now)).filter(
    (preview) => canonicalJson(preview) !== own,
  );
  holding.push(identity);
  if (expired.length > 0) {
    const driver =
      seams.retirementDriver ?? (await nodeRetirementDriver(options, stateRoot));
    for (const preview of expired) {
      const name = `${preview.deploymentId}/${preview.environment}`;
      const retired = await retireDeployment({
        stateRoot,
        identity: preview,
        reason: 'preview time to live expired',
        driver,
        ...clock,
      });
      if (retired.stoppedAt !== null) {
        holding.push(preview);
        operatorLine(
          `! expired preview not retired: ${name} stopped at ${retired.stoppedAt}: ${retired.detail ?? 'no detail'}; its root and database stay until a later cleanup completes it`,
        );
        continue;
      }
      await releaseIssuedDeploymentRoot({ stateRoot, identity: preview, ...clock });
      await releaseDeploymentDatabase({
        stateRoot,
        identity: preview,
        ...(drop ? { release: drop } : {}),
        ...clock,
      });
      operatorLine(
        `✓ expired preview retired: ${name} (${retired.completed.join(' → ')})`,
      );
    }
  }
  /*
   * What the catalog names is what may still be serving. A reservation of another project under
   * one of those names is left to that project's own cleanup; one the catalog does not name is
   * the record of a run that died before it registered, and nothing outlives it.
   */
  const registered = (
    await readHostAppsCatalog(path.join(stateRoot, 'catalog.json'))
  ).deployments.map((deployment) => deployment.identity);
  const expiry = await expirePreviewReservations({
    stateRoot,
    projectId,
    registered,
    holding,
    ...(drop ? { releaseDatabase: { projectId, release: drop } } : {}),
    ...clock,
  });
  const debt = await collectDeploymentDatabaseDebt({
    stateRoot,
    projectId,
    ...(drop ? { release: drop } : {}),
  });
  if (expiry.reclaimed.length > 0) {
    const orphaned = expiry.reclaimed.filter(
      (entry) => entry.identity.projectId !== projectId,
    ).length;
    operatorLine(
      `✓ expired preview reservations reclaimed: ${expiry.reclaimed.length - orphaned} of this project${orphaned > 0 ? `, ${orphaned} of other projects that never registered` : ''}`,
    );
  }
  if (debt.collected.length > 0) {
    operatorLine(`✓ deployment databases collected: ${debt.collected.length}`);
  }
  for (const owed of debt.owed) {
    operatorLine(
      `! deployment database owed: ${owed.identity.deploymentId}/${owed.identity.environment} (${owed.reason}): ${owed.detail}`,
    );
  }
}

/** This project's previews whose reservations expired, once each. */
async function expiredPreviewsOf(
  stateRoot: string,
  projectId: string,
  now: (() => Date) | undefined,
): Promise<ReleaseObservationIdentity[]> {
  const at = (now ?? (() => new Date()))().getTime();
  const registry = await readDeploymentReservations(stateRoot);
  return [
    ...new Map(
      registry.reservations
        .filter(
          (entry) =>
            entry.identity.projectId === projectId &&
            entry.expiresAt !== null &&
            new Date(entry.expiresAt).getTime() <= at,
        )
        .map((entry) => [canonicalJson(entry.identity), entry.identity]),
    ).values(),
  ];
}

/**
 * The node's own retirement driver, from the same profile activation installed
 * routes through. No profile is a node that owns no part of the nginx tree and
 * supervises nothing through a catalog adapter, so there is no route to remove
 * and no adapter to stop with: every step answers from the catalog, and a
 * catalog row with targets on such a node is refused by name rather than
 * reported stopped.
 */
async function nodeRetirementDriver(
  options: ReleaseOptions,
  stateRoot: string,
): Promise<DeploymentRetirementDriver> {
  const catalogFile = path.join(stateRoot, 'catalog.json');
  try {
    return await createInstalledDeploymentRetirementDriver({
      ...(options.nodeProfileFile ? { profileFile: options.nodeProfileFile } : {}),
      stateRoot,
      catalogFile,
    });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const row = async (identity: ReleaseObservationIdentity) =>
    (await readHostAppsCatalog(catalogFile)).deployments.find(
      (entry) => canonicalJson(entry.identity) === canonicalJson(identity),
    );
  const refuseSupervised = async (identity: ReleaseObservationIdentity) => {
    const deployment = await row(identity);
    if (
      deployment &&
      (deployment.targets.some((target) => target.kind !== 'static') ||
        deployment.ownedSystemdTargets.length > 0)
    )
      throw new Error(
        `deployment-retire-profile-missing: the catalog names targets of ${identity.deploymentId}/${identity.environment} and this node has no profile naming the adapter that supervises them`,
      );
  };
  return {
    async removeRoute() {},
    stopProcesses: refuseSupervised,
    removeUnits: refuseSupervised,
    async unregister(identity, captureUnregistered) {
      await refuseSupervised(identity);
      const outcome = await unregisterHostAppsDeployment({ catalogFile, identity });
      if (!outcome.removed) return;
      captureUnregistered?.({
        releaseSha: outcome.removedReleaseSha,
        runtimeRoot: outcome.removedRuntimeRoot,
      });
    },
  };
}

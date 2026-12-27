import { lstat } from 'node:fs/promises';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import { identityKey } from '../node/observation/release-identity.ts';
import { readState } from '../node/observation/release-state.ts';
import { readNodeRouteRegistry } from '../node/route/registry.ts';
import { readDeploymentReservations } from './reservation-registry.ts';
import { readDeploymentRetirement } from './retirement.ts';

/** What `deployment-retire` would do to one deployment on this node, read without writing. */
export interface DeploymentRetirementPreview {
  identity: ReleaseObservationIdentity;
  /** The catalog row the `catalog` step removes; null when the catalog no longer holds one. */
  catalog: { runtimeRoot: string; units: string[] } | null;
  /** The runtime root on disk: `present`, `absent`, or `unreadable` with its reason. */
  runtimeRoot: { path: string | null; state: 'present' | 'absent' | 'unreadable' };
  /** Route ids the `route` step forgets. */
  routes: string[];
  /** Ports the `reservation` step releases into quarantine. */
  reservedPorts: number[];
  /** Whether the node still follows the deployment's release journal; retirement stops it. */
  observationFollowed: boolean;
  /** The receipt already on disk: none, an unfinished one the call resumes, or a tombstone. */
  receipt: 'none' | 'incomplete' | 'completed';
}

async function rootState(
  root: string | null,
): Promise<DeploymentRetirementPreview['runtimeRoot']['state']> {
  if (root === null) return 'absent';
  try {
    await lstat(root);
    return 'present';
  } catch (error) {
    if (isMissing(error)) return 'absent';
    // tolerates: a root the caller cannot stat; the preview names it unreadable instead of absent.
    return 'unreadable';
  }
}

/**
 * The preview of a retirement: every fact each step of `deployment-retire` acts on, read from the
 * same registries the steps write, so the operator sees what the command removes before it does.
 */
export async function previewDeploymentRetirement(input: {
  stateRoot: string;
  catalogFile: string;
  observationStateRoot: string;
  identity: ReleaseObservationIdentity;
}): Promise<DeploymentRetirementPreview> {
  const key = identityKey(input.identity);
  const same = (identity: ReleaseObservationIdentity) => identityKey(identity) === key;
  const [catalog, routes, reservations, observation, receipt] = await Promise.all([
    readHostAppsCatalog(input.catalogFile),
    readNodeRouteRegistry(input.stateRoot),
    readDeploymentReservations(input.stateRoot),
    readState(input.observationStateRoot),
    readDeploymentRetirement(input.stateRoot, input.identity),
  ]);
  const entry = catalog.deployments.find((deployment) => same(deployment.identity));
  const checkpoint = observation.state.checkpoints[key];
  const root = entry?.runtimeRoot ?? checkpoint?.runtimeRoot ?? null;
  return {
    identity: input.identity,
    catalog: entry
      ? {
          runtimeRoot: entry.runtimeRoot,
          units: entry.ownedSystemdTargets.map((target) => target.unit).sort(),
        }
      : null,
    runtimeRoot: { path: root, state: await rootState(root) },
    routes: routes.routes
      .filter((route) => same(route.identity))
      .map((route) => route.routeId)
      .sort(),
    reservedPorts: reservations.reservations
      .filter(
        (reservation) =>
          canonicalJson(reservation.identity) === canonicalJson(input.identity),
      )
      .map((reservation) => reservation.port)
      .sort((a, b) => a - b),
    observationFollowed:
      checkpoint !== undefined && (checkpoint.active || checkpoint.accepted),
    receipt:
      receipt === null
        ? 'none'
        : receipt.completedAt === null
          ? 'incomplete'
          : 'completed',
  };
}

/** The preview in the words an operator reads before running the command for real. */
export function describeDeploymentRetirementPreview(
  preview: DeploymentRetirementPreview,
): string {
  const { projectId, deploymentId, environment } = preview.identity;
  const list = (values: readonly (string | number)[]) =>
    values.length === 0 ? 'none' : values.join(', ');
  return [
    `deployment-retire --dry-run ${projectId}/${deploymentId}/${environment}: nothing was changed`,
    `  catalog      ${preview.catalog ? `registered at ${preview.catalog.runtimeRoot}; units it stops and removes: ${list(preview.catalog.units)}` : 'not registered; no process or unit to stop'}`,
    `  runtime root ${preview.runtimeRoot.path ?? 'unknown'} is ${preview.runtimeRoot.state}; data stays unless --remove-data yes`,
    `  routes       ${list(preview.routes)}`,
    `  ports        ${list(preview.reservedPorts)}`,
    `  journal      ${preview.observationFollowed ? 'followed; retirement stops following it and resolves its refusals' : 'not followed'}`,
    `  receipt      ${preview.receipt === 'incomplete' ? 'an unfinished retirement; the call resumes it' : preview.receipt === 'completed' ? 'a completed retirement; the call walks every step again' : 'none yet'}`,
  ].join('\n');
}

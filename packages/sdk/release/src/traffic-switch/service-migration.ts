import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import { standbyReservationOf } from '../deployment/standby-reservation.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import type { HostAppsCatalog } from '../host-apps/contract.ts';
import { type TrafficSwitchClient, TrafficSwitchRefusal } from './client.ts';
import type { TrafficSwitchServiceOwner, TrafficSwitchStatus } from './contract.ts';
import {
  formatSwitchOwner,
  legacyUnscopedSwitchServiceName,
  sameSwitchOwner,
  switchOwnerOf,
  switchServiceName,
} from './service-name.ts';

type SwitchHeldService = TrafficSwitchStatus['services'][number];

/** Minimal route and ownership facts needed to verify or migrate one switch service. */
export interface SwitchServiceOwnershipSpec {
  readonly name: string;
  readonly legacyName?: string;
  readonly owner?: TrafficSwitchServiceOwner;
  readonly host: string;
  readonly canonicalPort: number;
  readonly standbyPort?: number;
  readonly hosts?: readonly string[];
  readonly pathPrefix?: string;
  readonly healthPath?: string;
}

export interface LegacySwitchMigrationRecord {
  readonly from: string;
  readonly to: string;
  readonly target: string;
  readonly owner: TrafficSwitchServiceOwner | null;
}

export interface SiblingSwitchServiceSnapshot {
  readonly name: string;
  readonly target: string;
  readonly hosts: readonly string[];
  readonly pathPrefix: string;
  readonly owner: TrafficSwitchServiceOwner | null;
}

function normalizeHosts(hosts: readonly string[] | undefined): string[] {
  return [
    ...new Set((hosts ?? []).map((host) => host.trim().toLowerCase()).filter(Boolean)),
  ].sort();
}

function normalizePrefix(prefix: string | undefined): string {
  const trimmed = (prefix ?? '/').trim();
  if (trimmed === '' || trimmed === '/') return '/';
  const withoutTrailing = trimmed.replace(/\/+$/u, '');
  return withoutTrailing === '' ? '/' : withoutTrailing;
}

function hostsDisjoint(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return false;
  return !left.some((host) => right.includes(host));
}

/** Whether two routes match the same host/prefix pair under `devkit-switch` conflict rules. */
export function switchRoutesOverlap(
  leftHosts: readonly string[],
  leftPrefix: string,
  rightHosts: readonly string[],
  rightPrefix: string,
): boolean {
  if (normalizePrefix(leftPrefix) !== normalizePrefix(rightPrefix)) return false;
  const a = normalizeHosts(leftHosts);
  const b = normalizeHosts(rightHosts);
  if (a.length === 0 || b.length === 0) return a.length === 0 && b.length === 0;
  return a.some((host) => b.includes(host));
}

function allowedTargetsOf(spec: SwitchServiceOwnershipSpec): Set<string> {
  const targets = new Set<string>([`${spec.host}:${spec.canonicalPort}`]);
  if (spec.standbyPort !== undefined) targets.add(`${spec.host}:${spec.standbyPort}`);
  return targets;
}

/**
 * Whether an existing legacy-named switch entry is unambiguously owned by `spec`:
 * its target is one of `spec`'s own ports, its path prefix matches, its hosts do not contradict
 * `spec`'s hosts, and any recorded owner matches `spec.owner`.
 */
function isOwnedLegacySwitchService(
  existing: SwitchHeldService,
  spec: SwitchServiceOwnershipSpec,
): boolean {
  if (existing.owner !== undefined && spec.owner !== undefined) {
    if (!sameSwitchOwner(existing.owner, spec.owner)) return false;
  }
  if (!allowedTargetsOf(spec).has(existing.target.address)) return false;
  if (normalizePrefix(existing.pathPrefix) !== normalizePrefix(spec.pathPrefix))
    return false;
  return !hostsDisjoint(normalizeHosts(existing.hosts), normalizeHosts(spec.hosts));
}

function catalogOwnerOfTarget(
  catalog: HostAppsCatalog | null | undefined,
  targetAddress: string,
): TrafficSwitchServiceOwner | null {
  if (!catalog) return null;
  for (const deployment of catalog.deployments) {
    for (const route of deployment.routes) {
      if (route.upstream === undefined) continue;
      const host = URL.parse(route.upstream)?.host;
      if (host === targetAddress) return switchOwnerOf(deployment.identity);
    }
  }
  return null;
}

/**
 * Refuse before any `deploy` or `pause` if registering `spec` would overwrite a service owned by
 * another project or claim a `(host, pathPrefix)` held by another service (excluding an owned
 * legacy entry that is eligible for atomic migration).
 */
export function assertNoSwitchServiceCollision(input: {
  readonly status: TrafficSwitchStatus;
  readonly service: SwitchServiceOwnershipSpec;
  readonly catalog?: HostAppsCatalog | null;
  readonly allowMigratableLegacy?: boolean;
}): void {
  const { status, service, catalog } = input;
  const desiredHosts = normalizeHosts(service.hosts);
  const desiredPrefix = normalizePrefix(service.pathPrefix);
  const canonicalTarget = `${service.host}:${service.canonicalPort}`;
  const allowedTargets = allowedTargetsOf(service);
  const actorLabel = service.owner ? formatSwitchOwner(service.owner) : service.name;

  const existing = status.services.find((one) => one.name === service.name);
  if (existing !== undefined) {
    if (
      existing.owner !== undefined &&
      service.owner !== undefined &&
      !sameSwitchOwner(existing.owner, service.owner)
    ) {
      throw new Error(
        `traffic-switch-service-collision: switch service "${service.name}" is owned by ${formatSwitchOwner(existing.owner)} (target ${existing.target.address}); refusing to overwrite it for ${actorLabel}`,
      );
    }
    const catalogOwner = catalogOwnerOfTarget(catalog, existing.target.address);
    if (
      catalogOwner !== null &&
      service.owner !== undefined &&
      !sameSwitchOwner(catalogOwner, service.owner)
    ) {
      throw new Error(
        `traffic-switch-service-collision: switch service "${service.name}" routes to ${existing.target.address}, which belongs to ${formatSwitchOwner(catalogOwner)} in the node catalog; refusing to overwrite it for ${actorLabel}`,
      );
    }
    const existingHosts = normalizeHosts(existing.hosts);
    if (
      !allowedTargets.has(existing.target.address) &&
      (hostsDisjoint(existingHosts, desiredHosts) ||
        normalizePrefix(existing.pathPrefix) !== desiredPrefix)
    ) {
      throw new Error(
        `traffic-switch-service-collision: switch service "${service.name}" currently routes ${existingHosts.join(', ') || '*'} (${existing.pathPrefix}) to ${existing.target.address}, which conflicts with ${actorLabel} (${desiredHosts.join(', ') || '*'} on ${canonicalTarget}); refusing to overwrite another project's route`,
      );
    }
  }

  for (const other of status.services) {
    if (other.name === service.name) continue;
    if (
      !switchRoutesOverlap(other.hosts, other.pathPrefix, desiredHosts, desiredPrefix)
    ) {
      continue;
    }
    if (
      input.allowMigratableLegacy === true &&
      service.legacyName !== undefined &&
      other.name === service.legacyName &&
      isOwnedLegacySwitchService(other, service)
    ) {
      continue;
    }
    const ownerNote = other.owner ? ` (owned by ${formatSwitchOwner(other.owner)})` : '';
    throw new Error(
      `traffic-switch-service-collision: route ${desiredHosts.join(', ') || '*'} (${desiredPrefix}) for ${actorLabel} collides with existing switch service "${other.name}"${ownerNote} routing to ${other.target.address}`,
    );
  }
}

/**
 * Rename one service atomically through `POST /v1/services/{name}/rename`, falling back to
 * `PUT /v1/state` only when talking to an older switch binary without `rename` and when no
 * service on the node is currently paused.
 */
async function renameSwitchServiceSafely(input: {
  readonly client: TrafficSwitchClient;
  readonly status: TrafficSwitchStatus;
  readonly from: string;
  readonly to: string;
  readonly expectedOwner?: TrafficSwitchServiceOwner;
  readonly healthPath?: string;
}): Promise<void> {
  const { client, from, to, expectedOwner } = input;
  if (from === to) return;
  if (client.rename !== undefined) {
    try {
      await client.rename(from, {
        to,
        ...(expectedOwner ? { expectedOwner } : {}),
      });
      return;
    } catch (error) {
      if (
        !(error instanceof TrafficSwitchRefusal) ||
        error.code !== 'unknown-operation'
      ) {
        throw error;
      }
    }
  }
  const paused = input.status.services.find((one) => one.state === 'paused');
  if (paused !== undefined) {
    throw new Error(
      `traffic-switch-migration-busy: cannot migrate legacy service "${from}" to "${to}" via replaceState while "${paused.name}" is paused; upgrade devkit-switch or wait for pause to resume`,
    );
  }
  const services = input.status.services.map((one) => {
    const isTarget = one.name === from;
    return {
      name: isTarget ? to : one.name,
      target: one.target.address,
      ...(one.hosts.length > 0 ? { hosts: [...one.hosts] } : {}),
      pathPrefix: one.pathPrefix,
      ...(isTarget && input.healthPath ? { health: { path: input.healthPath } } : {}),
      ...(one.maxConnections > 0 ? { maxConnections: one.maxConnections } : {}),
      ...(isTarget && expectedOwner
        ? { owner: expectedOwner }
        : one.owner
          ? { owner: one.owner }
          : {}),
    };
  });
  await client.replaceState({ services });
}

/**
 * Atomically migrate any legacy unscoped switch entries (`<deploymentId>-<environment>-<routeId>`)
 * that are unambiguously owned by `services` to their canonical project-scoped names.
 * Leaves other projects' legacy entries untouched and refuses host/target collisions.
 */
export async function migrateOwnedLegacySwitchServices(input: {
  readonly client: TrafficSwitchClient;
  readonly services: readonly SwitchServiceOwnershipSpec[];
}): Promise<LegacySwitchMigrationRecord[]> {
  const candidates = input.services.filter(
    (service) => service.legacyName !== undefined && service.legacyName !== service.name,
  );
  if (candidates.length === 0) return [];
  const migrated: LegacySwitchMigrationRecord[] = [];
  for (const service of candidates) {
    const status = await input.client.status();
    if (status.stateUnreadable) {
      throw new Error(
        `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
      );
    }
    if (status.services.some((one) => one.name === service.name)) continue;
    const legacy = status.services.find((one) => one.name === service.legacyName);
    if (legacy === undefined) continue;
    if (!isOwnedLegacySwitchService(legacy, service)) continue;
    await renameSwitchServiceSafely({
      client: input.client,
      status,
      from: legacy.name,
      to: service.name,
      ...(service.owner ? { expectedOwner: service.owner } : {}),
      ...(service.healthPath ? { healthPath: service.healthPath } : {}),
    });
    migrated.push({
      from: legacy.name,
      to: service.name,
      target: legacy.target.address,
      owner: service.owner ?? null,
    });
  }
  return migrated;
}

/**
 * Backfill missing `owner` metadata (`owner: null`) on already-registered canonical switch
 * services without detaching active targets or dropping traffic. Refuses cross-project collisions
 * before mutating anything and surfaces any `409 owner-conflict` from `devkit-switch`.
 */
export async function backfillOwnedSwitchServiceOwners(input: {
  readonly client: TrafficSwitchClient;
  readonly services: readonly SwitchServiceOwnershipSpec[];
  readonly status?: TrafficSwitchStatus;
}): Promise<readonly string[]> {
  const candidates = input.services.filter((service) => service.owner !== undefined);
  if (candidates.length === 0 || input.client.rename === undefined) return [];
  const status = input.status ?? (await input.client.status());
  if (status.stateUnreadable) {
    throw new Error(
      `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
    );
  }
  const backfilled: string[] = [];
  for (const service of candidates) {
    const existing = status.services.find((one) => one.name === service.name);
    if (existing === undefined) continue;
    assertNoSwitchServiceCollision({ status, service });
    if (existing.owner !== undefined || service.owner === undefined) continue;
    if (!isOwnedLegacySwitchService(existing, service)) continue;
    try {
      await input.client.rename(service.name, {
        to: service.name,
        expectedOwner: service.owner,
      });
      backfilled.push(service.name);
    } catch (error) {
      if (error instanceof TrafficSwitchRefusal && error.code === 'unknown-operation') {
        return backfilled;
      }
      throw error;
    }
  }
  return backfilled;
}

/**
 * Node-level atomic migration of legacy unscoped switch service names using `catalog.json` and
 * `deployment-reservations.json`. A legacy entry is renamed only when exactly one catalog route
 * unambiguously owns its live target, pathPrefix, and hosts.
 */
export async function migrateNodeLegacySwitchServices(input: {
  readonly client: TrafficSwitchClient;
  readonly stateRoot: string;
}): Promise<{
  readonly migrated: readonly LegacySwitchMigrationRecord[];
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}> {
  const status = await input.client.status();
  if (status.stateUnreadable !== null || status.services.length === 0) {
    return { migrated: [], skipped: [] };
  }
  const catalog = await readHostAppsCatalog(path.join(input.stateRoot, 'catalog.json'));
  const reservations = (await readDeploymentReservations(input.stateRoot)).reservations;

  const standbyOf = (
    identity: HostAppsCatalog['deployments'][number]['identity'],
    port: number,
  ): number | undefined => {
    const role = reservations.find(
      (entry) =>
        canonicalJson(entry.identity) === canonicalJson(identity) && entry.port === port,
    );
    return role === undefined
      ? undefined
      : standbyReservationOf(reservations, role.identity, role.variable)?.port;
  };

  const byLegacyName = new Map<string, SwitchServiceOwnershipSpec[]>();
  const allCanonicalNames = new Set<string>();
  for (const deployment of catalog.deployments) {
    for (const route of deployment.routes) {
      if (route.upstream === undefined) continue;
      const parsed = URL.parse(route.upstream);
      if (parsed === null || parsed.port === '') continue;
      const canonicalName = switchServiceName(deployment.identity, route.id);
      const legacyName = legacyUnscopedSwitchServiceName(deployment.identity, route.id);
      allCanonicalNames.add(canonicalName);
      if (legacyName === canonicalName) continue;
      const canonicalPort = Number(parsed.port);
      const standbyPort = standbyOf(deployment.identity, canonicalPort);
      const spec: SwitchServiceOwnershipSpec = {
        name: canonicalName,
        legacyName,
        owner: switchOwnerOf(deployment.identity),
        host: parsed.hostname,
        canonicalPort,
        ...(standbyPort !== undefined ? { standbyPort } : {}),
        hosts: route.domains,
        pathPrefix: route.pathPrefix,
      };
      const list = byLegacyName.get(legacyName) ?? [];
      list.push(spec);
      byLegacyName.set(legacyName, list);
    }
  }

  const migrated: LegacySwitchMigrationRecord[] = [];
  const skipped: Array<{ readonly name: string; readonly reason: string }> = [];
  for (const held of status.services) {
    if (allCanonicalNames.has(held.name)) continue;
    const candidates = byLegacyName.get(held.name);
    if (!candidates || candidates.length === 0) continue;
    const owners = candidates.filter((spec) => isOwnedLegacySwitchService(held, spec));
    if (owners.length === 0) {
      skipped.push({
        name: held.name,
        reason: `no catalog route matches target ${held.target.address} and hosts ${held.hosts.join(', ') || '*'}`,
      });
      continue;
    }
    if (owners.length > 1) {
      skipped.push({
        name: held.name,
        reason: `ambiguous catalog ownership across ${owners.map((one) => one.name).join(', ')}`,
      });
      continue;
    }
    const matched = owners[0];
    if (matched === undefined) continue;
    const freshStatus = await input.client.status();
    if (freshStatus.services.some((one) => one.name === matched.name)) {
      skipped.push({
        name: held.name,
        reason: `target canonical service "${matched.name}" already exists`,
      });
      continue;
    }
    await renameSwitchServiceSafely({
      client: input.client,
      status: freshStatus,
      from: held.name,
      to: matched.name,
      ...(matched.owner ? { expectedOwner: matched.owner } : {}),
    });
    migrated.push({
      from: held.name,
      to: matched.name,
      target: held.target.address,
      owner: matched.owner ?? null,
    });
  }
  return { migrated, skipped };
}

/**
 * Snapshot all switch services belonging to sibling deployments before a release mutates the
 * switch, so post-switch verification proves no other project's routes were lost or altered.
 */
export function captureSiblingSwitchSnapshot(input: {
  readonly status: TrafficSwitchStatus;
  readonly ownServiceNames: ReadonlySet<string>;
  readonly ownOwner?: TrafficSwitchServiceOwner;
}): readonly SiblingSwitchServiceSnapshot[] {
  return input.status.services
    .filter((one) => {
      if (input.ownServiceNames.has(one.name)) return false;
      if (
        input.ownOwner !== undefined &&
        one.owner !== undefined &&
        sameSwitchOwner(one.owner, input.ownOwner)
      ) {
        return false;
      }
      return true;
    })
    .map((one) => ({
      name: one.name,
      target: one.target.address,
      hosts: normalizeHosts(one.hosts),
      pathPrefix: normalizePrefix(one.pathPrefix),
      owner: one.owner ?? null,
    }));
}

/**
 * Verify that every sibling service observed in `devkit-switch` before a deploy remains present
 * afterwards with its exact target, hosts, pathPrefix, and owner.
 */
export function assertSiblingSwitchRoutesPreserved(input: {
  readonly before: readonly SiblingSwitchServiceSnapshot[];
  readonly after: TrafficSwitchStatus;
}): void {
  if (input.before.length === 0) return;
  const byName = new Map(input.after.services.map((one) => [one.name, one]));
  for (const prior of input.before) {
    const current = byName.get(prior.name);
    if (current === undefined) {
      throw new Error(
        `traffic-switch-sibling-route-lost: sibling service "${prior.name}" (${formatSwitchOwner(prior.owner)}, hosts: ${prior.hosts.join(', ') || '*'}, target: ${prior.target}) disappeared from devkit-switch during this release`,
      );
    }
    const currentHosts = normalizeHosts(current.hosts);
    const currentPrefix = normalizePrefix(current.pathPrefix);
    if (
      current.target.address !== prior.target ||
      currentPrefix !== prior.pathPrefix ||
      JSON.stringify(currentHosts) !== JSON.stringify(prior.hosts) ||
      (prior.owner !== null &&
        current.owner !== undefined &&
        !sameSwitchOwner(prior.owner, current.owner))
    ) {
      throw new Error(
        `traffic-switch-sibling-route-lost: sibling service "${prior.name}" (${formatSwitchOwner(prior.owner)}) changed during this release (was ${prior.target} [${prior.hosts.join(', ') || '*'} ${prior.pathPrefix}], now ${current.target.address} [${currentHosts.join(', ') || '*'} ${currentPrefix}])`,
      );
    }
  }
}

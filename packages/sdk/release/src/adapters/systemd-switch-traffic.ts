import type { TrafficSwitchClient } from '../traffic-switch/client.ts';
import type {
  TrafficSwitchDeployRequest,
  TrafficSwitchServiceOwner,
  TrafficSwitchStatus,
} from '../traffic-switch/contract.ts';
import {
  assertNoSwitchServiceCollision,
  assertSiblingSwitchRoutesPreserved,
  backfillOwnedSwitchServiceOwners,
  captureSiblingSwitchSnapshot,
  migrateOwnedLegacySwitchServices,
  type SiblingSwitchServiceSnapshot,
} from '../traffic-switch/service-migration.ts';
import { sameSwitchOwner } from '../traffic-switch/service-name.ts';
import type { OnCandidateUnhealthy } from './systemd-switch-diagnostics.ts';

/** Which release a handoff finds behind the switch. */
type SwitchTrafficGeneration = 'previous' | 'candidate' | 'final' | 'unknown';

/** One role the node's traffic switch serves on its canonical port. */
export interface SwitchCanonicalService {
  /** The switch's name of the role: `<project-id>-<deployment-id>-<environment>-<route-id>`, unique on the node. */
  name: string;
  /** Legacy unscoped service name (`<deployment-id>-<environment>-<route-id>`) for atomic one-time migration. */
  legacyName?: string;
  /** Owning deployment triplet persisted and enforced by `devkit-switch`. */
  owner?: TrafficSwitchServiceOwner;
  /** The release process that listens behind it. */
  process: string;
  /** The loopback address the process listens on. */
  host: string;
  /** The deployment's port: the previous release before the handoff, the final one after it. */
  canonicalPort: number;
  hosts?: readonly string[];
  pathPrefix?: string;
  /** The readiness path the switch checks a target with before it moves or resumes traffic. */
  healthPath?: string;
  /** Readiness timeout budget in milliseconds. */
  healthTimeoutMs?: number;
  /** How long a target that loses the traffic keeps the requests it already took. */
  drainTimeoutMs?: number;
}

/** One role the node's traffic switch overlaps through a standby port during a release. */
export interface SwitchTrafficService extends SwitchCanonicalService {
  /** The reservation's standby port, where the candidate listens while the previous one serves. */
  standbyPort: number;
}

/** The facts of the release a handoff is moving: what it installs and what served before it. */
export interface SwitchTrafficContext {
  targetSha: string;
  /** Canonically sorted distinct SHAs of the process set that served before. */
  previousShas: readonly string[];
}

/** One move of a service's traffic, as the switch answered it. */
export interface SwitchTrafficMove {
  service: string;
  generation: 'candidate' | 'final' | 'restored';
  target: string;
  previous: string | null;
  drain: { completed: number; forced: number } | null;
}

interface SwitchTrafficCapabilities<Context extends SwitchTrafficContext> {
  /** Migrate owned legacy service keys, verify zero collisions, and record sibling switch state. */
  prepare(): Promise<void>;
  switchTrafficToCandidate(context: Context): Promise<void>;
  switchTrafficToFinal(context: Context): Promise<void>;
  observeTraffic(context: Context): Promise<SwitchTrafficGeneration>;
  assertServing(
    context: Context,
    generation: 'previous' | 'candidate' | 'final',
  ): Promise<void>;
  restoreTraffic(context: Context): Promise<void>;
  /** Every move this handoff made, in order: the release's evidence of where traffic went. */
  readonly moves: readonly SwitchTrafficMove[];
}

const address = (service: SwitchCanonicalService, port: number) =>
  `${service.host}:${port}`;

function deployRequest(
  service: SwitchCanonicalService,
  target: string,
): TrafficSwitchDeployRequest {
  return {
    target,
    ...(service.hosts && service.hosts.length > 0 ? { hosts: [...service.hosts] } : {}),
    ...(service.pathPrefix ? { pathPrefix: service.pathPrefix } : {}),
    ...(service.healthPath ? { health: { path: service.healthPath } } : {}),
    ...(service.drainTimeoutMs !== undefined
      ? { drainTimeoutMs: service.drainTimeoutMs }
      : {}),
    ...(service.owner !== undefined ? { owner: service.owner } : {}),
  };
}

function serviceStatus(status: TrafficSwitchStatus, name: string) {
  return status.services.find((one) => one.name === name) ?? null;
}

/**
 * The traffic half of a systemd handoff, carried by the node's traffic switch.
 *
 * The candidate starts on the standby port, the switch moves each service there once the
 * candidate answers its health path, the previous release stops, the final release starts on the
 * canonical port and the switch moves the traffic back. A target that loses the traffic finishes
 * the requests it already took (`drainTimeoutMs`), so neither move drops one.
 *
 * Traffic is restored to what each service had before the first move: the target it pointed at,
 * or no service at all when the release was the first one through the switch.
 *
 * `previous` and `final` listen on the same canonical port and cannot be told apart by address;
 * the release the process behind that port reports (`canonicalReleaseSha`) tells them apart.
 */
export function switchTrafficCapabilities<Context extends SwitchTrafficContext>(input: {
  client: TrafficSwitchClient;
  services: readonly SwitchTrafficService[];
  /** Additional service names owned by this same deployment (e.g. co-deployed pause roles). */
  excludeSiblingNames?: ReadonlySet<string>;
  /** The release the process listening on the service's canonical port runs, or null when none does. */
  canonicalReleaseSha(
    context: Context,
    service: SwitchTrafficService,
  ): Promise<string | null>;
  /** One request through the switch to the service's health path; true when it answered 2xx. */
  answersThroughSwitch?(listen: string, service: SwitchTrafficService): Promise<boolean>;
  /** Enrich a `candidate-unhealthy` refusal before handoff cleanup mutates the unit. */
  onCandidateUnhealthy?: OnCandidateUnhealthy;
}): SwitchTrafficCapabilities<Context> {
  const moves: SwitchTrafficMove[] = [];
  /** What each service pointed at before the first move: `null` is a service that did not exist. */
  let before: Map<string, string | null> | null = null;
  let siblingSnapshot: readonly SiblingSwitchServiceSnapshot[] = [];
  const ownNames = new Set([
    ...input.services.map((service) => service.name),
    ...(input.excludeSiblingNames ?? []),
  ]);
  const ownOwner = input.services[0]?.owner;
  const remember = async () => {
    if (before) return;
    await migrateOwnedLegacySwitchServices({
      client: input.client,
      services: input.services,
    });
    const status = await input.client.status();
    if (status.stateUnreadable)
      throw new Error(
        `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
      );
    for (const service of input.services) {
      assertNoSwitchServiceCollision({ status, service });
    }
    siblingSnapshot = captureSiblingSwitchSnapshot({
      status,
      ownServiceNames: ownNames,
      ...(ownOwner ? { ownOwner } : {}),
    });
    before = new Map(
      input.services.map((service) => [
        service.name,
        serviceStatus(status, service.name)?.target.address ?? null,
      ]),
    );
  };
  const move = async (
    generation: SwitchTrafficMove['generation'],
    service: SwitchTrafficService,
    target: string,
  ) => {
    let result: Awaited<ReturnType<TrafficSwitchClient['deploy']>>;
    try {
      result = await input.client.deploy(service.name, deployRequest(service, target));
    } catch (error) {
      throw input.onCandidateUnhealthy
        ? await input.onCandidateUnhealthy(error, {
            service,
            slot: generation === 'candidate' ? 'standby' : 'canonical',
          })
        : error;
    }
    moves.push({
      service: service.name,
      generation,
      target: result.target,
      previous: result.previous,
      drain: result.drain
        ? { completed: result.drain.completed, forced: result.drain.forced }
        : null,
    });
  };
  const generationOf = async (
    context: Context,
    service: SwitchTrafficService,
    target: string,
  ): Promise<SwitchTrafficGeneration> => {
    if (target === address(service, service.standbyPort)) return 'candidate';
    if (target !== address(service, service.canonicalPort)) return 'unknown';
    const sha = await input.canonicalReleaseSha(context, service);
    if (sha === context.targetSha) return 'final';
    if (sha !== null && context.previousShas.includes(sha)) return 'previous';
    return 'unknown';
  };
  return {
    moves,
    async prepare() {
      await remember();
    },
    async switchTrafficToCandidate() {
      await remember();
      for (const service of input.services)
        await move('candidate', service, address(service, service.standbyPort));
      assertSiblingSwitchRoutesPreserved({
        before: siblingSnapshot,
        after: await input.client.status(),
      });
    },
    async switchTrafficToFinal() {
      for (const service of input.services)
        await move('final', service, address(service, service.canonicalPort));
      assertSiblingSwitchRoutesPreserved({
        before: siblingSnapshot,
        after: await input.client.status(),
      });
    },
    async observeTraffic(context) {
      const status = await input.client.status();
      if (status.stateUnreadable) return 'unknown';
      const seen = new Set<SwitchTrafficGeneration>();
      for (const service of input.services) {
        const target = serviceStatus(status, service.name)?.target.address;
        /* A role that was not behind the switch before this release is still served as it was. */
        const generation = target
          ? await generationOf(context, service, target)
          : before?.get(service.name) === null
            ? 'previous'
            : 'unknown';
        seen.add(generation);
      }
      const [only] = seen;
      return seen.size === 1 && only !== undefined ? only : 'unknown';
    },
    async assertServing(context, generation) {
      const status = await input.client.status();
      if (status.stateUnreadable)
        throw new Error(
          `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
        );
      for (const service of input.services) {
        const found = serviceStatus(status, service.name);
        if (!found) {
          /* Before the first move a role that was never behind the switch is served as it was. */
          if (generation === 'previous' && before?.get(service.name) === null) continue;
          throw new Error(
            `traffic-switch-service-missing: the switch holds no service ${service.name}`,
          );
        }
        if (found.state !== 'running')
          throw new Error(
            `traffic-switch-service-paused: ${service.name} is paused since ${found.pausedAt}`,
          );
        const actual = await generationOf(context, service, found.target.address);
        if (actual !== generation)
          throw new Error(
            `traffic-switch-serving-elsewhere: ${service.name} routes to ${found.target.address} (${actual}), not to the ${generation} release`,
          );
        if (
          input.answersThroughSwitch &&
          service.healthPath &&
          !(await input.answersThroughSwitch(status.listen, service))
        )
          throw new Error(
            `traffic-switch-not-answering: ${service.name} did not answer ${service.healthPath} through ${status.listen}`,
          );
      }
    },
    async restoreTraffic() {
      if (!before) return;
      const status = await input.client.status();
      for (const service of input.services) {
        const target = before.get(service.name) ?? null;
        if (target === null) {
          if (!serviceStatus(status, service.name)) continue;
          await input.client.remove(
            service.name,
            service.drainTimeoutMs !== undefined
              ? { drainTimeoutMs: service.drainTimeoutMs }
              : {},
          );
          continue;
        }
        await move('restored', service, target);
      }
    },
  };
}

/** Whether the switch already routes the service's names to its canonical port. */
function settledOnCanonical(
  found: ReturnType<typeof serviceStatus>,
  service: SwitchCanonicalService,
): boolean {
  if (found?.state !== 'running') return false;
  if (
    service.owner !== undefined &&
    (found.owner === undefined || !sameSwitchOwner(found.owner, service.owner))
  ) {
    return false;
  }
  const hosts = [...(service.hosts ?? [])].sort();
  return (
    found.target.address === address(service, service.canonicalPort) &&
    found.pathPrefix === (service.pathPrefix ?? '/') &&
    JSON.stringify([...found.hosts].sort()) === JSON.stringify(hosts)
  );
}

/**
 * Every service routed to the port its deployment owns, before the front proxy is pointed at the
 * switch: a service the switch does not hold yet is created there, one that routes elsewhere or
 * under other names is moved, each only to a target that answers its health path. Returns the
 * address the switch listens on, which is where the front proxy sends the routes.
 */
export async function settleSwitchServicesOnCanonical(input: {
  client: TrafficSwitchClient;
  services: readonly SwitchCanonicalService[];
  onCandidateUnhealthy?: OnCandidateUnhealthy;
}): Promise<{ listen: string; moves: SwitchTrafficMove[] }> {
  await migrateOwnedLegacySwitchServices({
    client: input.client,
    services: input.services,
  });
  let status = await input.client.status();
  if (status.stateUnreadable)
    throw new Error(
      `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
    );
  for (const service of input.services) {
    assertNoSwitchServiceCollision({ status, service });
  }
  const backfilled = await backfillOwnedSwitchServiceOwners({
    client: input.client,
    services: input.services,
    status,
  });
  if (backfilled.length > 0) status = await input.client.status();
  const ownNames = new Set(input.services.map((service) => service.name));
  const ownOwner = input.services[0]?.owner;
  const siblingSnapshot = captureSiblingSwitchSnapshot({
    status,
    ownServiceNames: ownNames,
    ...(ownOwner ? { ownOwner } : {}),
  });
  const moves: SwitchTrafficMove[] = [];
  for (const service of input.services) {
    if (settledOnCanonical(serviceStatus(status, service.name), service)) continue;
    let result: Awaited<ReturnType<TrafficSwitchClient['deploy']>>;
    try {
      result = await input.client.deploy(
        service.name,
        deployRequest(service, address(service, service.canonicalPort)),
      );
    } catch (error) {
      throw input.onCandidateUnhealthy
        ? await input.onCandidateUnhealthy(error, { service, slot: 'canonical' })
        : error;
    }
    moves.push({
      service: service.name,
      generation: 'final',
      target: result.target,
      previous: result.previous,
      drain: result.drain
        ? { completed: result.drain.completed, forced: result.drain.forced }
        : null,
    });
  }
  if (moves.length > 0) {
    assertSiblingSwitchRoutesPreserved({
      before: siblingSnapshot,
      after: await input.client.status(),
    });
  }
  return { listen: status.listen, moves };
}

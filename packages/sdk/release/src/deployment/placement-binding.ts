import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type {
  DeploymentProfile,
  ReleaseObservationIdentity,
} from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { adoptionRefusal, type DeploymentPortRequests } from './port-adoption.ts';
import type {
  DeploymentReservation,
  DeploymentReservationRegistry,
} from './reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';
import {
  decideAdoptedPort,
  decideDeploymentPort,
  decideStandbyPort,
} from './reservations.ts';
import {
  assignDeploymentRootUnderLock,
  describeDeploymentRootConflict,
} from './roots.ts';

/**
 * The variables in the order the node files them: ports already served first.
 *
 * A port the range issues must step around a port a role of this deployment adopts, and the range
 * only knows the ports already filed.
 */
function servedFirst(ports: DeploymentPortRequests): string[] {
  return Object.keys(ports).sort(
    (left, right) =>
      Number(ports[left] === null) - Number(ports[right] === null) ||
      left.localeCompare(right),
  );
}

function holds(
  registry: DeploymentReservationRegistry,
  identity: ReleaseObservationIdentity,
  variable: string,
): boolean {
  return registry.reservations.some(
    (entry) =>
      entry.variable === variable &&
      canonicalJson(entry.identity) === canonicalJson(identity),
  );
}

type Served = NonNullable<DeploymentPortRequests[string]>;

/** Adopt the port one variable is served on, or refuse by the holder's name. */
function adoptServedPort(input: {
  registry: DeploymentReservationRegistry;
  identity: ReleaseObservationIdentity;
  variable: string;
  served: Served;
  now?: (() => Date) | undefined;
}) {
  const { identity, variable, served } = input;
  const adopted = decideAdoptedPort(
    { identity, variable, port: served.port, ...(input.now ? { now: input.now } : {}) },
    input.registry,
  );
  if (adopted.outcome.status === 'refused')
    throw adoptionRefusal({ identity, variable, served, detail: adopted.outcome.detail });
  return { registry: adopted.registry, reservation: adopted.outcome.reservation };
}

/**
 * Judge, without writing, the ports a deployment install plan would adopt.
 *
 * A plan is confirmed by its digest, so a port its apply would refuse is refused while the plan is
 * read, by the same holder's name, rather than after the operator approved it.
 */
export async function assertServedPortsAdoptable(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  ports: DeploymentPortRequests;
  now?: (() => Date) | undefined;
}): Promise<void> {
  const { identity, ports } = input;
  let registry = await readDeploymentReservations(input.stateRoot);
  for (const variable of servedFirst(ports)) {
    const served = ports[variable] ?? null;
    if (served === null) return;
    if (holds(registry, identity, variable)) continue;
    registry = adoptServedPort({
      registry,
      identity,
      variable,
      served,
      now: input.now,
    }).registry;
  }
}

/**
 * Read, judge and bind the root and all requested ports before admitting the engine.
 *
 * A variable the registry already holds keeps its port. One it does not hold, of a deployment
 * served on a port today, adopts that port or is refused by its holder's name; only a variable
 * served nowhere is issued one from the range.
 */
export async function bindDeploymentPlacement(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  declaredRoot?: string | undefined;
  issuedBase?: string | undefined;
  ports: DeploymentPortRequests;
  /** The range the node issues from; absent means the registry's. */
  range?: { from: number; to: number } | undefined;
  approved?: { runtimeRoot: string; ports: DeploymentPortRequests } | undefined;
  profile?: DeploymentProfile | undefined;
  ttlMs?: number | undefined;
  /** Every port is given a standby port beside it: the deployment is released through the traffic switch. */
  standby?: boolean | undefined;
  now?: (() => Date) | undefined;
}) {
  const { stateRoot, ports, approved, identity } = input;
  const firstInstall = approved !== undefined;
  if (approved && canonicalJson(approved.ports) !== canonicalJson(ports))
    throw new Error('deployment-install-plan-changed: port declarations changed');
  const lock = { stateRoot, preserveExisting: firstInstall };
  return withNodeStateLock({ ...lock, name: 'deployment-roots' }, () =>
    withNodeStateLock({ ...lock, name: 'deployment-reservations' }, async () => {
      const before = await readDeploymentReservations(stateRoot);
      let registry = before;
      const reservations: DeploymentReservation[] = [];
      for (const variable of servedFirst(ports)) {
        const served = ports[variable] ?? null;
        if (served !== null && !holds(registry, identity, variable)) {
          const adopted = adoptServedPort({
            registry,
            identity,
            variable,
            served,
            now: input.now,
          });
          registry = adopted.registry;
          reservations.push(adopted.reservation);
          continue;
        }
        const decision = await decideDeploymentPort(
          {
            identity,
            variable,
            ...(input.now ? { now: input.now } : {}),
            ...(input.profile ? { profile: input.profile } : {}),
            ...(input.range ? { range: input.range } : {}),
            ...(input.ttlMs ? { ttlMs: input.ttlMs } : {}),
          },
          registry,
        );
        const { outcome } = decision;
        if (outcome.status !== 'reserved')
          throw new Error(
            `node-binding-port-unavailable: ${variable}: ${outcome.status}${outcome.status === 'range-exhausted' ? ` (${outcome.range.from}–${outcome.range.to})` : outcome.status === 'port-occupied' ? ` (${outcome.ports.join(', ')} answer as taken)` : ''}`,
          );
        registry = decision.registry;
        reservations.push(outcome.reservation);
      }
      /*
       * The standby reservation of each port, filed under the port's standby key once every role's
       * port is placed, so a standby port issued from the range never takes a port a later role is
       * served on and adopts.
       */
      const standby: DeploymentReservation[] = [];
      for (const reservation of input.standby ? reservations : []) {
        const beside = await decideStandbyPort(
          {
            identity,
            variable: reservation.variable,
            declared: Object.keys(ports),
            ...(input.now ? { now: input.now } : {}),
            ...(input.range ? { range: input.range } : {}),
          },
          registry,
        );
        if (beside.outcome.status !== 'reserved')
          throw new Error(
            `node-binding-standby-port-unavailable: ${reservation.variable} holds ${reservation.port} and this node has no standby port beside it to release through the traffic switch: ${beside.outcome.status === 'refused' ? beside.outcome.detail : beside.outcome.status}`,
          );
        registry = beside.registry;
        standby.push(beside.outcome.standby);
      }
      const assignment = await assignDeploymentRootUnderLock({
        stateRoot,
        identity,
        declaredRoot: input.declaredRoot,
        ...(input.issuedBase ? { issuedBase: input.issuedBase } : {}),
        ...(approved ? { expectedRuntimeRoot: approved.runtimeRoot } : {}),
        ...(input.now ? { now: input.now } : {}),
      });
      if (assignment.status !== 'assigned') {
        const detail = describeDeploymentRootConflict(assignment);
        throw new Error(
          firstInstall ? `deployment-install-plan-changed: ${detail}` : detail,
        );
      }
      if (registry !== before)
        await writeDeploymentReservationRegistryUnderLock(stateRoot, registry);
      const order = Object.keys(ports);
      reservations.sort(
        (left, right) => order.indexOf(left.variable) - order.indexOf(right.variable),
      );
      return { assignment, reservations, standby };
    }),
  );
}

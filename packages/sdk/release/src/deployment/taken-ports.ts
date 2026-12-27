import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  type ActivePortQuarantine,
  activePortQuarantines,
  type DeploymentReservation,
  type DeploymentReservationRegistry,
  type ExternalOccupant,
  type RuntimePortLease,
} from './reservation-contract.ts';
import { isStandbyReservation } from './standby-reservation.ts';

/** Who holds a port of the node, as the reservation registry records it. */
type NodePortHolder =
  | { kind: 'reservation'; reservation: DeploymentReservation }
  /** The standby port of a role behind the traffic switch: taken for every deployment, its own too. */
  | { kind: 'standby'; reservation: DeploymentReservation }
  | { kind: 'lease'; lease: RuntimePortLease }
  | { kind: 'occupant'; occupant: ExternalOccupant }
  | { kind: 'quarantine'; quarantine: ActivePortQuarantine };

/**
 * Every port of the node somebody holds, with who holds it: a deployment's reservation of a role's
 * port, the standby port beside it (a reservation of its own, held as `standby`), a runtime lease,
 * an external occupant, a quarantine that has not run out at `nowMs`.
 *
 * A standby port is its own kind because it is taken for its own deployment as well: the candidate
 * of the role listens there during every release through the switch, so a deployment that files a
 * port of its own there would have two processes on one port. A caller that lets a deployment's own
 * reservation under the same variable past (`deploymentPortInTheWay`) does not let another variable
 * or a standby port past with it.
 *
 * The one reader. The allocators of reservations and leases, the occupant declaration, the
 * reservation correction and the port map each kept a list of their own, and the standby port
 * reached some of them and not others: a lease could be given the port a role's candidate was about
 * to listen on. A caller decides which holders stand in its way; it does not decide what a holder
 * is.
 */
export function nodeTakenPorts(
  registry: Pick<
    DeploymentReservationRegistry,
    'reservations' | 'runtimeLeases' | 'occupants' | 'quarantined' | 'quarantineMs'
  >,
  nowMs: number,
  quarantineMs = registry.quarantineMs,
): ReadonlyMap<number, readonly NodePortHolder[]> {
  const holders = new Map<number, NodePortHolder[]>();
  const hold = (port: number, holder: NodePortHolder) => {
    const held = holders.get(port);
    if (held) held.push(holder);
    else holders.set(port, [holder]);
  };
  for (const reservation of registry.reservations)
    hold(
      reservation.port,
      isStandbyReservation(reservation)
        ? { kind: 'standby', reservation }
        : { kind: 'reservation', reservation },
    );
  for (const lease of registry.runtimeLeases) hold(lease.port, { kind: 'lease', lease });
  for (const occupant of registry.occupants)
    hold(occupant.port, { kind: 'occupant', occupant });
  for (const quarantine of activePortQuarantines(registry, nowMs, quarantineMs))
    hold(quarantine.port, { kind: 'quarantine', quarantine });
  return holders;
}

/**
 * The holder of `port` that stands in the way of a deployment filing it under `variable`: an
 * external occupant, a role's port of another deployment or of another variable of the same
 * deployment, or a standby port of anybody (the deployment's own included, except the standby
 * entry itself). Only the deployment's own reservation under the exact same `variable` passes.
 * Leases and quarantines are the allocators' to weigh; a port a deployment already serves on is
 * not handed out, it is written down.
 */
export function deploymentPortInTheWay(
  taken: ReadonlyMap<number, readonly NodePortHolder[]>,
  port: number,
  asking: { identity: ReleaseObservationIdentity; variable: string },
): Extract<NodePortHolder, { kind: 'reservation' | 'standby' | 'occupant' }> | null {
  const key = canonicalJson(asking.identity);
  for (const holder of taken.get(port) ?? []) {
    if (holder.kind === 'occupant') return holder;
    if (
      (holder.kind === 'reservation' || holder.kind === 'standby') &&
      (canonicalJson(holder.reservation.identity) !== key ||
        holder.reservation.variable !== asking.variable)
    )
      return holder;
  }
  return null;
}

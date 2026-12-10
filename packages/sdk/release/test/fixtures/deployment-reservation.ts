import type {
  DeploymentReservation,
  DeploymentReservationOutcome,
} from '../../src/deployment/reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from '../../src/deployment/reservation-registry.ts';
import {
  decideDeploymentPort,
  decideStandbyPort,
  type StandbyReservationOutcome,
} from '../../src/deployment/reservations.ts';
import { withNodeStateLock } from '../../src/node/state-lock.ts';

type FixtureReservationOutcome =
  | Exclude<DeploymentReservationOutcome, { status: 'reserved' }>
  | Exclude<StandbyReservationOutcome, { status: 'reserved' }>
  | {
      status: 'reserved';
      reservation: DeploymentReservation;
      standby?: DeploymentReservation;
    };

/**
 * Seed a port for a fixture that controls the state, range or probe independently; `standby`
 * gives the reservation its standby reservation as well, as a placement behind the traffic switch
 * does, and the outcome names it.
 */
export async function reserveFixtureDeploymentPort(
  input: Parameters<typeof decideDeploymentPort>[0] & {
    stateRoot: string;
    standby?: boolean;
    declared?: readonly string[];
  },
) {
  const { stateRoot, range } = input;
  return withNodeStateLock({ stateRoot, name: 'deployment-reservations' }, async () => {
    const registry = await readDeploymentReservations(stateRoot, range);
    const decided = await decideDeploymentPort(input, registry);
    let written = decided.registry;
    let outcome: FixtureReservationOutcome = decided.outcome;
    if (input.standby && decided.outcome.status === 'reserved') {
      const standby = await decideStandbyPort(
        { ...input, declared: input.declared ?? [input.variable] },
        decided.registry,
      );
      /* Both ports or neither: a role behind the switch with one port cannot be released through it. */
      if (standby.outcome.status === 'reserved') {
        written = standby.registry;
        outcome = { ...decided.outcome, standby: standby.outcome.standby };
      } else {
        written = registry;
        outcome = standby.outcome;
      }
    }
    if (written !== registry)
      await writeDeploymentReservationRegistryUnderLock(stateRoot, written);
    return outcome;
  });
}

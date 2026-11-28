import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from '../../src/deployment/reservation-registry.ts';
import { decideDeploymentPort } from '../../src/deployment/reservations.ts';
import { withNodeStateLock } from '../../src/node/state-lock.ts';

/** Seed a port for a fixture that controls the state, range or probe independently. */
export async function reserveFixtureDeploymentPort(
  input: Parameters<typeof decideDeploymentPort>[0] & { stateRoot: string },
) {
  const { stateRoot, range } = input;
  return withNodeStateLock({ stateRoot, name: 'deployment-reservations' }, async () => {
    const registry = await readDeploymentReservations(stateRoot, range);
    const decided = await decideDeploymentPort(input, registry);
    if (decided.registry !== registry)
      await writeDeploymentReservationRegistryUnderLock(stateRoot, decided.registry);
    return decided.outcome;
  });
}

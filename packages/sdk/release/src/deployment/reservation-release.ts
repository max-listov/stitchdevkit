import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import {
  type DeploymentReservation,
  type DeploymentReservationRegistry,
  DeploymentReservationRegistrySchema,
} from './reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';

/** Write this node's own quarantine into its registry; the issuer reads it there. */
export async function setDeploymentPortQuarantine(input: {
  stateRoot: string;
  quarantineMs: number;
  now?: () => Date;
}): Promise<DeploymentReservationRegistry> {
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => {
      const registry = await readDeploymentReservations(input.stateRoot);
      const updated = DeploymentReservationRegistrySchema.parse({
        ...registry,
        revision: registry.revision + 1,
        quarantineMs: input.quarantineMs,
      });
      await writeDeploymentReservationRegistryUnderLock(input.stateRoot, updated);
      return updated;
    },
  );
}

/**
 * Release only through an explicit retirement.
 *
 * Nothing reclaims a port because it stopped listening — that is now normal for
 * a whole class of deployments — and nothing reclaims one because a release rolled
 * back. The freed port then serves a quarantine before it can be handed out.
 */
export async function releaseDeploymentReservations(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  now?: () => Date;
}): Promise<number[]> {
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => await releaseDeploymentReservationsUnderLock(input),
  );
}

async function releaseDeploymentReservationsUnderLock(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  now?: () => Date;
}): Promise<number[]> {
  const now = input.now ?? (() => new Date());
  const registry = await readDeploymentReservations(input.stateRoot);
  const key = canonicalJson(input.identity);
  const released = registry.reservations.filter(
    (entry) => canonicalJson(entry.identity) === key,
  );
  if (released.length === 0) return [];
  await writeDeploymentReservationRegistryUnderLock(
    input.stateRoot,
    DeploymentReservationRegistrySchema.parse({
      ...registry,
      revision: registry.revision + 1,
      reservations: registry.reservations.filter(
        (entry) => canonicalJson(entry.identity) !== key,
      ),
      quarantined: [
        ...registry.quarantined,
        ...released.map((entry) => ({
          port: entry.port,
          releasedAt: now().toISOString(),
        })),
      ],
    }),
  );
  return released.map((entry) => entry.port).sort((left, right) => left - right);
}

/**
 * Drop the reservations a deployment holds under names it no longer declares.
 *
 * A port is filed under the deployment *and* the name it reads it from, so renaming the variable
 * — `NJE_BACKEND_PORT` to `BACKEND_PORT` on the same port — leaves the old name holding the port
 * beside the new one: one port, two owners, and the node would issue each separately the next
 * time either moves. A port another declared name of the deployment still holds stays taken; one
 * nothing holds any more is quarantined like every released port.
 */
export async function releaseUndeclaredReservations(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  declared: readonly string[];
  now?: () => Date;
}): Promise<DeploymentReservation[]> {
  return await withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'deployment-reservations' },
    async () => {
      const now = input.now ?? (() => new Date());
      const registry = await readDeploymentReservations(input.stateRoot);
      const key = canonicalJson(input.identity);
      const declared = new Set(input.declared);
      const own = (entry: DeploymentReservation) => canonicalJson(entry.identity) === key;
      const released = registry.reservations.filter(
        (entry) => own(entry) && !declared.has(entry.variable),
      );
      if (released.length === 0) return [];
      const kept = registry.reservations.filter((entry) => !released.includes(entry));
      const freed = [
        ...new Set(
          released
            .map((entry) => entry.port)
            .filter((port) => !kept.some((entry) => entry.port === port)),
        ),
      ];
      await writeDeploymentReservationRegistryUnderLock(
        input.stateRoot,
        DeploymentReservationRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          reservations: kept,
          quarantined: [
            ...registry.quarantined,
            ...freed.map((port) => ({ port, releasedAt: now().toISOString() })),
          ],
        }),
      );
      return released;
    },
  );
}

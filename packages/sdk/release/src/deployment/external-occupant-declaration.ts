import type { z } from 'zod';
import { withNodeStateLock } from '../node/state-lock.ts';
import {
  DeploymentReservationRegistrySchema,
  type ExternalOccupant,
  ExternalOccupantSchema,
} from './reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';
import { nodeTakenPorts } from './taken-ports.ts';

type ExternalOccupantOutcome =
  | { status: 'declared'; occupant: ExternalOccupant; changed: boolean }
  | {
      status: 'refused';
      reason: 'port-held-by-deployment' | 'port-held-by-another-occupant';
      detail: string;
    };

/**
 * Write down that something outside this program holds a port.
 *
 * Declaring is not claiming: the port is already taken, and this records who by
 * so the node stops treating it as available. Idempotent for the same name and
 * port, refused when a deployment or a differently named occupant holds it —
 * because two answers to "who owns this port" is the state the registry exists
 * to make impossible.
 */
export async function declareExternalOccupant(input: {
  stateRoot: string;
  occupant: Omit<z.input<typeof ExternalOccupantSchema>, 'declaredAt'> & {
    declaredAt?: string;
  };
  now?: () => Date;
}): Promise<ExternalOccupantOutcome> {
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => {
      const now = input.now ?? (() => new Date());
      const registry = await readDeploymentReservations(input.stateRoot);
      const occupant = ExternalOccupantSchema.parse({
        ...input.occupant,
        declaredAt: input.occupant.declaredAt ?? now().toISOString(),
      });
      const holders = nodeTakenPorts(registry, now().getTime()).get(occupant.port) ?? [];
      /* A standby port is a deployment's reservation like its own port, and is refused the same way. */
      const deployment = holders.flatMap((holder) =>
        holder.kind === 'reservation' || holder.kind === 'standby'
          ? [holder.reservation]
          : [],
      )[0];
      if (deployment) {
        return {
          status: 'refused',
          reason: 'port-held-by-deployment',
          detail: `port ${occupant.port} is held by ${deployment.identity.projectId}/${deployment.identity.deploymentId}/${deployment.identity.environment}`,
        };
      }
      const existing = holders.flatMap((holder) =>
        holder.kind === 'occupant' ? [holder.occupant] : [],
      )[0];
      if (existing) {
        if (existing.name !== occupant.name) {
          return {
            status: 'refused',
            reason: 'port-held-by-another-occupant',
            detail: `port ${occupant.port} is held by ${existing.name}`,
          };
        }
        return { status: 'declared', occupant: existing, changed: false };
      }
      await writeDeploymentReservationRegistryUnderLock(
        input.stateRoot,
        DeploymentReservationRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          occupants: [...registry.occupants, occupant].sort(
            (left, right) => left.port - right.port,
          ),
        }),
      );
      return { status: 'declared', occupant, changed: true };
    },
  );
}

import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { PortVariableKeySchema } from '../contract/port-variable.ts';
import { importDeploymentReservation } from './reservations.ts';
import {
  assignDeploymentRoot,
  describeDeploymentRootConflict,
  readDeploymentRootRegistry,
} from './roots.ts';

/**
 * What a node does when it meets a machine that was running before it arrived.
 *
 * The registry is the sole authority on which deployment owns which port and which
 * root — and a node that has just been installed knows about none of the
 * placements already living there. Every one of them is, as far as the registry
 * is concerned, unowned, which means the allocator is free to hand a running
 * deployment's port to a new one. The quiet failure that reservations exist to
 * prevent arrives through the door marked "migration".
 *
 * Import is therefore not a convenience. It is the step that makes the registry
 * true on a machine with a history.
 *
 * It never moves anything: no restart, no relocation, no rewritten port. It
 * writes down what is already the case, and running it twice writes nothing the
 * second time.
 */
const DeploymentPlacementSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  /** Exactly where it lives now — imported byte for byte, never relocated. */
  runtimeRoot: absolutePath('a live placement is imported at an absolute root'),
  /**
   * The port it holds, and the name its repository puts it in. A placement
   * that holds none — a queue, a worker — imports its root alone.
   */
  port: z
    .strictObject({
      variable: PortVariableKeySchema,
      port: z.number().int().min(1).max(65_535),
    })
    .nullable()
    .default(null),
});

export type DeploymentAdoptionOutcome =
  | {
      status: 'imported';
      identity: ReleaseObservationIdentity;
      runtimeRoot: string;
      port: number | null;
      /** What this call actually wrote; empty on a repeat. */
      changed: readonly string[];
    }
  | {
      status: 'refused';
      identity: ReleaseObservationIdentity;
      reason:
        | 'root-conflict'
        | 'port-owned-by-another-deployment'
        | 'port-held-by-occupant'
        | 'port-is-a-standby-port'
        | 'variable-conflict';
      detail: string;
    };

export async function importDeploymentPlacement(input: {
  stateRoot: string;
  placement: z.input<typeof DeploymentPlacementSchema>;
  now?: () => Date;
}): Promise<DeploymentAdoptionOutcome> {
  const placement = DeploymentPlacementSchema.parse(input.placement);
  /* Read first, so "nothing changed" is an observation rather than a guess. */
  const before = await readDeploymentRootRegistry(input.stateRoot);
  const owned = before.deployments.some(
    (entry) =>
      entry.identity.projectId === placement.identity.projectId &&
      entry.identity.deploymentId === placement.identity.deploymentId &&
      entry.identity.environment === placement.identity.environment,
  );
  const assignment = await assignDeploymentRoot({
    stateRoot: input.stateRoot,
    identity: placement.identity,
    declaredRoot: placement.runtimeRoot,
    ...(input.now ? { now: input.now } : {}),
  });
  if (assignment.status !== 'assigned') {
    return {
      status: 'refused',
      identity: placement.identity,
      reason: 'root-conflict',
      detail: describeDeploymentRootConflict(assignment),
    };
  }
  const changed: string[] = [];
  if (!owned) changed.push('root');
  if (!placement.port) {
    return {
      status: 'imported',
      identity: placement.identity,
      runtimeRoot: assignment.runtimeRoot,
      port: null,
      changed,
    };
  }
  const reservation = await importDeploymentReservation({
    stateRoot: input.stateRoot,
    identity: placement.identity,
    variable: placement.port.variable,
    port: placement.port.port,
    ...(input.now ? { now: input.now } : {}),
  });
  if (reservation.status === 'refused') {
    return {
      status: 'refused',
      identity: placement.identity,
      reason: reservation.reason,
      detail: reservation.detail,
    };
  }
  if (reservation.changed) changed.push('reservation');
  return {
    status: 'imported',
    identity: placement.identity,
    runtimeRoot: assignment.runtimeRoot,
    port: reservation.reservation.port,
    changed,
  };
}

export function describeDeploymentAdoption(outcome: DeploymentAdoptionOutcome): string {
  const deployment = `${outcome.identity.projectId}/${outcome.identity.deploymentId}/${outcome.identity.environment}`;
  if (outcome.status === 'refused') {
    return `deployment-import-refused: ${deployment}: ${outcome.reason}: ${outcome.detail}`;
  }
  return outcome.changed.length === 0
    ? `${deployment}: already owned, nothing written`
    : `${deployment}: imported ${outcome.changed.join(' and ')}`;
}

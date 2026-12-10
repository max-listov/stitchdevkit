import path from 'node:path';
import { z } from 'zod';
import {
  DeploymentProfileSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { NotApplicableDeploymentSchema } from '../contract/placement-applicability.ts';
import {
  activePortQuarantines,
  ExternalOccupantSchema,
  RuntimePortLeaseSchema,
} from '../deployment/reservation-contract.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import {
  isStandbyReservation,
  standbyReservationOf,
} from '../deployment/standby-reservation.ts';
import { nodeTakenPorts } from '../deployment/taken-ports.ts';
import { catalogNotApplicable, readHostAppsCatalog } from '../host-apps/catalog.ts';

/**
 * Declared as a schema because it is now an answer, not only a printout.
 *
 * This was a hand-written interface, which is enough while the only consumer is
 * a command formatting it for a person. Serving it over the observation
 * contract makes it a wire shape, and a wire shape that TypeScript describes
 * and nothing validates is a shape the sender can break silently. The type is
 * inferred from the schema so the two cannot disagree.
 *
 * `v2` adds each deployment's `standbyPort`: the port beside its own where a release's candidate
 * listens while the node's traffic switch moves the route, null for a role with none. The registry
 * files a standby port as a reservation of its own (`standby-reservation.ts`); `v2` names it beside
 * the role it stands for instead of as a row. A reader that does not ask for `v2` is answered `v1`
 * for one release (`port-map-v1.ts`), where it is the row the registry holds.
 */
export const NodePortMapSchema = z.strictObject({
  schema: z.literal('node-port-map/v2'),
  range: z.strictObject({ from: z.number().int(), to: z.number().int() }),
  deployments: z.array(
    z.strictObject({
      port: z.number().int(),
      standbyPort: z.number().int().nullable(),
      identity: ReleaseObservationIdentitySchema,
      variable: z.string().min(1),
      profile: DeploymentProfileSchema,
      expiresAt: z.string().nullable(),
    }),
  ),
  occupants: z.array(ExternalOccupantSchema),
  /** The deployments that declare they listen on no port, with the reason each gives. */
  notApplicable: z.array(NotApplicableDeploymentSchema),
  runtimeLeases: z.array(RuntimePortLeaseSchema).optional(),
  quarantined: z.array(
    z.strictObject({ port: z.number().int(), availableAt: z.string() }),
  ),
  free: z.array(z.number().int()),
});

export type NodePortMap = z.infer<typeof NodePortMapSchema>;

/**
 * The answer to the question a person actually asks: which port do I take for a
 * new service on this machine.
 *
 * Both categories in one list, plus what is genuinely free inside the range.
 * Without it the reservations are invisible to a human, and an invisible
 * registry loses every argument with a guess.
 */
export async function readNodePortMap(input: {
  stateRoot: string;
  now?: () => Date;
}): Promise<NodePortMap> {
  const registry = await readDeploymentReservations(input.stateRoot);
  const nowMs = (input.now ?? (() => new Date()))().getTime();
  const quarantined = activePortQuarantines(registry, nowMs).map(({ port, until }) => ({
    port,
    availableAt: until,
  }));
  const taken = nodeTakenPorts(registry, nowMs);
  const free: number[] = [];
  for (let port = registry.range.from; port <= registry.range.to; port += 1) {
    if (!taken.has(port)) free.push(port);
  }
  return {
    schema: 'node-port-map/v2',
    range: registry.range,
    deployments: registry.reservations
      .filter((entry) => !isStandbyReservation(entry))
      .map((entry) => ({
        port: entry.port,
        standbyPort:
          standbyReservationOf(registry.reservations, entry.identity, entry.variable)
            ?.port ?? null,
        identity: entry.identity,
        variable: entry.variable,
        profile: entry.profile,
        expiresAt: entry.expiresAt,
      }))
      .sort((left, right) => left.port - right.port),
    occupants: [...registry.occupants].sort((left, right) => left.port - right.port),
    notApplicable: catalogNotApplicable(
      await readHostAppsCatalog(path.join(input.stateRoot, 'catalog.json')),
      'ports',
    ),
    runtimeLeases: [...registry.runtimeLeases].sort(
      (left, right) => left.port - right.port,
    ),
    quarantined: quarantined.sort((left, right) => left.port - right.port),
    free,
  };
}

export function describeNodePortMap(map: NodePortMap): string {
  const lines = [
    `ports ${map.range.from}-${map.range.to} · ${map.free.length} free in range`,
  ];
  for (const entry of map.deployments) {
    lines.push(
      `  ${entry.port}  ${entry.profile.padEnd(11)} ${entry.identity.projectId}/${entry.identity.deploymentId}/${entry.identity.environment} (${entry.variable})${entry.standbyPort === null ? '' : ` · standby ${entry.standbyPort}`}${entry.expiresAt ? ` · expires ${entry.expiresAt}` : ''}`,
    );
  }
  for (const entry of map.occupants) {
    lines.push(
      `  ${entry.port}  occupant    ${entry.name} · ${entry.permanence} · ${entry.reason}`,
    );
  }
  for (const entry of map.runtimeLeases ?? []) {
    lines.push(
      `  ${entry.port}  runtime     ${entry.definitionId}/${entry.actionId} (${entry.binding}) · ${entry.leaseId}`,
    );
  }
  for (const entry of map.quarantined) {
    lines.push(`  ${entry.port}  quarantined until ${entry.availableAt}`);
  }
  for (const entry of map.notApplicable) {
    lines.push(
      `  —     no port     ${entry.identity.projectId}/${entry.identity.deploymentId}/${entry.identity.environment} · ${entry.reason}`,
    );
  }
  /*
   * A node with a history owns nothing until somebody says so, and an empty
   * registry read from outside is indistinguishable from a node that cannot
   * answer. So it names the step that fills it rather than leaving the reader
   * to conclude the mechanism is missing.
   */
  if (
    map.deployments.length === 0 &&
    map.occupants.length === 0 &&
    (map.runtimeLeases ?? []).length === 0
  ) {
    lines.push(
      '  no deployment owns a port here — a placement that predates this registry enters it with deployment-register',
    );
  }
  /* Naming the first free port answers the question without making anyone count. */
  const next = map.free[0];
  lines.push(next === undefined ? '  no free port in range' : `  next free: ${next}`);
  return lines.join('\n');
}

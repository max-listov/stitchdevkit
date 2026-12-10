import { z } from 'zod';
import { standbyReservationKey } from '../deployment/standby-reservation.ts';
import { type NodePortMap, NodePortMapSchema } from './port-map.ts';

/**
 * `node-port-map/v1`, the port map as readers before DevKit 0.310.0 parse it: strictly, so a
 * deployment field they do not know fails their whole read.
 *
 * A node answers `v1` to a reader that does not ask for `v2` (`portMapSchema` of the read
 * request). The window is one release wide: nodes and readers of 0.310.x meet those of 0.309.x
 * during the rollout of 0.310.0, and not after it. It is removed in the first release after
 * `NODE_PORT_MAP_V1_REMOVAL_DATE`.
 */
export const NODE_PORT_MAP_V1_REMOVAL_DATE = '2027-03-01';

export const NODE_PORT_MAP_V2 = 'node-port-map/v2';

export const NodePortMapV1Schema = NodePortMapSchema.extend({
  schema: z.literal('node-port-map/v1'),
  deployments: z.array(
    NodePortMapSchema.shape.deployments.element.omit({ standbyPort: true }),
  ),
}).describe(
  `node-port-map/v1, answered for one release and removed after ${NODE_PORT_MAP_V1_REMOVAL_DATE}`,
);
export type NodePortMapV1 = z.infer<typeof NodePortMapV1Schema>;

/**
 * The map a `v1` reader is given: a standby port is the row the registry holds for it, under the
 * role's standby key, which is what such a reader would list from the registry itself; none of them
 * is offered as free.
 */
export function nodePortMapV1(map: NodePortMap): NodePortMapV1 {
  return {
    ...map,
    schema: 'node-port-map/v1',
    deployments: map.deployments
      .flatMap(({ standbyPort, ...entry }) =>
        standbyPort === null
          ? [entry]
          : [
              entry,
              {
                ...entry,
                port: standbyPort,
                variable: standbyReservationKey(entry.variable),
              },
            ],
      )
      .sort((left, right) => left.port - right.port),
  };
}

/**
 * The ports answer in the version its reader parses: a `v2` map to a reader that names `v2`, `v1`
 * to any other. Anything that is not a `v2` map passes unchanged.
 */
export function portMapForReader(
  result: unknown,
  request: { portMapSchema?: string },
): unknown {
  if (request.portMapSchema === NODE_PORT_MAP_V2) return result;
  const map = NodePortMapSchema.safeParse(result);
  return map.success ? nodePortMapV1(map.data) : result;
}

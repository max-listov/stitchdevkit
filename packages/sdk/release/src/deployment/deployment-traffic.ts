import { z } from 'zod';
import {
  type InstalledNodeRoutes,
  installedRoutesUnder,
  routesThroughSwitch,
} from '../adapters/systemd-switch-routed.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  type NodeTrafficSwitchAnswer,
  observeNodeTrafficSwitch,
} from '../traffic-switch/node-answer.ts';
import { trafficSwitchNodeLayout } from '../traffic-switch/node-layout.ts';

/**
 * `deployment-traffic-read/v1`: what a node answers about one deployment's traffic, read on the
 * node by `readThisNodeDeploymentTraffic` and asked from the release machine with
 * `apps deployment-traffic` (`explain --node`). The switch is the node's: whether it declares one,
 * and whether it answers. Which of the deployment's routes nginx sends through it is read from the
 * routes the node installed; null where no switch answers, because then nothing says where they go.
 */
export const DeploymentTrafficReadSchema = z.strictObject({
  schema: z.literal('deployment-traffic-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  switch: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('undeclared') }),
    z.strictObject({
      status: z.literal('answering'),
      listen: z.string().min(1),
      version: z.string().min(1),
      services: z.array(z.string()),
    }),
    z.strictObject({ status: z.literal('silent'), detail: z.string() }),
  ]),
  routesThroughSwitch: z.array(z.string()).nullable(),
});
export type DeploymentTrafficRead = z.infer<typeof DeploymentTrafficReadSchema>;

/** What `explain --node` holds of the node's traffic: its answer, or why there is none. */
export type NodeTrafficAnswer =
  | { status: 'answered'; read: DeploymentTrafficRead }
  | { status: 'unavailable'; reason: 'node-unanswered'; detail: string };

/** The deployment's traffic as this node holds it: its switch, and the routes it installed. */
export async function readThisNodeDeploymentTraffic(input: {
  identity: ReleaseObservationIdentity;
  targetRoot?: string;
  /** The node's switch; asked on its control socket unless named. */
  observe?: () => Promise<NodeTrafficSwitchAnswer>;
  /** The routes the node installed; its route registry unless named. */
  installed?: InstalledNodeRoutes;
}): Promise<DeploymentTrafficRead> {
  const root = input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot };
  const observed = await (
    input.observe ?? (() => observeNodeTrafficSwitch(trafficSwitchNodeLayout(root)))
  )();
  const through =
    observed.status === 'answering'
      ? await routesThroughSwitch({
          identity: input.identity,
          listen: observed.listen,
          installed: input.installed ?? installedRoutesUnder(root),
          nodeProfileFile: hostAppsPlatformPaths(root).profileFile,
        })
      : null;
  return DeploymentTrafficReadSchema.parse({
    schema: 'deployment-traffic-read/v1',
    identity: input.identity,
    switch: observed,
    routesThroughSwitch: through === null ? null : [...through].sort(),
  });
}

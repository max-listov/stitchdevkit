import { z } from 'zod';
import { TargetBindingStrategySchema } from '../../../src/release-availability.ts';

/**
 * The node's traffic switch status as `explain` reports it (`not-asked` in repository-only
 * `explain`, `answering` or `unavailable` under `explain --node`).
 */
const TrafficSwitchingNodeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('not-asked'),
    ask: z.literal('explain --node'),
  }),
  z.strictObject({
    status: z.literal('answering'),
    listen: z.string().min(1),
    version: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum(['switch-undeclared', 'switch-not-answering', 'node-unanswered']),
    detail: z.string(),
  }),
]);

/** Each routed role and whether the node's installed front proxy sends it through the switch. */
const TrafficSwitchingRouteSchema = z.strictObject({
  route: z.string().min(1),
  process: z.string().min(1),
  service: z.string().min(1),
  throughSwitch: z.boolean().nullable(),
});

/** Every systemd process of the project and how a release switches its traffic. */
const TrafficSwitchingRoleSchema = z.strictObject({
  process: z.string().min(1),
  singleInstance: z.boolean(),
  mode: z.enum(['overlap', 'pause', 'unrouted']),
  maxPauseMs: z.number().int().positive().optional(),
});

/**
 * What the next release will do with the routes' traffic, as `explain` prints it: whether it
 * moves through the node's traffic switch, pauses through it, puts the routes behind it, or
 * restarts the roles, the refusal it would end with, and why when it is not what its strategy says.
 */
export const TrafficSwitchingExplanationSchema = z.strictObject({
  strategy: TargetBindingStrategySchema,
  node: TrafficSwitchingNodeSchema,
  routes: z.array(TrafficSwitchingRouteSchema),
  roles: z.array(TrafficSwitchingRoleSchema),
  release: z.enum([
    'moves-through-switch',
    'pauses-through-switch',
    'puts-routes-behind-switch',
    'restarts-behind-switch',
    'restarts-direct',
    'decided-by-node',
    'refused',
  ]),
  refusal: z.strictObject({ code: z.string().min(1), detail: z.string() }).nullable(),
  /**
   * Why the release does something other than its strategy says, and what follows: a zero-downtime
   * release whose routes the front proxy still sends straight to their processes restarts them once.
   */
  detail: z.string().optional(),
});

export type TrafficSwitchingExplanation = z.infer<
  typeof TrafficSwitchingExplanationSchema
>;

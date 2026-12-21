import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { TrafficSwitchStatusSchema } from './contract.ts';

/** The node read that answers this report. */
export const NODE_TRAFFIC_SWITCH_READ = 'node-traffic-switch-read';

/**
 * What the node can say about its traffic switch: whether it declares one, whether it is
 * installed, the version it runs beside the DevKit version, whether systemd holds its sockets,
 * whether it answers `status`, whether it serves only the loopback interface and whether it has a
 * state it trusts. A switch that answers is reported with its whole status, so the routes of the
 * node are part of what the node reads about itself.
 */

export const TRAFFIC_SWITCH_NODE_REPORT_SCHEMA = 'traffic-switch-node/v1';

const TrafficSwitchNodeFindingSchema = z.enum([
  'not-installed',
  'socket-inactive',
  'not-answering',
  'version-differs',
  'installed-without-declaration',
  'declaration-unreadable',
  /** The switch serves an address other than loopback: it trusts forwarding headers, so only the front proxy may reach it. */
  'listens-beyond-loopback',
  /** The switch started on a state file it could not trust and answers every request 503 until DevKit replaces its state. */
  'state-unreadable',
  /**
   * systemd restarted the switch `TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS` times or more since its count
   * was last set back (an update that held, a start or restart, a boot, `systemctl reset-failed`):
   * it falls and comes back, which no single look at it shows. An update rolls back only a fall
   * inside its observation window; a later one is this finding, and it stays until the count is
   * set back.
   */
  'crash-looping',
  /**
   * systemd could not be asked about the switch's sockets or its service, so whether they run and
   * how often the service fell are unknown; unknown is a finding, never a healthy switch.
   */
  'systemd-unreadable',
  /** The node's routes or catalog could not be read, so which services the switch should hold is unknown. */
  'services-unreadable',
  /** A route's grant names an nginx `upstream` block and nginx's configuration cannot be read, so whether it reaches the switch is unknown. */
  'nginx-unreadable',
]);

/**
 * Node-wide parity finding between `catalog.json`, live `devkit-switch`, and effective `nginx`:
 * - `nginx-switch-host-unrouted`: nginx proxies a host to `devkit-switch` (`:8080`), but no switch
 *   route matches it (requests fail with 404 `X-Switch-Reason: no-route`).
 * - `switch-service-nginx-bypass`: `devkit-switch` holds a route for a host, but nginx still
 *   proxies that host directly to a non-switch upstream bypassing `devkit-switch`.
 * - `switch-service-orphaned`: `devkit-switch` holds a service that matches no active catalog route.
 * - `switch-service-legacy-name`: `devkit-switch` holds an active route under a legacy unscoped
 *   service name (`<deploymentId>-<environment>-<routeId>`).
 */
const TrafficSwitchParityFindingSchema = z.strictObject({
  code: z.enum([
    'nginx-switch-host-unrouted',
    'switch-service-nginx-bypass',
    'switch-service-orphaned',
    'switch-service-legacy-name',
  ]),
  service: z.string().min(1).nullable(),
  host: z.string().min(1).nullable(),
  pathPrefix: z.string().min(1).nullable(),
  detail: z.string().min(1),
});
export type TrafficSwitchParityFinding = z.infer<typeof TrafficSwitchParityFindingSchema>;

const SwitchServiceFindingSchema = z.strictObject({
  service: z.string().min(1),
  route: z.string().min(1),
  finding: z.enum([
    'switch-service-missing',
    'switch-target-foreign',
    'switch-service-owner-mismatch',
    'switch-service-paused',
    'switch-target-draining',
    'switch-upstream-alias-elsewhere',
  ]),
});

const SwitchRouteViewSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema.nullable(),
  route: z.string().min(1),
  targetId: z.string().min(1).nullable(),
  service: z.string().min(1),
  /** `<host>:<port>` of the deployment's own port, where the route rests between releases. */
  canonical: z.string().min(1),
  /** `<host>:<port>` of the standby port a release's candidate listens on; null where the reservation holds none. */
  standby: z.string().min(1).nullable(),
  /** Where the switch sends the route now; null where it holds no service for it. */
  target: z.string().min(1).nullable(),
  slot: z.enum(['canonical', 'standby', 'foreign', 'absent']),
  state: z.enum(['running', 'paused']).nullable(),
  draining: z.array(
    z.strictObject({
      address: z.string().min(1),
      inflight: z.number().int().nonnegative(),
      webSockets: z.number().int().nonnegative(),
    }),
  ),
});

/**
 * The node's routes through its switch: each one the node installed there beside what the switch
 * holds for it; `not-asked` where the node declares no switch or the caller asked for no routes,
 * `unavailable` with the reason where they could not be read, never an empty list for unknown.
 */
const TrafficSwitchNodeRoutesSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('not-asked') }),
  z.strictObject({
    status: z.literal('observed'),
    items: z.array(SwitchRouteViewSchema),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum(['switch-not-answering', 'routes-unreadable']),
    detail: z.string().min(1),
  }),
]);

const TrafficSwitchNodeAnswerSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('answering'), switch: TrafficSwitchStatusSchema }),
  z.strictObject({
    status: z.enum([
      'traffic-switch-unreachable',
      'traffic-switch-timeout',
      'traffic-switch-protocol',
      'refused',
    ]),
    detail: z.string(),
  }),
  z.strictObject({ status: z.literal('not-asked') }),
]);

export const TrafficSwitchNodeReportSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_NODE_REPORT_SCHEMA),
  declared: z.boolean(),
  installed: z.boolean(),
  devkitVersion: z.string().min(1),
  /** The version the switch reports, or its binary answers to `--version`; null when neither. */
  binaryVersion: z.string().min(1).nullable(),
  /** Whether systemd holds the listening and the control socket; null where systemd could not be asked. */
  socketActive: z.boolean().nullable(),
  /**
   * The restarts systemd counted since the switch was last updated, started or the machine
   * booted; null where it was not asked (nothing installed) or could not say (`systemd-unreadable`).
   */
  restarts: z.number().int().nonnegative().nullable(),
  /** systemd's `ActiveState` of the service; null where nothing is installed or systemd could not say. */
  serviceState: z.string().min(1).nullable(),
  answer: TrafficSwitchNodeAnswerSchema,
  findings: z.array(TrafficSwitchNodeFindingSchema),
  /** The services the node's routes expect of the switch that it does not hold as they expect. */
  services: z.array(SwitchServiceFindingSchema),
  /** Node-wide `catalog.json <-> devkit-switch <-> nginx` parity findings when observed. */
  parity: z.array(TrafficSwitchParityFindingSchema).optional(),
  routes: TrafficSwitchNodeRoutesSchema,
});
export type TrafficSwitchNodeReport = z.infer<typeof TrafficSwitchNodeReportSchema>;

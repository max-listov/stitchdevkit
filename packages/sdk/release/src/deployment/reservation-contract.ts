import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  DeploymentProfileSchema,
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { PortVariableKeySchema } from '../contract/port-variable.ts';

/**
 * Which deployment holds which port on this node.
 *
 * There was no allocator: the consumer declared a concrete loopback port and
 * the catalog merely stored it, so two deployments of one project collided by
 * construction. The loud failure — `EADDRINUSE`, a restart loop — is tolerable.
 * The quiet one is not: a foreign process dies, ours takes the freed port, and
 * nginx still points the old mapping at it, so the application silently begins
 * serving somebody else's traffic.
 *
 * Hence the two rules that shape this file. Occupancy is never inferred from a
 * socket scan, because a port that looks free right now may belong to a stopped
 * deployment. And a port is a property of the deployment, not of the release: rolling code
 * back has no business freeing or moving it.
 */
export const DEFAULT_QUARANTINE_MS = 24 * 60 * 60 * 1_000;

export const DeploymentReservationSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  /** The port reservation key declared by the repository (`VARIABLE` or `<target>:VARIABLE`). */
  variable: PortVariableKeySchema,
  port: z.number().int().min(1).max(65_535),
  assignedAt: UtcInstantSchema,
  /**
   * Advisory only. The registry is the sole authority on ownership; a probe
   * records what the machine looked like at assignment time, because other
   * listeners exist that the registry does not know about. It never overturns
   * an assignment.
   */
  probe: z.strictObject({
    outcome: z.enum(['free', 'occupied', 'not-probed']),
    observedAt: UtcInstantSchema,
  }),
  /**
   * Which profile holds it. A preview's bindings are the node's to take back;
   * everything else keeps what it was given until it is retired.
   */
  profile: DeploymentProfileSchema.default('production'),
  /** Only a preview has one, and past it the node reclaims without asking. */
  expiresAt: UtcInstantSchema.nullable().default(null),
});

export type DeploymentReservation = z.infer<typeof DeploymentReservationSchema>;

/**
 * The other kind of owner: something that holds a port and has no deployment.
 *
 * A reservation is issued against a deployment key, and the node declares the
 * range it hands out from, so its space and other services' spaces cannot
 * overlap by construction. That is right, and it has a consequence nobody wrote
 * down: **everything outside the range belongs to nobody.** On a real machine a
 * database, a cache, a container, a router and a resident development
 * application each hold a port permanently — there are not fewer of them than
 * managed deployments, and no side described a single one.
 *
 * The practical form of the gap is a question a person actually asks. "Which
 * port is free on this machine" gets an answer about the node's range, while
 * the question was about the machine, and the difference between "free at the
 * node" and "free on the machine" is not expressed anywhere.
 *
 * An occupancy probe deliberately does not close it: a port that is free right
 * now may belong to something stopped, which is why the probe is advisory. What
 * is needed is not a scan but a record of ownership.
 */
export const ExternalOccupantSchema = z.strictObject({
  /** What holds it, in the node's own vocabulary rather than a process name. */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  port: z.number().int().min(1).max(65_535),
  reason: z.string().min(1),
  /**
   * `permanent` is the database and the router: it is expected to hold this
   * port for as long as the machine exists. `until-released` is the resident
   * development application: real ownership, expected to end.
   */
  permanence: z.enum(['permanent', 'until-released']),
  declaredAt: UtcInstantSchema,
});

export type ExternalOccupant = z.infer<typeof ExternalOccupantSchema>;

export const ExternalOccupantTransitionRequestSchema = z.strictObject({
  requestId: z.uuid(),
  expected: ExternalOccupantSchema,
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('retire') }),
    z.strictObject({
      kind: z.literal('transfer'),
      identity: ReleaseObservationIdentitySchema,
      variable: DeploymentReservationSchema.shape.variable,
    }),
  ]),
});

export type ExternalOccupantTransitionRequest = z.infer<
  typeof ExternalOccupantTransitionRequestSchema
>;

export const ExternalOccupantTransitionReceiptSchema = z.strictObject({
  schema: z.literal('external-occupant-transition/v1'),
  request: ExternalOccupantTransitionRequestSchema,
  completedAt: UtcInstantSchema,
  reservation: DeploymentReservationSchema.nullable(),
});

export const RuntimePortLeaseSchema = z.strictObject({
  leaseId: z.uuid(),
  operationId: z.uuid(),
  definitionId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  actionId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  binding: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  port: z.number().int().min(1).max(65_535),
  acquiredAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
});

export type RuntimePortLease = z.infer<typeof RuntimePortLeaseSchema>;

/** The ports a node issues from, both ends included. */
export const PortRangeSchema = z
  .strictObject({ from: z.number().int().min(1), to: z.number().int().max(65_535) })
  .refine((value) => value.from <= value.to, {
    error: 'reservation range must not be inverted',
  });
export type PortRange = z.infer<typeof PortRangeSchema>;

export const DeploymentReservationRegistrySchema = z.strictObject({
  schema: z.literal('deployment-reservations/v1'),
  revision: z.number().int().nonnegative(),
  range: PortRangeSchema,
  reservations: z.array(DeploymentReservationSchema),
  /**
   * Freed ports serve their quarantine here. A port handed straight back
   * would inherit whatever cache a foreign nginx or client still holds for it.
   */
  quarantined: z.array(
    z.strictObject({
      port: z.number().int().min(1).max(65_535),
      releasedAt: UtcInstantSchema,
    }),
  ),
  /**
   * How long a freed port waits before it can be issued again.
   *
   * A node fact, not a constant: how long a stale mapping survives depends on
   * the caches in front of this machine, and the one number compiled into
   * generic code was a guess about somebody else's network. The node writes
   * its own at install time; a node that wrote none keeps the default.
   */
  quarantineMs: z
    .number()
    .int()
    .nonnegative()
    .max(30 * 24 * 60 * 60 * 1_000)
    .default(DEFAULT_QUARANTINE_MS),
  /**
   * Ports this node knows are taken and did not hand out. Allowed outside the
   * declared range on purpose: that is exactly where such occupants live. The
   * range keeps meaning "where the node issues from", never "what the node
   * knows about".
   */
  occupants: z.array(ExternalOccupantSchema).default([]),
  /** Ephemeral runtime bindings share this allocator; there is no second port registry. */
  runtimeLeases: z.array(RuntimePortLeaseSchema).default([]),
  /** Atomic ownership handoffs, retained so a retry cannot retire a replacement. */
  occupantTransitions: z.array(ExternalOccupantTransitionReceiptSchema).default([]),
});

export type DeploymentReservationRegistry = z.infer<
  typeof DeploymentReservationRegistrySchema
>;

export interface ActivePortQuarantine {
  port: number;
  releasedAt: string;
  until: string;
}

/**
 * Entries in `registry.quarantined` whose quarantine window has not yet elapsed at `nowMs`.
 *
 * Every reader and allocator derives active quarantine from the registry's `quarantineMs`
 * (using an explicit override only when supplied) with the same strict boundary
 * (`releasedAt + quarantineMs > nowMs`) so ownership views, port maps, leases and allocators
 * agree at every instant.
 */
export function activePortQuarantines(
  registry: Pick<DeploymentReservationRegistry, 'quarantined' | 'quarantineMs'>,
  nowMs: number,
  quarantineMs = registry.quarantineMs,
): ActivePortQuarantine[] {
  const active: ActivePortQuarantine[] = [];
  for (const entry of registry.quarantined) {
    const untilMs = Date.parse(entry.releasedAt) + quarantineMs;
    if (untilMs > nowMs) {
      active.push({
        port: entry.port,
        releasedAt: entry.releasedAt,
        until: new Date(untilMs).toISOString(),
      });
    }
  }
  return active;
}

export const DEFAULT_RESERVATION_RANGE = { from: 41_000, to: 41_999 };

export type DeploymentReservationOutcome =
  | { status: 'reserved'; reservation: DeploymentReservation }
  | { status: 'range-exhausted'; range: { from: number; to: number } }
  /* A port someone already listens on is not free, whatever the registry says. */
  | { status: 'port-occupied'; ports: readonly number[] }
  | {
      status: 'exclusive-conflict';
      holder: ReleaseObservationIdentity;
    };

export type RuntimePortLeaseOutcome =
  | { status: 'leased'; lease: RuntimePortLease }
  | { status: 'range-exhausted'; range: { from: number; to: number } }
  | { status: 'port-conflict'; port: number };

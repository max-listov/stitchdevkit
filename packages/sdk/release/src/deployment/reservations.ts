import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type {
  DeploymentProfile,
  ReleaseObservationIdentity,
} from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { DEFAULT_PREVIEW_TTL_MS } from './profile.ts';
import {
  activePortQuarantines,
  type DeploymentReservation,
  type DeploymentReservationOutcome,
  type DeploymentReservationRegistry,
  DeploymentReservationRegistrySchema,
  DeploymentReservationSchema,
} from './reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';
import { standbyReservationKey } from './standby-reservation.ts';
import { deploymentPortInTheWay, nodeTakenPorts } from './taken-ports.ts';

/**
 * Reserve at deployment creation, not at process start.
 *
 * Start is the race: two processes asking at once is exactly the moment a
 * registry cannot help. Creation is a single, ordered decision, and asking twice
 * for the same deployment returns the same port rather than burning a new one.
 */
type PortReservationRequest = {
  identity: ReleaseObservationIdentity;
  variable: string;
  exclusive?: boolean;
  range?: { from: number; to: number };
  quarantineMs?: number;
  /** A preview reserves exactly like production and simply expires. */
  profile?: DeploymentProfile;
  ttlMs?: number;
  probe?: (port: number) => Promise<'free' | 'occupied'>;
  now?: () => Date;
};

type ReservationDecision<T> = {
  outcome: T;
  registry: DeploymentReservationRegistry;
};

type PortSearch =
  { port: number; outcome: 'free' | 'not-probed' } | { port: null; occupied: number[] };

/**
 * The first port of the range nobody holds (`nodeTakenPorts`: no reservation, a standby port
 * included, no runtime lease, no external occupant, no quarantine) and, when the request probes,
 * nothing listening on it.
 *
 * The probe decides, it does not merely get written down. Recording `occupied` on a port and
 * handing that port out anyway is how a foreign listener became a started run: the neighbouring
 * `acquireRuntimePortLease` has always skipped an occupied port.
 */
async function firstFreePort(
  range: { from: number; to: number },
  taken: ReadonlySet<number>,
  probe: PortReservationRequest['probe'],
): Promise<PortSearch> {
  const occupied: number[] = [];
  for (let candidate = range.from; candidate <= range.to; candidate += 1) {
    if (taken.has(candidate)) continue;
    if (!probe) return { port: candidate, outcome: 'not-probed' };
    // tolerates: a probe that cannot answer; the port is read as occupied, which only withholds a port and never grants one.
    const probed: 'free' | 'occupied' = await probe(candidate).catch(() => 'occupied');
    if (probed === 'free') return { port: candidate, outcome: probed };
    occupied.push(candidate);
  }
  return { port: null, occupied };
}

function unavailable(
  search: { occupied: number[] },
  range: { from: number; to: number },
): Extract<
  DeploymentReservationOutcome,
  { status: 'port-occupied' | 'range-exhausted' }
> {
  return search.occupied.length > 0
    ? { status: 'port-occupied', ports: search.occupied }
    : { status: 'range-exhausted', range };
}

/** Every port of the registry somebody holds, as `nodeTakenPorts` reads it. */
function takenPorts(
  registry: DeploymentReservationRegistry,
  nowMs: number,
  quarantineMs: number,
): ReadonlySet<number> {
  return new Set(nodeTakenPorts(registry, nowMs, quarantineMs).keys());
}

export type StandbyReservationOutcome =
  | { status: 'reserved'; standby: DeploymentReservation }
  | Exclude<DeploymentReservationOutcome, { status: 'reserved' }>
  | { status: 'refused'; reason: 'standby-key-declared'; detail: string };

/**
 * The standby port of a reservation whose role the node serves through its traffic switch: a
 * second port from the same range, beside the one the reservation holds however it was placed
 * (issued, imported or fixed by the passport), filed as a reservation of its own under the role's
 * standby key (`standby-reservation.ts`). A role that has one keeps it, renewed with the role's
 * time to live.
 *
 * `declared` is every port name the deployment declares. A name among them that is the standby key
 * is not this writer's, whatever the registry holds under it: a release before DevKit 0.310.0 could
 * declare it, and the port it holds is the port a role of that release listens on. That is refused
 * by name rather than taken as the standby port.
 */
export async function decideStandbyPort(
  input: Pick<
    PortReservationRequest,
    'identity' | 'variable' | 'range' | 'quarantineMs' | 'probe' | 'now'
  > & { declared: readonly string[] },
  registry: DeploymentReservationRegistry,
): Promise<ReservationDecision<StandbyReservationOutcome>> {
  const key = canonicalJson(input.identity);
  const own = (variable: string) =>
    registry.reservations.find(
      (entry) => canonicalJson(entry.identity) === key && entry.variable === variable,
    );
  const role = own(input.variable);
  if (!role)
    throw new Error(
      `deployment-standby-without-reservation: ${input.variable} holds no port to stand beside`,
    );
  const standbyKey = standbyReservationKey(input.variable);
  if (input.declared.includes(standbyKey))
    return {
      registry,
      outcome: {
        status: 'refused',
        reason: 'standby-key-declared',
        detail: `${standbyKey} is declared by this deployment as a port of its own, and the node files the standby port of ${input.variable} under that name; rename the port or its target, because names under devkit-standby are the node's`,
      },
    };
  const existing = own(standbyKey);
  if (existing) {
    if (existing.profile === role.profile && existing.expiresAt === role.expiresAt)
      return { registry, outcome: { status: 'reserved', standby: existing } };
    const renewed = DeploymentReservationSchema.parse({
      ...existing,
      profile: role.profile,
      expiresAt: role.expiresAt,
    });
    return {
      outcome: { status: 'reserved', standby: renewed },
      registry: DeploymentReservationRegistrySchema.parse({
        ...registry,
        revision: registry.revision + 1,
        reservations: registry.reservations.map((entry) =>
          entry === existing ? renewed : entry,
        ),
      }),
    };
  }
  const range = input.range ?? registry.range;
  const now = (input.now ?? (() => new Date()))();
  const search = await firstFreePort(
    range,
    takenPorts(registry, now.getTime(), input.quarantineMs ?? registry.quarantineMs),
    input.probe,
  );
  if (search.port === null) return { registry, outcome: unavailable(search, range) };
  /* The standby port belongs to the role: it expires, is released and is quarantined with it. */
  const standby = DeploymentReservationSchema.parse({
    identity: role.identity,
    variable: standbyKey,
    port: search.port,
    assignedAt: now.toISOString(),
    probe: { outcome: search.outcome, observedAt: now.toISOString() },
    profile: role.profile,
    expiresAt: role.expiresAt,
  });
  return {
    outcome: { status: 'reserved', standby },
    registry: DeploymentReservationRegistrySchema.parse({
      ...registry,
      revision: registry.revision + 1,
      reservations: [...registry.reservations, standby].sort(
        (left, right) => left.port - right.port,
      ),
    }),
  };
}

export async function decideDeploymentPort(
  input: PortReservationRequest,
  registry: DeploymentReservationRegistry,
): Promise<ReservationDecision<DeploymentReservationOutcome>> {
  const now = input.now ?? (() => new Date());
  const range = input.range ?? registry.range;
  const key = canonicalJson(input.identity);
  const quarantineMs = input.quarantineMs ?? registry.quarantineMs;
  const nowMs = now().getTime();
  const quarantined = activePortQuarantines(registry, nowMs, quarantineMs).map(
    ({ port, releasedAt }) => ({ port, releasedAt }),
  );
  const taken = takenPorts(registry, nowMs, quarantineMs);
  const existing = registry.reservations.find(
    (entry) => canonicalJson(entry.identity) === key && entry.variable === input.variable,
  );
  if (existing) {
    let reservation = existing;
    /*
     * A preview's time to live runs from its latest deployment, not its first: the reservation
     * a release reuses is renewed, or a preview redeployed after its first TTL was retired by
     * the cleanup of the very release that had just deployed it.
     */
    if (existing.expiresAt !== null)
      reservation = DeploymentReservationSchema.parse({
        ...reservation,
        expiresAt: new Date(
          nowMs + (input.ttlMs ?? DEFAULT_PREVIEW_TTL_MS),
        ).toISOString(),
      });
    if (reservation === existing)
      return { registry, outcome: { status: 'reserved', reservation: existing } };
    return {
      outcome: { status: 'reserved', reservation },
      registry: DeploymentReservationRegistrySchema.parse({
        ...registry,
        revision: registry.revision + 1,
        reservations: registry.reservations.map((entry) =>
          entry === existing ? reservation : entry,
        ),
      }),
    };
  }
  /*
   * `exclusive` on the placement profile finally means something: a project
   * that declares it wants one deployment per node, so a second one is refused
   * rather than quietly given its own port.
   */
  if (input.exclusive) {
    const holder = registry.reservations.find(
      (entry) =>
        entry.identity.projectId === input.identity.projectId &&
        canonicalJson(entry.identity) !== key,
    );
    if (holder)
      return {
        registry,
        outcome: { status: 'exclusive-conflict', holder: holder.identity },
      };
  }
  const search = await firstFreePort(range, taken, input.probe);
  if (search.port === null) return { registry, outcome: unavailable(search, range) };
  const profile = input.profile ?? 'production';
  const reservation = DeploymentReservationSchema.parse({
    identity: input.identity,
    variable: input.variable,
    port: search.port,
    assignedAt: now().toISOString(),
    probe: { outcome: search.outcome, observedAt: now().toISOString() },
    profile,
    expiresAt:
      profile === 'preview'
        ? new Date(nowMs + (input.ttlMs ?? DEFAULT_PREVIEW_TTL_MS)).toISOString()
        : null,
  });
  return {
    outcome: { status: 'reserved', reservation },
    registry: DeploymentReservationRegistrySchema.parse({
      ...registry,
      revision: registry.revision + 1,
      range,
      reservations: [...registry.reservations, reservation].sort(
        (left, right) => left.port - right.port,
      ),
      quarantined,
    }),
  };
}

type DeploymentReservationImportOutcome =
  | { status: 'imported'; reservation: DeploymentReservation; changed: boolean }
  | {
      status: 'refused';
      reason:
        | 'port-owned-by-another-deployment'
        | 'port-held-by-occupant'
        | 'port-is-a-standby-port'
        | 'variable-conflict';
      detail: string;
    };

/**
 * Record a port a deployment already holds, rather than handing out a new one.
 *
 * The registry is the only authority on ownership, and a node meeting a machine
 * that was running before it arrived has no way to say so: every live placement
 * is unowned, so the allocator is free to hand its port to somebody else. That
 * is the quiet failure this whole file exists to prevent, arriving through the
 * door marked "migration".
 *
 * Import never moves anything. It writes down what is already true, and a
 * second call writes nothing.
 */
export async function importDeploymentReservation(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  variable: string;
  port: number;
  now?: () => Date;
}): Promise<DeploymentReservationImportOutcome> {
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => {
      const registry = await readDeploymentReservations(input.stateRoot);
      const decided = decideDeploymentPortImport(input, registry);
      if (decided.registry !== registry)
        await writeDeploymentReservationRegistryUnderLock(
          input.stateRoot,
          decided.registry,
        );
      return decided.outcome;
    },
  );
}

/** The same ownership decision is used by read-only planning and by the registry writer. */
type PortImportRequest = {
  identity: ReleaseObservationIdentity;
  variable: string;
  port: number;
  now?: () => Date;
};

function describeIdentity(identity: ReleaseObservationIdentity): string {
  return `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
}

function inspectDeploymentReservationImport(
  input: PortImportRequest,
  registry: DeploymentReservationRegistry,
): DeploymentReservationImportOutcome | null {
  const key = canonicalJson(input.identity);
  const now = (input.now ?? (() => new Date()))();
  /*
   * An external occupant holds its port as firmly as a deployment holds one, so it is refused by
   * the occupant's name: the reader of this message needs to know who to talk to. A standby port
   * and another variable of the same deployment are refused too: two roles of one deployment
   * cannot share a port, and a role's candidate listens on its standby port during every release
   * through the switch.
   */
  const holder = deploymentPortInTheWay(
    nodeTakenPorts(registry, now.getTime()),
    input.port,
    input,
  );
  if (holder?.kind === 'occupant')
    return {
      status: 'refused',
      reason: 'port-held-by-occupant',
      detail: `port ${input.port} is held by ${holder.occupant.name}, which was declared on this node as an external occupant`,
    };
  if (holder?.kind === 'standby')
    return {
      status: 'refused',
      reason: 'port-is-a-standby-port',
      detail: `port ${input.port} is the standby port ${holder.reservation.variable} of ${describeIdentity(holder.reservation.identity)}, where its candidate listens during a release through the traffic switch`,
    };
  if (holder) {
    if (canonicalJson(holder.reservation.identity) === key)
      return {
        status: 'refused',
        reason: 'variable-conflict',
        detail: `port ${input.port} is already held by ${holder.reservation.variable} of this deployment`,
      };
    return {
      status: 'refused',
      reason: 'port-owned-by-another-deployment',
      detail: `port ${input.port} is held by ${describeIdentity(holder.reservation.identity)}`,
    };
  }
  const existing = registry.reservations.find(
    (entry) => canonicalJson(entry.identity) === key && entry.variable === input.variable,
  );
  if (existing) {
    if (existing.port === input.port) {
      return { status: 'imported', reservation: existing, changed: false };
    }
    return {
      status: 'refused',
      reason: 'variable-conflict',
      detail: `this deployment already holds ${existing.port} in ${input.variable}; import cannot move a live placement`,
    };
  }
  return null;
}

function decideDeploymentPortImport(
  input: PortImportRequest,
  registry: DeploymentReservationRegistry,
): ReservationDecision<DeploymentReservationImportOutcome> {
  const now = (input.now ?? (() => new Date()))();
  const observed = inspectDeploymentReservationImport(input, registry);
  if (observed) return { registry, outcome: observed };
  const reservation = DeploymentReservationSchema.parse({
    identity: input.identity,
    variable: input.variable,
    port: input.port,
    assignedAt: now.toISOString(),
    /*
     * Imported, not probed: the placement is running, so "occupied" would be
     * the answer and it would mean the opposite of what it usually means here.
     */
    probe: { outcome: 'not-probed', observedAt: now.toISOString() },
  });
  return {
    outcome: { status: 'imported', reservation, changed: true },
    registry: DeploymentReservationRegistrySchema.parse({
      ...registry,
      revision: registry.revision + 1,
      reservations: [...registry.reservations, reservation].sort(
        (left, right) => left.port - right.port,
      ),
    }),
  };
}

/**
 * A deployment the registry does not hold yet, already served on a port, files that port.
 *
 * Ports do not change under a running product: the first release of such a deployment adopts the
 * port its passport site or the node's current route already serves it on, if the port is free or
 * already this deployment's. A port another deployment, an external occupant or a runtime lease
 * holds, or one still in quarantine, is refused by the holder's name; so is a port another variable
 * of this same deployment holds, because two roles on one port is the second one failing to bind.
 * A new port is never issued in its place.
 */
export function decideAdoptedPort(
  input: PortImportRequest,
  registry: DeploymentReservationRegistry,
): ReservationDecision<DeploymentReservationImportOutcome> {
  const { port } = input;
  const now = (input.now ?? (() => new Date()))();
  const lease = registry.runtimeLeases.find((entry) => entry.port === port);
  if (lease)
    return {
      registry,
      outcome: {
        status: 'refused',
        reason: 'port-owned-by-another-deployment',
        detail: `port ${port} is held by the runtime lease ${lease.leaseId} of ${lease.definitionId}`,
      },
    };
  const quarantine = activePortQuarantines(registry, now.getTime()).find(
    (entry) => entry.port === port,
  );
  if (quarantine)
    return {
      registry,
      outcome: {
        status: 'refused',
        reason: 'port-owned-by-another-deployment',
        detail: `port ${port} was released at ${quarantine.releasedAt} and is quarantined until ${quarantine.until}, for whoever was served on it`,
      },
    };
  return decideDeploymentPortImport({ ...input, now: () => now }, registry);
}

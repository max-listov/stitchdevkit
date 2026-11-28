import { canonicalJson } from '../../../src/index.ts';
import type {
  DeploymentProfile,
  ReleaseObservationIdentity,
} from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { DEFAULT_PREVIEW_TTL_MS } from './profile.ts';
import {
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

export async function decideDeploymentPort(
  input: PortReservationRequest,
  registry: DeploymentReservationRegistry,
): Promise<ReservationDecision<DeploymentReservationOutcome>> {
  const now = input.now ?? (() => new Date());
  const range = input.range ?? registry.range;
  const key = canonicalJson(input.identity);
  const existing = registry.reservations.find(
    (entry) => canonicalJson(entry.identity) === key && entry.variable === input.variable,
  );
  if (existing) {
    if (existing.expiresAt === null)
      return { registry, outcome: { status: 'reserved', reservation: existing } };
    /*
     * A preview's time to live runs from its latest deployment, not its first: the reservation
     * a release reuses is renewed, or a preview redeployed after its first TTL was retired by
     * the cleanup of the very release that had just deployed it.
     */
    const renewed = DeploymentReservationSchema.parse({
      ...existing,
      expiresAt: new Date(
        now().getTime() + (input.ttlMs ?? DEFAULT_PREVIEW_TTL_MS),
      ).toISOString(),
    });
    return {
      outcome: { status: 'reserved', reservation: renewed },
      registry: DeploymentReservationRegistrySchema.parse({
        ...registry,
        revision: registry.revision + 1,
        reservations: registry.reservations.map((entry) =>
          entry === existing ? renewed : entry,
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
  const quarantineMs = input.quarantineMs ?? registry.quarantineMs;
  const nowMs = now().getTime();
  const held = new Set([
    ...registry.reservations.map((entry) => entry.port),
    ...registry.runtimeLeases.map((entry) => entry.port),
    /* An external occupant owns its port as firmly as a deployment owns one. */
    ...registry.occupants.map((entry) => entry.port),
  ]);
  const quarantined = activeQuarantine(registry, nowMs, quarantineMs);
  const serving = new Set(quarantined.map((entry) => entry.port));
  /*
   * The probe decides, it does not merely get written down. Recording `occupied`
   * on a port and handing that port out anyway is how a foreign listener became a
   * started run: the neighbouring `acquireRuntimePortLease` has always skipped an
   * occupied port, and this function only differed by forgetting to.
   */
  let port: number | null = null;
  let outcome: 'free' | 'occupied' | 'not-probed' = 'not-probed';
  const occupied: number[] = [];
  for (let candidate = range.from; candidate <= range.to; candidate += 1) {
    if (held.has(candidate) || serving.has(candidate)) continue;
    if (input.probe) {
      // tolerates: a probe that cannot answer; the port is read as occupied, which only withholds a port and never grants one.
      const probed: 'free' | 'occupied' = await input
        .probe(candidate)
        .catch(() => 'occupied');
      if (probed !== 'free') {
        occupied.push(candidate);
        continue;
      }
      outcome = probed;
    }
    port = candidate;
    break;
  }
  if (port === null) {
    return {
      registry,
      outcome:
        occupied.length > 0
          ? { status: 'port-occupied', ports: occupied }
          : { status: 'range-exhausted', range },
    };
  }
  const profile = input.profile ?? 'production';
  const reservation = DeploymentReservationSchema.parse({
    identity: input.identity,
    variable: input.variable,
    port,
    assignedAt: now().toISOString(),
    probe: { outcome, observedAt: now().toISOString() },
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

function activeQuarantine(
  registry: DeploymentReservationRegistry,
  now: number,
  duration = registry.quarantineMs,
) {
  return registry.quarantined.filter(
    (entry) => now - Date.parse(entry.releasedAt) < duration,
  );
}

type DeploymentReservationImportOutcome =
  | { status: 'imported'; reservation: DeploymentReservation; changed: boolean }
  | {
      status: 'refused';
      reason:
        | 'port-owned-by-another-deployment'
        | 'port-held-by-occupant'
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

function inspectDeploymentReservationImport(
  input: PortImportRequest,
  registry: DeploymentReservationRegistry,
): DeploymentReservationImportOutcome | null {
  const key = canonicalJson(input.identity);
  const holder = registry.reservations.find(
    (entry) => entry.port === input.port && canonicalJson(entry.identity) !== key,
  );
  if (holder) {
    return {
      status: 'refused',
      reason: 'port-owned-by-another-deployment',
      detail: `port ${input.port} is held by ${holder.identity.projectId}/${holder.identity.deploymentId}/${holder.identity.environment}`,
    };
  }
  /*
   * An external occupant holds its port as firmly as a deployment holds one, and
   * until now only the allocator knew that: import walked past it, so a product
   * that declared a port somebody else had already been declared on would have had
   * it filed to two owners. Refused by the occupant's name, because the reader of
   * this message needs to know who to talk to.
   */
  const occupant = registry.occupants.find((entry) => entry.port === input.port);
  if (occupant) {
    return {
      status: 'refused',
      reason: 'port-held-by-occupant',
      detail: `port ${input.port} is held by ${occupant.name}, which was declared on this node as an external occupant`,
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

export function decideDeploymentPortImport(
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

/** A new deployment has to acquire the port; a serving import already owns it. */
export function decideInstallationPort(
  input: PortImportRequest,
  registry: DeploymentReservationRegistry,
) {
  const { port, variable } = input;
  const now = (input.now ?? (() => new Date()))();
  const lease = registry.runtimeLeases.find((entry) => entry.port === port);
  if (lease)
    throw new Error(
      `deployment-install-plan-changed: port ${port} is held by a runtime lease`,
    );
  if (activeQuarantine(registry, now.getTime()).some((entry) => entry.port === port))
    throw new Error(`deployment-install-plan-changed: port ${port} is quarantined`);
  const otherVariable = registry.reservations.find(
    (entry) =>
      entry.port === port &&
      entry.variable !== variable &&
      canonicalJson(entry.identity) === canonicalJson(input.identity),
  );
  if (otherVariable)
    throw new Error(
      `deployment-install-plan-changed: port ${port} is already bound to ${otherVariable.variable}`,
    );
  return decideDeploymentPortImport({ ...input, now: () => now }, registry);
}

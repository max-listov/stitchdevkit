import { randomUUID } from 'node:crypto';
import {
  DEFAULT_RESERVATION_RANGE,
  DeploymentReservationRegistrySchema,
  type RuntimePortLeaseOutcome,
  RuntimePortLeaseSchema,
} from '../deployment/reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from '../deployment/reservation-registry.ts';
import { withNodeStateLock } from '../node/state-lock.ts';

export async function acquireRuntimePortLease(input: {
  stateRoot: string;
  operationId: string;
  definitionId: string;
  actionId: string;
  binding: string;
  ttlMs: number;
  requestedPort?: number;
  range?: { from: number; to: number };
  probe?: (port: number) => Promise<'free' | 'occupied'>;
  now?: () => Date;
}): Promise<RuntimePortLeaseOutcome> {
  return withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => {
      const now = input.now ?? (() => new Date());
      const registry = await readDeploymentReservations(
        input.stateRoot,
        input.range ?? DEFAULT_RESERVATION_RANGE,
      );
      const nowMs = now().getTime();
      /* Expiry makes a binding unusable, never free. Only an identity-fenced
       * release may return its port; otherwise an owner restart could create a
       * second listener on a lease whose heartbeat merely paused. */
      const active = registry.runtimeLeases;
      const existing = active.find(
        (lease) =>
          lease.operationId === input.operationId &&
          lease.actionId === input.actionId &&
          lease.binding === input.binding,
      );
      if (existing) return { status: 'leased', lease: existing };
      const range = input.range ?? registry.range;
      const held = new Set([
        ...registry.reservations.map((entry) => entry.port),
        ...registry.occupants.map((entry) => entry.port),
        ...active.map((entry) => entry.port),
        ...registry.quarantined
          .filter(
            (entry) =>
              nowMs - new Date(entry.releasedAt).getTime() < registry.quarantineMs,
          )
          .map((entry) => entry.port),
      ]);
      let selected: number | null = null;
      if (input.requestedPort !== undefined) {
        if (held.has(input.requestedPort))
          return { status: 'port-conflict', port: input.requestedPort };
        // tolerates: a probe that cannot answer; the port is read as occupied, which only withholds a port and never grants one.
        if (
          input.probe &&
          (await input.probe(input.requestedPort).catch(() => 'occupied')) !== 'free'
        )
          return { status: 'port-conflict', port: input.requestedPort };
        selected = input.requestedPort;
      }
      for (let port = range.from; port <= range.to; port += 1) {
        if (selected !== null) break;
        if (held.has(port)) continue;
        // tolerates: a probe that cannot answer; the port is read as occupied, which only withholds a port and never grants one.
        if (input.probe && (await input.probe(port).catch(() => 'occupied')) !== 'free')
          continue;
        selected = port;
        break;
      }
      if (selected === null) return { status: 'range-exhausted', range };
      const lease = RuntimePortLeaseSchema.parse({
        leaseId: randomUUID(),
        operationId: input.operationId,
        definitionId: input.definitionId,
        actionId: input.actionId,
        binding: input.binding,
        port: selected,
        acquiredAt: now().toISOString(),
        expiresAt: new Date(nowMs + input.ttlMs).toISOString(),
      });
      await writeDeploymentReservationRegistryUnderLock(
        input.stateRoot,
        DeploymentReservationRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          runtimeLeases: [...active, lease],
        }),
      );
      return { status: 'leased', lease };
    },
  );
}

export async function renewRuntimePortLease(input: {
  stateRoot: string;
  leaseId: string;
  operationId: string;
  ttlMs: number;
  now?: () => Date;
}): Promise<'renewed' | 'not-found' | 'operation-mismatch'> {
  return withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => {
      const registry = await readDeploymentReservations(input.stateRoot);
      const lease = registry.runtimeLeases.find(
        (entry) => entry.leaseId === input.leaseId,
      );
      if (!lease) return 'not-found';
      if (lease.operationId !== input.operationId) return 'operation-mismatch';
      const now = input.now ?? (() => new Date());
      const renewed = RuntimePortLeaseSchema.parse({
        ...lease,
        expiresAt: new Date(now().getTime() + input.ttlMs).toISOString(),
      });
      await writeDeploymentReservationRegistryUnderLock(
        input.stateRoot,
        DeploymentReservationRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          runtimeLeases: registry.runtimeLeases.map((entry) =>
            entry.leaseId === lease.leaseId ? renewed : entry,
          ),
        }),
      );
      return 'renewed';
    },
  );
}

export async function releaseRuntimePortLease(input: {
  stateRoot: string;
  leaseId: string;
  operationId: string;
  now?: () => Date;
}): Promise<'released' | 'not-found' | 'operation-mismatch'> {
  return withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => {
      const registry = await readDeploymentReservations(input.stateRoot);
      const lease = registry.runtimeLeases.find(
        (entry) => entry.leaseId === input.leaseId,
      );
      if (!lease) return 'not-found';
      if (lease.operationId !== input.operationId) return 'operation-mismatch';
      const releasedAt = (input.now ?? (() => new Date()))().toISOString();
      await writeDeploymentReservationRegistryUnderLock(
        input.stateRoot,
        DeploymentReservationRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          runtimeLeases: registry.runtimeLeases.filter(
            (entry) => entry.leaseId !== input.leaseId,
          ),
          quarantined: [...registry.quarantined, { port: lease.port, releasedAt }],
        }),
      );
      return 'released';
    },
  );
}

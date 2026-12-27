import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  type DeploymentReservationRegistry,
  DeploymentReservationRegistrySchema,
} from './reservation-contract.ts';
import {
  type DeploymentReservationRecoveryReceipt,
  DeploymentReservationRecoveryReceiptSchema,
  type DeploymentReservationRecoveryRequest,
} from './reservation-recovery-contract.ts';
import type { readReservationRecoverySource } from './reservation-recovery-source.ts';
import { nodeTakenPorts } from './taken-ports.ts';

export function buildReservationCorrection(input: {
  registry: DeploymentReservationRegistry;
  source: Awaited<ReturnType<typeof readReservationRecoverySource>>;
  request: DeploymentReservationRecoveryRequest;
  digest: string;
  committedAt?: string;
}) {
  const { registry, source, request } = input;
  if (registry.revision !== request.expectedRevision)
    throw new Error('reservation-recovery-stale-registry: revision differs');
  if (input.digest !== request.expectedDigest)
    throw new Error('reservation-recovery-stale-registry: digest differs');
  const key = canonicalJson(source.identity);
  const changes: DeploymentReservationRecoveryReceipt['changes'] = [];
  const taken = nodeTakenPorts(registry, Date.now());
  const seenPorts = new Set<number>();
  const seenNames = new Set<string>();
  for (const reservation of registry.reservations) {
    const name = `${canonicalJson(reservation.identity)}:${reservation.variable}`;
    if (seenPorts.has(reservation.port) || seenNames.has(name))
      throw new Error('reservation-recovery-ambiguous-ownership');
    seenPorts.add(reservation.port);
    seenNames.add(name);
  }
  for (const [variable, to] of source.ports) {
    const owned = registry.reservations.find(
      (entry) => canonicalJson(entry.identity) === key && entry.variable === variable,
    );
    if (!owned) throw new Error(`reservation-recovery-reservation-missing: ${variable}`);
    if (owned.port === to) continue;
    if (
      owned.profile !== 'production' ||
      owned.expiresAt !== null ||
      owned.probe.outcome !== 'not-probed' ||
      owned.port < registry.range.from ||
      owned.port > registry.range.to
    )
      throw new Error(`reservation-recovery-not-an-allocated-placement: ${variable}`);
    /*
     * Anybody but the reservation itself on either port, a standby port included, stands in the
     * way; a quarantine only on the port it moves to.
     */
    const inTheWay = (port: number) =>
      (taken.get(port) ?? []).some((holder) =>
        holder.kind === 'reservation'
          ? holder.reservation !== owned
          : holder.kind !== 'quarantine' || port === to,
      );
    if (inTheWay(owned.port) || inTheWay(to))
      throw new Error(`reservation-recovery-port-owned: ${variable}`);
    changes.push({ variable, from: owned.port, to });
  }
  if (changes.length === 0) throw new Error('reservation-recovery-no-correction-needed');
  if (new Set([...source.ports.values()]).size !== source.ports.size)
    throw new Error('reservation-recovery-conflicting-declaration');
  const committedAt = input.committedAt ?? new Date().toISOString();
  const body = {
    schema: 'deployment-reservation-recovery/v1',
    request,
    identity: source.identity,
    runtimeRoot: source.runtimeRoot,
    repositoryId: source.repositoryId,
    declarationDigest: source.declarationDigest,
    source: { revision: registry.revision, digest: input.digest },
    targetRevision: registry.revision + 1,
    changes,
    committedAt,
  };
  const receipt = DeploymentReservationRecoveryReceiptSchema.parse({
    ...body,
    digest: canonicalDigest(body),
  });
  const corrected = DeploymentReservationRegistrySchema.parse({
    ...registry,
    revision: receipt.targetRevision,
    reservations: registry.reservations
      .map((entry) => {
        const change =
          canonicalJson(entry.identity) === key
            ? changes.find((item) => item.variable === entry.variable)
            : undefined;
        return change
          ? {
              ...entry,
              port: change.to,
              assignedAt: committedAt,
              probe: { outcome: 'not-probed', observedAt: committedAt },
            }
          : entry;
      })
      .sort((left, right) => left.port - right.port),
    quarantined: [
      ...registry.quarantined,
      ...changes.map((change) => ({ port: change.from, releasedAt: committedAt })),
    ],
  });
  return { receipt, corrected };
}

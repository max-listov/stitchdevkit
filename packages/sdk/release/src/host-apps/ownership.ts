import path from 'node:path';
import { parseJsonOrNull, readdirOrEmpty, readTextOrNull } from '../../../src/index.ts';
import { DEFAULT_QUARANTINE_MS } from '../deployment/reservation-contract.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import { DeploymentRetirementSchema } from '../deployment/retirement.ts';
import type { HostAppsSnapshot } from './contract.ts';

/**
 * What the node owns beside the processes, gathered for a person to read.
 *
 * Each of these facts already existed in its own registry and in nothing anyone
 * runs. A retired deployment simply vanished from the snapshot, so "removed on
 * purpose" and "never existed" looked the same; a quarantined port looked free;
 * a certificate three days from expiry looked like one good for a year. The
 * registries were right and unreadable, which is the same as being wrong at the
 * moment somebody needs them.
 */
export type HostAppsOwnership = HostAppsSnapshot['ownership'];

const EMPTY: HostAppsOwnership = {
  tombstones: [],
  quarantinedPorts: [],
  certificates: [],
};

export async function readHostAppsOwnership(input: {
  stateRoot: string;
  certificates?: HostAppsOwnership['certificates'];
  quarantineMs?: number;
  now?: () => Date;
}): Promise<HostAppsOwnership> {
  const now = (input.now ?? (() => new Date()))().getTime();
  const tombstones: HostAppsOwnership['tombstones'] = [];
  const retirementRoot = path.join(input.stateRoot, 'retirements');
  /*
   * Only what is not there is "no tombstone". A directory, a record or the reservation
   * registry that cannot be read raises: the quarantine and the retirements are what keeps a
   * port from reading as free, and an empty answer from an unreadable source would say so.
   */
  const entries = await readdirOrEmpty(retirementRoot);
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const raw = await readTextOrNull(path.join(retirementRoot, entry));
    if (raw === null) continue;
    const parsed = DeploymentRetirementSchema.safeParse(parseJsonOrNull(raw));
    /*
     * A damaged record is skipped rather than guessed at. It is not evidence
     * that a deployment was retired, and inventing one would be worse than the gap.
     */
    if (!parsed.success) continue;
    tombstones.push({
      identity: parsed.data.identity,
      reason: parsed.data.reason,
      completedAt: parsed.data.completedAt,
      stoppedAt: parsed.data.stoppedAt,
      releasedPorts: [...parsed.data.releasedPorts],
    });
  }
  tombstones.sort((left, right) =>
    `${left.identity.projectId}/${left.identity.deploymentId}/${left.identity.environment}`.localeCompare(
      `${right.identity.projectId}/${right.identity.deploymentId}/${right.identity.environment}`,
    ),
  );
  const registry = await readDeploymentReservations(input.stateRoot);
  const quarantinedPorts = registry.quarantined
    .map((entry) => ({
      port: entry.port,
      until: new Date(
        new Date(entry.releasedAt).getTime() +
          (input.quarantineMs ?? DEFAULT_QUARANTINE_MS),
      ).toISOString(),
    }))
    .filter((entry) => new Date(entry.until).getTime() > now)
    .sort((left, right) => left.port - right.port);
  return {
    tombstones,
    quarantinedPorts,
    certificates: [...(input.certificates ?? [])].sort((left, right) =>
      left.routeId.localeCompare(right.routeId),
    ),
  };
}

export const EMPTY_HOST_APPS_OWNERSHIP: HostAppsOwnership = EMPTY;

/** The lines a person reads under the process rows. */
export function describeHostAppsOwnership(ownership: HostAppsOwnership): string[] {
  const lines: string[] = [];
  for (const tombstone of ownership.tombstones) {
    const who = `${tombstone.identity.projectId}/${tombstone.identity.deploymentId}/${tombstone.identity.environment}`;
    lines.push(
      tombstone.stoppedAt === null
        ? `retired ${who}: ${tombstone.reason}${
            tombstone.releasedPorts.length > 0
              ? ` (released ${tombstone.releasedPorts.join(', ')})`
              : ''
          }`
        : `retiring ${who}: stopped at ${tombstone.stoppedAt} — call retirement again`,
    );
  }
  for (const port of ownership.quarantinedPorts) {
    lines.push(`port ${port.port} quarantined until ${port.until}`);
  }
  for (const certificate of ownership.certificates) {
    if (certificate.state === 'valid' || certificate.state === 'not-required') continue;
    lines.push(
      `certificate ${certificate.routeId}: ${certificate.state}${
        certificate.daysRemaining === null ? '' : ` (${certificate.daysRemaining}d)`
      }`,
    );
  }
  return lines;
}

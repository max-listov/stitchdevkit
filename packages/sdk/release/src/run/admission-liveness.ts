import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  admissionProcessIsHeld,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import {
  type RunAdmission,
  type RunAdmissionRegistry,
  writeRunAdmissions,
} from './admission-registry.ts';
import { type RunScopeStop, stopRunEnvelopeScope } from './envelope-stop.ts';
import { probeRunHolderLease, removeRunHolderLease } from './queue-lease.ts';
import {
  readRunPlaceRecord,
  removeRunLauncherRecord,
  removeRunPlaceRecord,
} from './run-place-record.ts';
import { RunWorkloadError } from './workload/errors.ts';
import { closeRunWorkloadScope } from './workload/scope.ts';

/**
 * Places held by processes that are still there to give them back.
 *
 * Liveness decides, not age — the same rule the scratch sweep follows, and for
 * the same reason: a run that legitimately takes an hour must not be counted
 * out from under itself, and a run killed with SIGKILL reaches no handler and
 * gives nothing back on its own.
 */
export type StopRunPlaceScope = (scope: {
  unit: string;
  manager: 'user' | 'system';
}) => Promise<RunScopeStop>;

export function admissionProbeKey(
  entry: Pick<RunAdmission, 'admissionId' | 'pid' | 'process'>,
): string {
  return `${entry.admissionId}:${entry.pid}:${entry.process.startId}`;
}

export async function livingAdmissions(
  registry: RunAdmissionRegistry,
  probe: ProcessInstanceProbe,
  stateRoot: string,
  options: {
    liveScopes?: readonly string[];
    stopRunPlaceScope?: StopRunPlaceScope;
    preProbed?: ReadonlyMap<string, boolean>;
  } = {},
): Promise<{ held: RunAdmission[]; reclaimedScopes: Set<string> }> {
  const held: RunAdmission[] = [];
  const reclaimedScopes = new Set<string>();
  const ownerStates = await Promise.all(
    registry.admissions.map(async (entry) => {
      const leaseState = await probeRunHolderLease(stateRoot, entry.admissionId);
      if (leaseState === 'released') return false;
      if (leaseState === 'held' && probe.probeOwner === undefined) return true;
      const cached = options.preProbed?.get(admissionProbeKey(entry));
      if (cached !== undefined) return cached;
      return admissionProcessIsHeld(entry, probe);
    }),
  );
  for (let index = 0; index < registry.admissions.length; index += 1) {
    const entry = registry.admissions[index];
    if (!entry) continue;
    const ownerHeld = ownerStates[index] === true;
    if (!entry.workload) {
      if (entry.disk || entry.cache)
        throw new RunWorkloadError(
          'run-admission-lifetime-unverifiable',
          'resource lease lacks a scope',
        );
      if (ownerHeld) held.push(entry);
      else {
        // tolerates: a missing or damaged sidecar cannot prevent reclaiming a dead owner entry; liveScopes still fails closed if a scope remains.
        const place = await readRunPlaceRecord(stateRoot, entry.admissionId).catch(
          () => null,
        );
        const shouldStop =
          place !== null &&
          (options.stopRunPlaceScope !== undefined ||
            (process.platform === 'linux' &&
              options.liveScopes !== undefined &&
              options.liveScopes.includes(place.unit)));
        if (place !== null && shouldStop) {
          const stop = options.stopRunPlaceScope ?? stopRunEnvelopeScope;
          const stopped = await stop({ unit: place.unit, manager: place.manager }).catch(
            // tolerates: an unstoppable orphan scope remains in liveScopes so admission still fails closed.
            (cause: unknown): RunScopeStop => ({
              status: 'unstoppable',
              unit: place.unit,
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
          );
          if (stopped.status !== 'unstoppable') reclaimedScopes.add(place.unit);
        }
        await removeRunPlaceRecord(stateRoot, entry.admissionId);
        await removeRunLauncherRecord(stateRoot, entry.admissionId);
        await removeRunHolderLease(stateRoot, entry.admissionId);
      }
      continue;
    }
    if (ownerHeld && entry.workload.phase !== 'closing') {
      held.push(entry);
      continue;
    }
    entry.workload.phase = 'closing';
    await writeRunAdmissions(stateRoot, registry.admissions);
    await closeRunWorkloadScope(entry.workload);
    await rm(path.join(stateRoot, 'workloads', entry.admissionId), {
      recursive: true,
      force: true,
    });
    await removeRunPlaceRecord(stateRoot, entry.admissionId);
    await removeRunLauncherRecord(stateRoot, entry.admissionId);
    await removeRunHolderLease(stateRoot, entry.admissionId);
  }
  return { held, reclaimedScopes };
}

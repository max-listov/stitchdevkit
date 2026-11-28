import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { probeProcessOwner } from 'stitchkit/process';
import { isMissing } from '../../../../src/fs-presence.ts';
import { readDeploymentReservations } from '../../deployment/reservation-registry.ts';
import {
  type RuntimeOperation,
  RuntimeOperationSchema,
} from '../operation/operation-store.ts';
import { renewRuntimePortLease } from '../port-lease.ts';
import type { RuntimeAdapterObservation } from './drivers.ts';
import {
  type LinuxProcessConfig,
  type ProcessTarget,
  processStillMatches,
  targetIdentity,
} from './linux-process-support.ts';

export const DEFAULT_LEASE_TTL_MS = 3 * 60 * 60 * 1_000;

/** The leases of one running action live as long as somebody observes it. */
async function renewOperationLeases(
  config: LinuxProcessConfig,
  operationId: string,
  actionId: string,
) {
  const registry = await readDeploymentReservations(config.stateRoot);
  await Promise.all(
    registry.runtimeLeases
      .filter((lease) => lease.operationId === operationId && lease.actionId === actionId)
      .map((lease) =>
        renewRuntimePortLease({
          stateRoot: config.stateRoot,
          leaseId: lease.leaseId,
          operationId,
          ttlMs: config.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
        }),
      ),
  );
}

/** The operation records on disk, newest first; none at all is `[]`, not an error. */
async function readOperations(config: LinuxProcessConfig): Promise<RuntimeOperation[]> {
  const root = path.join(config.stateRoot, 'runtime-owner', 'operations');
  const names = await readdir(root).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  if (names.length === 0) return [];
  const boundary = await createManagedFileBoundary({
    root: config.stateRoot,
    maxReadBytes: 8 * 1_048_576,
  });
  const operations = await Promise.all(
    names
      .filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
      .map(async (name) => {
        const file = await boundary.read(`runtime-owner/operations/${name}`, {
          rejectSymlinks: true,
          singleLink: true,
          stable: true,
        });
        return RuntimeOperationSchema.parse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)),
        );
      }),
  );
  return operations.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/** Whether the process this node started for the target is still the one it started. */
export async function observeProcess(
  config: LinuxProcessConfig,
  target: ProcessTarget,
): Promise<RuntimeAdapterObservation> {
  let operations: RuntimeOperation[];
  try {
    operations = await readOperations(config);
  } catch (error) {
    return {
      status: 'unknown',
      identity: null,
      reason: `runtime-operation-inventory-unavailable: ${String(error)}`,
    };
  }
  const expected = targetIdentity(target);
  for (const operation of operations) {
    const phase = operation.phases.find(
      (entry) => entry.identity?.targetIdentity === expected,
    );
    if (!phase?.identity) continue;
    const [pid, processGroupId, ...birthParts] = phase.identity.startToken.split(':');
    const birth = birthParts.join(':');
    const ownership = await probeProcessOwner(
      Number(pid),
      phase.identity.processInstance ?? null,
    );
    if (ownership.liveness === 'gone') return { status: 'stopped', identity: null };
    if (ownership.identity !== 'matched' || ownership.liveness !== 'alive')
      return {
        status: 'unknown',
        identity: null,
        reason: `runtime-process-owner-unavailable: ${ownership.identity}/${ownership.liveness}`,
      };
    if (
      !(await processStillMatches({
        pid: Number(pid),
        processGroupId: Number(processGroupId),
        birth,
      }))
    )
      return {
        status: 'unknown',
        identity: null,
        reason: 'runtime-process-group-identity-mismatch',
      };
    await renewOperationLeases(config, operation.operationId, phase.actionId);
    return { status: 'running', identity: { ...phase.identity, startedAt: null } };
  }
  return { status: 'stopped', identity: null };
}

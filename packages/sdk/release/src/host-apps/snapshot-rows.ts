import path from 'node:path';
import type { readManagedApplicationRuntimeProjection } from '../managed-application/managed-application-runtime-preset.ts';
import type { ActiveRuntimeManifestInventoryReadResult } from '../read-only/active-runtime-manifest-inventory.ts';
import type { processBindingForTarget } from './binding-projection.ts';
import type { HostAppRow, HostAppsCatalog } from './contract.ts';
import type { HostAppsSystemdObservation } from './driver-contract.ts';
import type { HostAppProcessInstance } from './process-instance.ts';
import {
  type createHostAppsCpuSampler,
  evidence,
  incidentOf,
  selector,
  stateOf,
  valueEvidence,
} from './row-projection.ts';
import { systemdManagedPolicyMatches } from './systemd-observation.ts';

type ActiveInventory = Extract<
  ActiveRuntimeManifestInventoryReadResult,
  { status: 'ok' }
>;
export type ActiveDeployment = ActiveInventory['deployments'][number];
type RuntimeTarget = ActiveDeployment['manifest']['targets'][number];
type SystemdTarget = Extract<RuntimeTarget, { kind: 'systemd' }>;
/** A systemd target the operator contract covers: the only kind this node restarts and measures. */
export type OperatorTarget = SystemdTarget & {
  operator: NonNullable<SystemdTarget['operator']>;
};
export type CatalogDeployment = HostAppsCatalog['deployments'][number];
type DeclaredBinding = ReturnType<typeof processBindingForTarget>;
type ApplicationProjection = Awaited<
  ReturnType<typeof readManagedApplicationRuntimeProjection>
>;
type CpuReading = ReturnType<ReturnType<typeof createHostAppsCpuSampler>['cpuPercent']>;

/** The activation set an active manifest carries, as a row states it. */
function activationSetOf(active: ActiveDeployment): HostAppRow['activationSet'] {
  return active.activationSet
    ? {
        schema: active.activationSet.schema,
        logicalReleaseSha: active.activationSet.logicalReleaseSha,
        digest: active.activationSet.digest,
      }
    : null;
}

/** What the cgroup says of a unit, as one row states it with the evidence of each figure. */
export function cgroupFields(input: {
  observation: HostAppsSystemdObservation;
  cpu: CpuReading;
  capturedAt: string;
}) {
  const { observation, cpu, capturedAt } = input;
  return {
    cpuUsageNSec:
      observation.cpuUsageNSec !== null &&
      observation.cpuUsageNSec <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(observation.cpuUsageNSec)
        : null,
    cpuUsageNSecExact: observation.cpuUsageNSec?.toString() ?? null,
    cpuPercent: cpu.value,
    memoryCurrentBytes: observation.memoryCurrentBytes,
    memoryPeakBytes: observation.memoryPeakBytes,
    memoryHighBytes: observation.memoryHighBytes,
    memoryLimitBytes: observation.memoryLimitBytes,
    tasksCurrent: observation.tasksCurrent,
    metricEvidence: {
      cpuUsageNSec: evidence(
        observation.cpuUsageNSec === null ? 'unavailable' : 'measured',
        'systemd-cgroup',
        capturedAt,
      ),
      cpuPercent: cpu.evidence,
      memoryCurrentBytes: valueEvidence(
        observation.memoryCurrentBytes,
        'systemd-cgroup',
        capturedAt,
      ),
      memoryPeakBytes: valueEvidence(
        observation.memoryPeakBytes,
        'systemd-cgroup',
        capturedAt,
      ),
      memoryHighBytes: valueEvidence(
        observation.memoryHighBytes,
        'systemd-cgroup',
        capturedAt,
      ),
      memoryLimitBytes: valueEvidence(
        observation.memoryLimitBytes,
        'systemd-cgroup',
        capturedAt,
      ),
      tasksCurrent: valueEvidence(observation.tasksCurrent, 'systemd-cgroup', capturedAt),
    },
  };
}

/** Whether the unit's cgroup limits are not the budget the manifest declares. */
function resourceMismatch(
  observation: HostAppsSystemdObservation,
  target: OperatorTarget,
): boolean {
  return (
    observation.memoryLimitBytes !== target.resourceBudget.memoryMb * 1_048_576 ||
    observation.cpuQuotaPercent !== target.resourceBudget.cpuPercent ||
    (target.operator.boot?.policy !== undefined &&
      !systemdManagedPolicyMatches({
        memoryLimitBytes: target.resourceBudget.memoryMb * 1_048_576,
        memoryHighBytes: observation.memoryHighBytes,
        memorySwapLimitBytes: observation.memorySwapLimitBytes,
        tasksMax: observation.tasksMax,
        oomPolicy: observation.oomPolicy,
        killMode: observation.killMode,
        restart: observation.restart,
        restartDelayMs: observation.restartDelayMs,
        startLimitIntervalMs: observation.startLimitIntervalMs,
        startLimitBurst: observation.startLimitBurst,
        restartSteps: observation.restartSteps,
        restartMaxDelayMs: observation.restartMaxDelayMs,
        policy: target.operator.boot.policy,
      }))
  );
}

/** Expected systemd WorkingDirectory for a target binding, confined to `releaseRoot`. */
function expectedWorkingDirectory(
  releaseRoot: string,
  cwd: string | undefined,
): string | null {
  const normalizedRoot = path.resolve(releaseRoot);
  const relativeCwd = cwd ?? '.';
  if (path.isAbsolute(relativeCwd)) return null;
  const resolved = path.resolve(normalizedRoot, relativeCwd);
  const relative = path.relative(normalizedRoot, resolved);
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return resolved;
}

/** A unit the active manifest declares with an operator contract, as observed. */
export function systemdOperatorRow(input: {
  deployment: CatalogDeployment;
  target: OperatorTarget;
  active: ActiveDeployment;
  declaredBinding: DeclaredBinding;
  observation: HostAppsSystemdObservation;
  cpu: CpuReading;
  uptimeMs: number | null;
  application: ApplicationProjection | undefined;
  capturedAt: string;
}): HostAppRow {
  const { deployment, target, active, declaredBinding, observation, capturedAt } = input;
  const identity = { ...deployment.identity, targetId: target.id };
  const expectedCwd =
    declaredBinding === null
      ? null
      : expectedWorkingDirectory(declaredBinding.releaseRoot, target.operator.boot?.cwd);
  const bindingDrift =
    declaredBinding !== null &&
    (expectedCwd === null || observation.workingDirectory !== expectedCwd);
  const mismatch = resourceMismatch(observation, target);
  return {
    identity,
    management: 'release',
    selector: selector(identity),
    alias: target.operator.app,
    process: target.operator.process ?? target.id,
    state:
      stateOf(observation) === 'running' && (mismatch || bindingDrift)
        ? 'degraded'
        : stateOf(observation),
    incident: bindingDrift
      ? 'process-binding-drift'
      : mismatch
        ? 'resource-policy-mismatch'
        : incidentOf(observation, target.operator.boot?.policy),
    releaseSha: active.manifest.releaseSha,
    activeReleaseSha: active.manifest.releaseSha,
    activationSet: activationSetOf(active),
    binding: declaredBinding
      ? { ...declaredBinding, status: bindingDrift ? 'drift' : 'verified' }
      : null,
    unit: target.unit,
    pid: observation.pid,
    ...(observation.invocationId
      ? {
          instance: {
            kind: 'systemd',
            invocationId: observation.invocationId,
            pid: observation.pid,
          } satisfies HostAppProcessInstance,
        }
      : {}),
    uptimeMs: input.uptimeMs,
    restarts: observation.restarts,
    nextRestartDelayMs: observation.nextRestartDelayMs ?? null,
    ...cgroupFields({ observation, cpu: input.cpu, capturedAt }),
    contract: 'operator-v1',
    ...(input.application ? { application: input.application } : {}),
  };
}

/** A unit the node owns that the active manifest no longer names, but which is still running. */
export function ownedUnitRow(input: {
  deployment: CatalogDeployment;
  owned: CatalogDeployment['ownedSystemdTargets'][number];
  active: ActiveDeployment;
  observation: HostAppsSystemdObservation;
  cpu: CpuReading;
  uptimeMs: number | null;
  capturedAt: string;
}): HostAppRow {
  const { deployment, owned, active, observation, capturedAt } = input;
  const identity = { ...deployment.identity, targetId: owned.id };
  return {
    identity,
    management: 'release',
    selector: selector(identity),
    alias: deployment.identity.projectId,
    process: owned.id,
    state: 'unexpected',
    incident: 'owned-unit-not-in-active-manifest',
    releaseSha: active.manifest.releaseSha,
    activeReleaseSha: active.manifest.releaseSha,
    activationSet: activationSetOf(active),
    binding: null,
    unit: owned.unit,
    pid: observation.pid,
    uptimeMs: input.uptimeMs,
    restarts: observation.restarts,
    ...cgroupFields({ observation, cpu: input.cpu, capturedAt }),
    contract: 'unsupported',
  };
}

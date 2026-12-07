import type { readManagedApplicationRuntimeProjection } from '../managed-application/managed-application-runtime-preset.ts';
import type { ActiveRuntimeManifestInventoryReadResult } from '../read-only/active-runtime-manifest-inventory.ts';
import type { processBindingForTarget } from './binding-projection.ts';
import type { HostAppRow, HostAppsCatalog } from './contract.ts';
import type { HostAppsSystemdObservation } from './driver-contract.ts';
import type { projectHostAppsPm2Binding } from './pm2/binding.ts';
import type { HostAppProcessInstance } from './process-instance.ts';
import {
  type createHostAppsCpuSampler,
  evidence,
  incidentOf,
  selector,
  stateOf,
  unsupportedRow,
  valueEvidence,
} from './row-projection.ts';
import { systemdManagedPolicyMatches } from './systemd-observation.ts';

type ActiveInventory = Extract<
  ActiveRuntimeManifestInventoryReadResult,
  { status: 'ok' }
>;
export type ActiveDeployment = ActiveInventory['deployments'][number];
type RuntimeTarget = ActiveDeployment['manifest']['targets'][number];
export type Pm2Target = Extract<RuntimeTarget, { kind: 'pm2' }>;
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

/**
 * A deployment this node hosts but does not supervise. It answers beside the systemd deployments,
 * with its own contract: CPU and memory are what PM2 `monit` measured (`unavailable` when PM2
 * answered without them, never zero), and every proof only a cgroup can give is `unsupported`.
 */
export function pm2Row(input: {
  deployment: CatalogDeployment;
  target: Pm2Target;
  active: ActiveDeployment;
  projection: ReturnType<typeof projectHostAppsPm2Binding>;
  application: ApplicationProjection | undefined;
  capturedAt: string;
}): HostAppRow {
  const { deployment, target, active, projection, application, capturedAt } = input;
  const { observed } = projection;
  const row = unsupportedRow({
    deployment,
    target,
    releaseSha: active.manifest.releaseSha,
    state: projection.state,
    incident: projection.incident,
    capturedAt,
    metricStatus: 'unsupported',
    metricSource: 'pm2-process',
    ...(application ? { application } : {}),
  });
  const cpuPercent = observed.cpuPercent ?? null;
  const memoryCurrentBytes = observed.memoryCurrentBytes ?? null;
  return {
    ...row,
    activeReleaseSha: active.manifest.releaseSha,
    activationSet: activationSetOf(active),
    binding: projection.binding,
    cpuPercent,
    memoryCurrentBytes,
    metricEvidence: {
      ...row.metricEvidence,
      cpuPercent: valueEvidence(cpuPercent, 'pm2-process', capturedAt),
      memoryCurrentBytes: valueEvidence(memoryCurrentBytes, 'pm2-process', capturedAt),
    },
    observation: {
      status: observed.status,
      ...(observed.failure ? { failure: observed.failure } : {}),
    },
    pid: observed.pid,
    ...(observed.instance ? { instance: observed.instance } : {}),
    restarts: observed.restarts,
    uptimeMs: observed.uptimeMs ?? null,
    contract: 'pm2',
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
        policy: target.operator.boot.policy,
      }))
  );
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
  const bindingDrift =
    declaredBinding !== null &&
    observation.workingDirectory !== declaredBinding.releaseRoot;
  const mismatch = resourceMismatch(observation, target);
  return {
    identity,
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

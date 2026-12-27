import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { ProductionRuntimeTarget } from '../contract/runtime-manifest.ts';
import type { SystemdManagedPolicy } from '../contract/systemd-policy.ts';
import {
  systemdUnitAwaitsRestart,
  systemdUnitCrashLoops,
} from '../supervisor/systemd-unit-lifecycle.ts';
import type { readHostAppsCatalog } from './catalog.ts';
import type { HostAppIdentity, HostAppRow, HostMetricEvidence } from './contract.ts';
import type { HostAppsSystemdObservation } from './driver-contract.ts';

export function evidence(
  status: HostMetricEvidence['status'],
  source: HostMetricEvidence['source'],
  capturedAt: string,
  sampleWindowMs: number | null = null,
): HostMetricEvidence {
  return { status, source, capturedAt, sampleWindowMs };
}

export function valueEvidence(
  value: number | null,
  source: HostMetricEvidence['source'],
  capturedAt: string,
): HostMetricEvidence {
  return evidence(value === null ? 'unavailable' : 'measured', source, capturedAt);
}

export function deploymentKey(identity: {
  projectId: string;
  deploymentId: string;
  environment: string;
}): string {
  return `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
}

export function catalogDigest(
  catalog: Awaited<ReturnType<typeof readHostAppsCatalog>>,
): string {
  return canonicalDigest(catalog);
}

export function selector(identity: HostAppIdentity): string {
  return `${deploymentKey(identity)}/${identity.targetId}`;
}

export function stateOf(observation: HostAppsSystemdObservation): HostAppRow['state'] {
  if (observation.loadState === 'not-found') return 'missing';
  if (systemdUnitCrashLoops(observation)) return 'crash-looping';
  if (systemdUnitAwaitsRestart(observation)) return 'failed';
  if (observation.activeState === 'activating') return 'starting';
  if (observation.activeState === 'failed') return 'failed';
  if (observation.activeState === 'active' && observation.subState === 'running') {
    return observation.result === 'success' || observation.result === ''
      ? 'running'
      : 'degraded';
  }
  if (observation.activeState === 'inactive') return 'missing';
  return 'observer-unknown';
}

/**
 * Why it is not running, and whether anything is still trying.
 *
 * Both halves were missing for the case that motivated this. A memory ceiling
 * crossed under `OOMPolicy=stop` is not the ordinary stop the manual's wording
 * suggests: systemd records `Result=oom-kill`, the unit enters `failed`, and a
 * declared `Restart=` does apply — measured on systemd 255, where `on-failure`
 * restarted the unit three times before the rate limit stopped it. So the
 * permanent outage does not come from the OOM policy at all; it comes from the
 * start limit, and when that limit is spent the unit sits in `failed` with
 * nothing left to bring it back.
 *
 * `failed` while a restart is still owed is `activating`/`auto-restart`, never
 * `failed` — so a unit that reports `failed` under a declared restart condition
 * has been given up on, and that is a different sentence from the cause of the
 * last kill. A reader gets both: what killed it, and that nobody is coming.
 */
export function incidentOf(
  observation: HostAppsSystemdObservation,
  policy: SystemdManagedPolicy | undefined,
): string | null {
  const cause =
    observation.result !== 'success' && observation.result !== ''
      ? observation.result
      : null;
  if (systemdUnitAwaitsRestart(observation)) return `${cause ?? 'exited'}/restarting`;
  const abandoned = observation.activeState === 'failed' && policy !== undefined;
  if (!abandoned) return cause;
  return cause === null ? 'not-restarting' : `${cause}/not-restarting`;
}

export function unsupportedRow(input: {
  deployment: {
    identity: HostAppIdentity extends infer _T
      ? Omit<HostAppIdentity, 'targetId'>
      : never;
  };
  target: ProductionRuntimeTarget;
  releaseSha: string;
  state: HostAppRow['state'];
  incident: string;
  capturedAt: string;
  metricStatus: 'unavailable' | 'observer-failed' | 'unsupported';
  metricSource: HostMetricEvidence['source'];
  application?: HostAppRow['application'];
}): HostAppRow {
  const identity = { ...input.deployment.identity, targetId: input.target.id };
  return {
    identity,
    management: 'release',
    selector: selector(identity),
    alias: input.deployment.identity.projectId,
    process: input.target.id,
    state: input.state,
    incident: input.incident,
    releaseSha: input.releaseSha,
    activeReleaseSha: input.releaseSha,
    binding: null,
    unit: input.target.kind === 'systemd' ? input.target.unit : null,
    pid: null,
    uptimeMs: null,
    restarts: null,
    cpuUsageNSec: null,
    cpuUsageNSecExact: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    metricEvidence: {
      cpuUsageNSec: evidence(input.metricStatus, input.metricSource, input.capturedAt),
      cpuPercent: evidence(input.metricStatus, input.metricSource, input.capturedAt),
      memoryCurrentBytes: evidence(
        input.metricStatus,
        input.metricSource,
        input.capturedAt,
      ),
      memoryPeakBytes: evidence(input.metricStatus, input.metricSource, input.capturedAt),
      memoryHighBytes: evidence(input.metricStatus, input.metricSource, input.capturedAt),
      memoryLimitBytes: evidence(
        input.metricStatus,
        input.metricSource,
        input.capturedAt,
      ),
      tasksCurrent: evidence(input.metricStatus, input.metricSource, input.capturedAt),
    },
    contract: 'unsupported',
    ...(input.application ? { application: input.application } : {}),
  };
}

export async function uptimeMs(
  startedAtUsec: number | null,
  readUptime: () => Promise<number>,
): Promise<number | null> {
  if (startedAtUsec === null) return null;
  const bootMs = (await readUptime()) * 1_000;
  return Math.max(0, Math.floor(bootMs - startedAtUsec / 1_000));
}

/** Turns successive systemd CPU counters of each unit into a usage percentage. */
export function createHostAppsCpuSampler(config: {
  nowMs: () => number;
  maxSampleIntervalMs: number;
}) {
  const { nowMs, maxSampleIntervalMs } = config;
  const samples = new Map<
    string,
    {
      pid: number;
      activeEnterTimestampMonotonic: number;
      cpuUsageNSec: bigint;
      capturedAtMs: number;
    }
  >();

  function cpuPercent(
    sampleKey: string,
    observation: HostAppsSystemdObservation,
    capturedAt: string,
  ): { value: number | null; evidence: HostMetricEvidence } {
    const capturedAtMs = nowMs();
    const { pid, activeEnterTimestampMonotonic, cpuUsageNSec } = observation;
    if (
      observation.activeState !== 'active' ||
      observation.subState !== 'running' ||
      pid === null ||
      activeEnterTimestampMonotonic === null ||
      cpuUsageNSec === null
    ) {
      samples.delete(sampleKey);
      return {
        value: null,
        evidence: evidence('unavailable', 'systemd-cgroup', capturedAt),
      };
    }
    const previous = samples.get(sampleKey);
    samples.set(sampleKey, {
      pid,
      activeEnterTimestampMonotonic,
      cpuUsageNSec,
      capturedAtMs,
    });
    if (
      !previous ||
      previous.pid !== pid ||
      previous.activeEnterTimestampMonotonic !== activeEnterTimestampMonotonic ||
      cpuUsageNSec < previous.cpuUsageNSec
    ) {
      return {
        value: null,
        evidence: evidence(previous ? 'reset' : 'warming', 'systemd-cgroup', capturedAt),
      };
    }
    const elapsedMs = capturedAtMs - previous.capturedAtMs;
    if (
      !Number.isFinite(elapsedMs) ||
      elapsedMs <= 0 ||
      elapsedMs > maxSampleIntervalMs
    ) {
      return {
        value: null,
        evidence: evidence(
          elapsedMs > maxSampleIntervalMs ? 'stale' : 'reset',
          'systemd-cgroup',
          capturedAt,
        ),
      };
    }
    const elapsedNSec = BigInt(Math.round(elapsedMs * 1_000_000));
    const milliPercent =
      ((cpuUsageNSec - previous.cpuUsageNSec) * 100_000n) / elapsedNSec;
    if (milliPercent > BigInt(Number.MAX_SAFE_INTEGER)) {
      return {
        value: null,
        evidence: evidence('unavailable', 'systemd-cgroup', capturedAt),
      };
    }
    return {
      value: Number(milliPercent) / 1_000,
      evidence: evidence(
        'measured',
        'systemd-cgroup',
        capturedAt,
        Number(elapsedNSec) / 1_000_000,
      ),
    };
  }

  /** Forgets the units not observed this round, so one that returns starts warming again. */
  function retainOnly(observed: ReadonlySet<string>): void {
    for (const sampleKey of samples.keys()) {
      if (!observed.has(sampleKey)) samples.delete(sampleKey);
    }
  }

  return { cpuPercent, retainOnly };
}

/** The rows a target names: by selector, by alias, or by `alias/process`. */
export function matchingRows(rows: HostAppRow[], target: string): HostAppRow[] {
  return rows.filter(
    (row) =>
      row.selector === target ||
      row.alias === target ||
      `${row.alias}/${row.process}` === target,
  );
}

/**
 * The row of a target that is files: nothing runs, so there is no process to observe, and what
 * there is to say is which release the deployment's link names. That is read, not taken from the
 * manifest: a link moved by hand, or left on the release before by a return, serves another
 * release than the one registered, and the row says so.
 */
export function staticRow(input: {
  deployment: Parameters<typeof unsupportedRow>[0]['deployment'];
  target: ProductionRuntimeTarget;
  /** The release the active manifest registered. */
  releaseSha: string;
  /** The release the link names, `null` when it names none, `undefined` when it cannot be read. */
  served: string | null | undefined;
  capturedAt: string;
  application?: HostAppRow['application'];
}): HostAppRow {
  const { served } = input;
  const row = unsupportedRow({
    deployment: input.deployment,
    target: input.target,
    releaseSha: served ?? input.releaseSha,
    state:
      served === undefined
        ? 'observer-unknown'
        : served === null
          ? 'missing'
          : served === input.releaseSha
            ? 'running'
            : 'degraded',
    incident:
      served === undefined
        ? 'release-link-unreadable'
        : served === null
          ? 'release-link-absent'
          : served === input.releaseSha
            ? ''
            : 'release-link-names-another-release',
    capturedAt: input.capturedAt,
    metricStatus: 'unsupported',
    metricSource: 'none',
    ...(input.application ? { application: input.application } : {}),
  });
  return {
    ...row,
    incident: row.incident === '' ? null : row.incident,
    activeReleaseSha: input.releaseSha,
    contract: 'static',
  };
}

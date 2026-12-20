import type { ManagedLogLifecycleEvidence } from '../contract/managed-log-lifecycle.ts';
import type { SystemdManagedPolicy } from '../contract/systemd-policy.ts';
import type { HostAppsLogEntry, HostAppsLogQueryOptions } from './log-query.ts';
import type { HostAppsReadOptions } from './read-options.ts';

export interface HostAppsSystemdObservation {
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  result: string;
  pid: number | null;
  invocationId?: string;
  restarts: number | null;
  activeEnterTimestampMonotonic: number | null;
  /** Absolute UTC instant when the unit entered its active state (`ActiveEnterTimestamp`). */
  activeEnteredAt?: string | null;
  cpuUsageNSec: bigint | null;
  /** Cgroup I/O bytes read (`IOReadBytes`), or `null` when IOAccounting is unavailable. */
  ioReadBytes?: bigint | null;
  /** Cgroup I/O bytes written (`IOWriteBytes`), or `null` when IOAccounting is unavailable. */
  ioWriteBytes?: bigint | null;
  /** Primary executable path from `ExecStart`, when declared by systemd. */
  execStartPath?: string | null;
  memoryCurrentBytes: number | null;
  memoryPeakBytes: number | null;
  memoryHighBytes: number | null;
  memoryLimitBytes: number | null;
  memorySwapLimitBytes?: number | null;
  cpuQuotaPercent: number | null;
  tasksCurrent: number | null;
  tasksMax?: number | null;
  oomPolicy?: string;
  killMode?: string;
  restart?: string;
  workingDirectory?: string | null;
  restartDelayMs?: number | null;
  /**
   * The delay before the next automatic restart (`RestartUSecNext`): with a backoff it grows with
   * every restart, so it says how slowly a failing unit is being retried right now.
   */
  nextRestartDelayMs?: number | null;
  /** `RestartSteps`; 0 means the delay does not grow. */
  restartSteps?: number | null;
  /** `RestartMaxDelayUSec`, the longest the delay grows to; null when unbounded. */
  restartMaxDelayMs?: number | null;
  startLimitIntervalMs?: number | null;
  startLimitBurst?: number | null;
  /** Unit enablement state from systemd (`UnitFileState`, e.g. `enabled`, `disabled`, `static`). */
  unitFileState?: string;
}

/** A scheduled role's timer: whether systemd holds it armed, and when it elapses next. */
export interface HostAppsTimerObservation {
  timer: string;
  loadState: string;
  activeState: string;
  /** `NextElapseUSecRealtime`, microseconds since the epoch: a calendar timer's next instant. */
  nextElapseRealtimeUsec: number | null;
  /** `NextElapseUSecMonotonic`, microseconds since boot: an interval timer's next instant. */
  nextElapseMonotonicUsec: number | null;
}

export interface HostAppsDriver {
  /** Absent on a driver that knows no timers: a scheduled role reads `observer-unknown` there. */
  observeTimer?(
    timer: string,
    options?: HostAppsReadOptions,
  ): Promise<HostAppsTimerObservation>;
  observe(
    unit: string,
    options?: HostAppsReadOptions,
  ): Promise<HostAppsSystemdObservation>;
  observeMany?(
    units: readonly string[],
    options?: HostAppsReadOptions,
  ): Promise<ReadonlyMap<string, HostAppsSystemdObservation>>;
  restart(unit: string, options?: HostAppsReadOptions): Promise<void>;
  /** Stop one systemd unit cleanly (`systemctl stop -- <unit>`). */
  stop?(unit: string, options?: HostAppsReadOptions): Promise<void>;
  journal(
    unit: string,
    lines: number,
    cursor?: string,
    namespace?: string,
    options?: HostAppsLogQueryOptions,
  ): Promise<
    | {
        status: 'ok';
        lines: string[];
        entries?: HostAppsLogEntry[];
        cursor: string | null;
      }
    | { status: 'gap' }
    | { status: 'unavailable' }
  >;
  proveBoot(input: {
    unit: string;
    unitFragmentSha256: string;
    executable: string;
    launcherSha256?: string;
    cwd: string;
    environmentFile: string;
    projectEnvironmentFile?: string;
    memoryLimitBytes: number;
    cpuPercent: number;
    stopTimeoutMs: number;
    policy?: SystemdManagedPolicy;
    logLifecycle?: ManagedLogLifecycleEvidence;
  }): Promise<boolean>;
  start(unit: string): Promise<void>;
  probe(
    url: string,
    timeoutMs: number,
    options?: HostAppsReadOptions & { headers?: Readonly<Record<string, string>> },
  ): Promise<boolean>;
}

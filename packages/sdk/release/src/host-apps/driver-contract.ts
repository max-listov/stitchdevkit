import type { ManagedLogLifecycleEvidence } from '../contract/managed-log-lifecycle.ts';
import type { SystemdManagedPolicy } from '../contract/systemd-policy.ts';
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
  cpuUsageNSec: bigint | null;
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
  startLimitIntervalMs?: number | null;
  startLimitBurst?: number | null;
}

export interface HostAppsDriver {
  observe(
    unit: string,
    options?: HostAppsReadOptions,
  ): Promise<HostAppsSystemdObservation>;
  observeMany?(
    units: readonly string[],
    options?: HostAppsReadOptions,
  ): Promise<ReadonlyMap<string, HostAppsSystemdObservation>>;
  restart(unit: string, options?: HostAppsReadOptions): Promise<void>;
  journal(
    unit: string,
    lines: number,
    cursor?: string,
    namespace?: string,
    options?: HostAppsReadOptions,
  ): Promise<
    | { status: 'ok'; lines: string[]; cursor: string }
    | { status: 'gap' }
    | { status: 'unavailable' }
  >;
  proveBoot(input: {
    unit: string;
    unitFragmentSha256: string;
    executable: string;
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
  probe(url: string, timeoutMs: number, options?: HostAppsReadOptions): Promise<boolean>;
}

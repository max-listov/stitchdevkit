import { statfs } from 'node:fs/promises';
import { cpus, loadavg, totalmem } from 'node:os';
import type { HostAppRow } from '../host-apps/contract.ts';
import { DEV_STAND_ZERO_RELEASE_SHA } from '../host-apps/dev-stand-discovery.ts';
import type { HostAppsReadOptions } from '../host-apps/read-options.ts';
import { nodeReadRequest } from '../node/read/read-only-client.ts';
import { callResidentNodeRead } from '../node/resident/node-read-client.ts';
import {
  NODE_SNAPSHOT_READ,
  type NodeSnapshotWriter,
} from '../node/snapshot/contract.ts';
import { measureAvailableMemory } from '../system/cgroup-memory.ts';
import type { AppsResidentCall } from './resident-authority.ts';

export interface AppsHostMetrics {
  readonly memoryUsedBytes: number | null;
  readonly memoryTotalBytes: number | null;
  readonly load1: number | null;
  readonly cpuCount: number | null;
  readonly diskUsedBytes: number | null;
  readonly diskTotalBytes: number | null;
}

export interface AppsRowNodeFact {
  readonly source: string;
  readonly productRelease: string | null;
  readonly releaseSha: string | null;
  readonly runtime: string | null;
  readonly activeEnteredAt: string | null;
  readonly lastDeployAt: string | null;
  readonly lastFailureAt: string | null;
  readonly lastFailureKind: string | null;
  readonly ports: readonly number[];
  readonly routes: readonly string[];
  readonly unitActiveState?: string | null;
  readonly unitSubState?: string | null;
  /** The last start, stop, restart or remove, from the node's control journal. */
  readonly lastControl?: AppsLastControlFact | null;
}

export interface AppsLastControlFact {
  readonly at: string;
  readonly action: string;
  readonly surface: string;
  readonly outcome: string;
  readonly actor: string | null;
  readonly caller: string | null;
}

export interface AppsUnitStateFact {
  readonly activeState: string;
  readonly subState: string;
}

export interface AppsPauseFact {
  readonly reason: string;
  readonly standId: string | null;
  readonly pausedAt: string | null;
}

export interface AppsNodeActivity {
  readonly observedAt: string;
  readonly activeRuns: ReadonlyArray<{
    readonly label: string;
    readonly kind: string;
    readonly startedAt: string;
    readonly memoryBytes: number | null;
    readonly pid: number | null;
  }>;
  readonly queuedRuns: ReadonlyArray<{
    readonly label: string;
    readonly kind: string;
    readonly enqueuedAt: string;
  }>;
  readonly pausedUnits: ReadonlyMap<string, AppsPauseFact>;
  readonly activePublications: ReadonlyArray<{
    readonly id: string;
    readonly projectId: string;
    readonly status: string;
    readonly updatedAt: string | null;
  }>;
  readonly appFacts: ReadonlyMap<string, AppsRowNodeFact>;
  readonly unitStates?: ReadonlyMap<string, AppsUnitStateFact>;
}

const NODE_ACTIVITY_SECTIONS = ['apps', 'releases', 'runs', 'memory', 'stands', 'units'];
const LIVE_PUBLICATION_WINDOW_MS = 30 * 60 * 1_000;

function isLivePublication(
  publication: { readonly status: string; readonly updatedAt: string | null },
  observedAtMs: number,
): boolean {
  if (publication.status === 'running') return true;
  if (publication.status !== 'pending' || !publication.updatedAt) return false;
  const updatedMs = Date.parse(publication.updatedAt);
  if (!Number.isFinite(updatedMs) || !Number.isFinite(observedAtMs)) return false;
  return observedAtMs - updatedMs <= LIVE_PUBLICATION_WINDOW_MS;
}

function formatRuntimeSummary(runtime: {
  readonly interpreter: string | null;
  readonly version: string | null;
}): string | null {
  if (!runtime.interpreter) return null;
  return runtime.version
    ? `${runtime.interpreter} ${runtime.version}`
    : runtime.interpreter;
}

function deploymentIdentityKey(identity: {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly environment: string;
}): string {
  return `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
}

function extractAppsNodeActivity(snapshot: NodeSnapshotWriter): AppsNodeActivity {
  const { sections } = snapshot;
  const deployTimeByKey = new Map<string, string>();
  const activePublications: Array<{
    readonly id: string;
    readonly projectId: string;
    readonly status: string;
    readonly updatedAt: string | null;
  }> = [];

  const observedAtMs = Date.parse(snapshot.observedAt);
  if (sections.releases?.status === 'ok') {
    for (const deployment of sections.releases.data.deployments) {
      const key = deploymentIdentityKey(deployment.identity);
      const activeRetained = deployment.retained.find(
        (entry) =>
          entry.active &&
          (deployment.activeReleaseSha === null ||
            entry.releaseSha === deployment.activeReleaseSha),
      );
      const timestamp = activeRetained?.recordedAt ?? deployment.registeredAt;
      deployTimeByKey.set(key, timestamp);
    }
    for (const publication of sections.releases.data.publications) {
      if (isLivePublication(publication, observedAtMs)) {
        activePublications.push({
          id: publication.id,
          projectId: publication.projectId,
          status: publication.status,
          updatedAt: publication.updatedAt,
        });
      }
    }
  }

  const unitStates = new Map<string, AppsUnitStateFact>();
  if (sections.units?.status === 'ok') {
    for (const unit of sections.units.data.items) {
      unitStates.set(unit.unit, {
        activeState: unit.activeState,
        subState: unit.subState,
      });
    }
  }

  const appFacts = new Map<string, AppsRowNodeFact>();
  if (sections.apps?.status === 'ok') {
    for (const item of sections.apps.data.items) {
      const key = deploymentIdentityKey(item.deployment);
      const lastDeployAt =
        item.source === 'release' ? (deployTimeByKey.get(key) ?? null) : null;
      const unitState = unitStates.get(item.unit);
      appFacts.set(item.selector, {
        source: item.source,
        productRelease: item.productRelease,
        releaseSha: item.releaseSha,
        runtime: formatRuntimeSummary(item.runtime),
        activeEnteredAt: item.activeEnteredAt,
        lastDeployAt,
        lastFailureAt: item.lastFailure?.at ?? null,
        lastFailureKind: item.lastFailure?.kind ?? null,
        ports: item.ports.map((entry) => entry.port),
        routes: item.routes.map((entry) => entry.domain),
        unitActiveState: unitState?.activeState ?? null,
        unitSubState: unitState?.subState ?? null,
        lastControl: item.lastControl
          ? {
              at: item.lastControl.at,
              action: item.lastControl.action,
              surface: item.lastControl.surface,
              outcome: item.lastControl.outcome,
              actor: item.lastControl.actor ?? item.lastControl.actorKind,
              caller: item.lastControl.caller,
            }
          : null,
      });
    }
  }

  const pausedUnits = new Map<string, AppsPauseFact>();
  if (sections.memory?.status === 'ok') {
    for (const pause of sections.memory.data.pauses) {
      if (!pause.active) continue;
      pausedUnits.set(pause.unit, {
        reason: pause.reason,
        standId: pause.standId,
        pausedAt: pause.pausedAt,
      });
    }
  }
  if (sections.stands?.status === 'ok') {
    for (const stand of sections.stands.data.items) {
      if (!stand.paused) continue;
      if (!pausedUnits.has(stand.unit)) {
        pausedUnits.set(stand.unit, {
          reason: stand.pauseReason ?? 'paused',
          standId: stand.standId,
          pausedAt: null,
        });
      }
    }
  }

  const activeRuns =
    sections.runs?.status === 'ok'
      ? sections.runs.data.active.map((run) => ({
          label: run.label,
          kind: run.kind,
          startedAt: run.startedAt,
          memoryBytes: run.usage.memoryCurrentBytes,
          pid: run.pid,
        }))
      : [];

  const queuedRuns =
    sections.runs?.status === 'ok'
      ? sections.runs.data.queued.map((run) => ({
          label: run.label,
          kind: run.kind,
          enqueuedAt: run.enqueuedAt,
        }))
      : [];

  return {
    observedAt: snapshot.observedAt,
    activeRuns,
    queuedRuns,
    pausedUnits,
    activePublications,
    appFacts,
    unitStates,
  };
}

/** Truthful compact release label for table cells; avoids noisy repeated `unbound` text. */
export function formatRowRelease(row: HostAppRow, fact?: AppsRowNodeFact): string {
  if (row.productRelease) return row.productRelease.version;
  if (fact?.productRelease) return fact.productRelease;
  if (row.releaseSha !== DEV_STAND_ZERO_RELEASE_SHA) return row.releaseSha.slice(0, 7);
  if (row.management === 'declared' || fact?.source === 'dev-stand') {
    return row.identity.environment === 'development' ? 'dev' : row.identity.environment;
  }
  if (
    row.management === 'ad-hoc' ||
    fact?.source === 'ad-hoc' ||
    fact?.source === 'quick-run'
  ) {
    return row.identity.environment !== 'local' &&
      row.identity.environment !== 'quick-run'
      ? row.identity.environment
      : 'ad-hoc';
  }
  return '—';
}

/**
 * True only when systemd explicitly reports `active` + `exited` (e.g., `Type=oneshot` with
 * `RemainAfterExit=yes`). Never infers oneshot completion from `pid === null`.
 */
export function isCompletedOneshot(
  row: HostAppRow,
  fact?: AppsRowNodeFact,
  activity?: AppsNodeActivity,
): boolean {
  if (row.state !== 'running') return false;
  const activeState =
    fact?.unitActiveState ??
    (row.unit ? activity?.unitStates?.get(row.unit)?.activeState : undefined);
  const subState =
    fact?.unitSubState ??
    (row.unit ? activity?.unitStates?.get(row.unit)?.subState : undefined);
  return activeState === 'active' && subState === 'exited';
}

/** Whether the node currently has live operational activity worth highlighting above the table. */
export function hasActiveNodeActivity(activity: AppsNodeActivity | undefined): boolean {
  if (!activity) return false;
  return (
    activity.activeRuns.length > 0 ||
    activity.queuedRuns.length > 0 ||
    activity.pausedUnits.size > 0 ||
    activity.activePublications.length > 0
  );
}

/**
 * Read optional live node activity (runs, paused stands, release sources and deploy times)
 * from the resident reader. Never fails the primary inventory view when unavailable.
 */
export async function readAppsNodeActivity(
  call: AppsResidentCall = callResidentNodeRead,
  options: HostAppsReadOptions = {},
): Promise<AppsNodeActivity | undefined> {
  try {
    const response = await call(
      nodeReadRequest({
        operation: NODE_SNAPSHOT_READ,
        sections: NODE_ACTIVITY_SECTIONS,
      }),
      options,
    );
    if (response.status !== 'ok' || response.operation !== NODE_SNAPSHOT_READ)
      return undefined;
    return extractAppsNodeActivity(response.result);
  } catch {
    // tolerates: older or absent resident reader; primary host-apps inventory still renders honestly without enrichment.
    return undefined;
  }
}

/**
 * Measure live host memory, load average and root disk capacity without fabricating zeros
 * when a host metric cannot be read.
 */
export async function readAppsHostMetrics(
  deps: {
    readonly measureAvailable?: () => Promise<number>;
    readonly totalMemory?: () => number;
    readonly readLoad?: () => readonly number[];
    readonly readCpuCount?: () => number;
    readonly readStatfs?: (target: string) => Promise<{
      readonly bsize: bigint;
      readonly blocks: bigint;
      readonly bavail: bigint;
    }>;
  } = {},
): Promise<AppsHostMetrics> {
  const totalRaw = (deps.totalMemory ?? totalmem)();
  const memoryTotalBytes =
    Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : null;
  let memoryUsedBytes: number | null = null;
  if (memoryTotalBytes !== null) {
    try {
      const available = await (deps.measureAvailable ?? measureAvailableMemory)();
      if (Number.isFinite(available) && available >= 0) {
        memoryUsedBytes = Math.max(
          0,
          Math.min(memoryTotalBytes, memoryTotalBytes - available),
        );
      }
    } catch {
      // tolerates: unavailable kernel memory measurement leaves memoryUsedBytes null rather than fabricating zero.
      memoryUsedBytes = null;
    }
  }

  let load1: number | null = null;
  try {
    const first = (deps.readLoad ?? loadavg)()[0];
    if (typeof first === 'number' && Number.isFinite(first) && first >= 0) load1 = first;
  } catch {
    // tolerates: unavailable host load average leaves load1 null rather than fabricating zero.
    load1 = null;
  }

  let cpuCount: number | null = null;
  try {
    const count = (deps.readCpuCount ?? (() => cpus().length))();
    if (Number.isSafeInteger(count) && count > 0) cpuCount = count;
  } catch {
    // tolerates: unavailable CPU count leaves cpuCount null rather than fabricating zero.
    cpuCount = null;
  }

  let diskTotalBytes: number | null = null;
  let diskUsedBytes: number | null = null;
  try {
    const capacity = await (
      deps.readStatfs ?? ((target) => statfs(target, { bigint: true }))
    )('/');
    const total = capacity.blocks * capacity.bsize;
    const avail = capacity.bavail * capacity.bsize;
    if (total > 0n && total <= BigInt(Number.MAX_SAFE_INTEGER)) {
      const used = total > avail ? total - avail : 0n;
      diskTotalBytes = Number(total);
      diskUsedBytes = Number(used);
    }
  } catch {
    // tolerates: unavailable root filesystem stat leaves disk usage null rather than fabricating zero.
    diskTotalBytes = null;
    diskUsedBytes = null;
  }

  return {
    memoryUsedBytes,
    memoryTotalBytes,
    load1,
    cpuCount,
    diskUsedBytes,
    diskTotalBytes,
  };
}

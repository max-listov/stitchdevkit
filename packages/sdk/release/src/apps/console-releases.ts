import { createPathWatch } from '../../../src/path-watch.ts';
import { isUnknownEnumValue } from '../contract/node-contract-shape.ts';
import { actorName } from '../node/history-table.ts';
import {
  MAX_RELEASE_PAGE,
  NodeReleaseHistoryPageSchema,
  type NodeReleaseOutcome,
  type NodeReleaseSummary,
} from '../release-history/contract.ts';
import { readNodeReleases, releaseHistoryRoot } from '../release-history/read.ts';
import { releaseHistoryFile } from '../release-history/store.ts';

export interface AppsReleaseStageTiming {
  readonly stage: string;
  readonly durationMs: number | null;
  readonly state?: string;
}

export interface AppsReleaseEntry {
  readonly id: string;
  readonly projectId: string;
  readonly environment: string;
  readonly nodeId: string;
  readonly version: string | null;
  readonly previousVersion: string | null;
  readonly sha: string | null;
  readonly status: 'verified' | 'failed' | 'running' | 'abandoned' | 'other';
  readonly stage: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly stages: readonly AppsReleaseStageTiming[];
  readonly actorLabel: string | null;
  /** What the machine that launched it says; the record of `nodeId` itself is shown instead when it is there. */
  readonly copy?: true;
}

/** Says that the history of this machine changed, until what it answers is called. */
export type WatchLocalReleases = (changed: () => void) => Promise<() => void>;

export const watchLocalReleases: WatchLocalReleases = async (changed) => {
  const watch = createPathWatch(changed);
  await watch.update([{ path: releaseHistoryFile(releaseHistoryRoot()) }]);
  return watch.close;
};

export interface AppsReleaseTrend {
  readonly sampleCount: number;
  readonly sparkline: string;
  readonly minMs: number | null;
  readonly avgMs: number | null;
  readonly maxMs: number | null;
  readonly comparison: {
    readonly label: string;
    readonly recentAvgMs: number;
    readonly priorAvgMs: number;
    readonly deltaPercent: number;
    readonly direction: 'slower' | 'faster' | 'steady';
  } | null;
}

const SPARKLINE_BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const MAX_SPARKLINE_SAMPLES = 16;

const STATUS_OF: Readonly<Record<NodeReleaseOutcome, AppsReleaseEntry['status']>> = {
  'not-launched': 'running',
  running: 'running',
  unknown: 'other',
  verified: 'verified',
  failed: 'failed',
  rejected: 'failed',
  abandoned: 'abandoned',
  superseded: 'abandoned',
  rehearsed: 'other',
  'no-op': 'other',
};

/** A release of a machine's history in the shape the console shows, a deployment or a publication. */
export function releaseEntryOf(
  release: NodeReleaseSummary,
  nodeId: string,
): AppsReleaseEntry {
  const { identity, actor } = release;
  const madeOn = release.copy ? (release.node ?? nodeId) : nodeId;
  const [place, environment] =
    'registry' in identity
      ? [identity.packageName, identity.registry]
      : [identity.deploymentId, identity.environment];
  return {
    id: `${madeOn}:${release.id}:${place}`,
    projectId: identity.projectId,
    environment,
    nodeId: madeOn,
    ...(release.copy ? { copy: true as const } : {}),
    version: release.version,
    previousVersion: null,
    sha: release.sha,
    status: isUnknownEnumValue(release.outcome) ? 'other' : STATUS_OF[release.outcome],
    stage: release.stage,
    startedAt: release.startedAt,
    finishedAt: release.finishedAt,
    durationMs: release.durationMs,
    stages: release.stages.map(({ name, state, durationMs }) => ({
      stage: name,
      durationMs,
      state: isUnknownEnumValue(state) ? state.raw : state,
    })),
    actorLabel: actor === null || actor.kind === 'unknown' ? null : actorName(actor),
  };
}

/** The releases of another machine, from the page of history it printed. */
export function releaseEntriesOfPage(
  page: unknown,
  nodeId: string,
): readonly AppsReleaseEntry[] {
  const parsed = NodeReleaseHistoryPageSchema.safeParse(page);
  return parsed.success
    ? parsed.data.releases.map((release) => releaseEntryOf(release, nodeId))
    : [];
}

function compareIsoTimestamp(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return left.localeCompare(right);
}

/**
 * Link each release's `previousVersion` to the preceding distinct verified version of the same
 * `(projectId, environment)` pair and return all entries sorted newest-first.
 */
export function linkPreviousVersions(
  entries: readonly AppsReleaseEntry[],
): AppsReleaseEntry[] {
  const deduped = new Map<string, AppsReleaseEntry>();
  for (const entry of entries)
    if (!entry.copy || !deduped.has(entry.id)) deduped.set(entry.id, entry);
  const chronological = [...deduped.values()].sort(
    (left, right) =>
      compareIsoTimestamp(left.startedAt, right.startedAt) ||
      left.id.localeCompare(right.id),
  );
  const lastVerifiedByKey = new Map<string, string>();
  const linked: AppsReleaseEntry[] = [];
  for (const entry of chronological) {
    const key = `${entry.projectId}\0${entry.environment}`;
    const prev = lastVerifiedByKey.get(key) ?? null;
    const previousVersion =
      prev !== null && prev !== entry.version ? prev : entry.previousVersion;
    linked.push({ ...entry, previousVersion });
    if (entry.status === 'verified' && entry.version !== null) {
      lastVerifiedByKey.set(key, entry.version);
    }
  }
  return linked.sort(
    (left, right) =>
      compareIsoTimestamp(right.startedAt, left.startedAt) ||
      left.id.localeCompare(right.id),
  );
}

/** Find the latest release for a project, preferring matching environment or falling back explicitly. */
export function findLatestProjectRelease(
  entries: readonly AppsReleaseEntry[],
  projectId: string,
  environment: string,
): {
  readonly entry: AppsReleaseEntry;
  readonly matchKind: 'exact' | 'cross-env';
} | null {
  const matching = entries.filter((entry) => entry.projectId === projectId);
  if (matching.length === 0) return null;
  const exact = matching.filter((entry) => entry.environment === environment);
  const exactVerified = exact.find((entry) => entry.status === 'verified');
  if (exactVerified) return { entry: exactVerified, matchKind: 'exact' };
  const exactAny = exact[0];
  if (exactAny) return { entry: exactAny, matchKind: 'exact' };

  const prod = matching.filter((entry) => entry.environment === 'production');
  const prodVerified = prod.find((entry) => entry.status === 'verified');
  if (prodVerified) return { entry: prodVerified, matchKind: 'cross-env' };
  const prodAny = prod[0];
  if (prodAny) return { entry: prodAny, matchKind: 'cross-env' };

  const anyVerified = matching.find((entry) => entry.status === 'verified');
  if (anyVerified) return { entry: anyVerified, matchKind: 'cross-env' };
  const fallback = matching[0];
  return fallback ? { entry: fallback, matchKind: 'cross-env' } : null;
}

/** Compute Unicode duration sparkline and explicit recent-vs-prior comparison on verified releases. */
export function computeReleaseDurationTrend(
  entries: readonly AppsReleaseEntry[],
): AppsReleaseTrend {
  const measured = entries
    .filter(
      (entry): entry is AppsReleaseEntry & { readonly durationMs: number } =>
        entry.status === 'verified' &&
        entry.durationMs !== null &&
        Number.isFinite(entry.durationMs) &&
        entry.durationMs > 0,
    )
    .sort((left, right) => compareIsoTimestamp(left.startedAt, right.startedAt));

  if (measured.length === 0) {
    return {
      sampleCount: 0,
      sparkline: '',
      minMs: null,
      avgMs: null,
      maxMs: null,
      comparison: null,
    };
  }

  const window = measured.slice(-MAX_SPARKLINE_SAMPLES);
  const durations = window.map((entry) => entry.durationMs);
  const minMs = Math.min(...durations);
  const maxMs = Math.max(...durations);
  const avgMs = Math.round(
    durations.reduce((sum, value) => sum + value, 0) / durations.length,
  );
  const span = maxMs - minMs;
  const sparkline = durations
    .map((value) => {
      if (span <= 0) return SPARKLINE_BLOCKS[3] ?? '▄';
      const idx = Math.min(
        SPARKLINE_BLOCKS.length - 1,
        Math.max(0, Math.round(((value - minMs) / span) * (SPARKLINE_BLOCKS.length - 1))),
      );
      return SPARKLINE_BLOCKS[idx] ?? '▄';
    })
    .join('');

  let comparison: AppsReleaseTrend['comparison'] = null;
  if (measured.length >= 4) {
    const bucket = measured.length >= 10 ? 5 : Math.floor(measured.length / 2);
    const recent = measured.slice(-bucket);
    const prior = measured.slice(-bucket * 2, -bucket);
    const recentAvgMs = Math.round(
      recent.reduce((sum, entry) => sum + entry.durationMs, 0) / recent.length,
    );
    const priorAvgMs = Math.round(
      prior.reduce((sum, entry) => sum + entry.durationMs, 0) / prior.length,
    );
    if (priorAvgMs > 0) {
      const deltaPercent = Math.round(((recentAvgMs - priorAvgMs) / priorAvgMs) * 100);
      const direction: 'slower' | 'faster' | 'steady' =
        deltaPercent > 10 ? 'slower' : deltaPercent < -10 ? 'faster' : 'steady';
      comparison = {
        label: `last ${bucket} vs prior ${bucket}`,
        recentAvgMs,
        priorAvgMs,
        deltaPercent,
        direction,
      };
    }
  }

  return {
    sampleCount: window.length,
    sparkline,
    minMs,
    avgMs,
    maxMs,
    comparison,
  };
}

/** The latest releases of this machine, from its history. */
export async function readLocalReleaseEntries(
  localNodeId: string,
): Promise<readonly AppsReleaseEntry[]> {
  // tolerates: a history this account may not read; the console shows the applications without it.
  const page = await readNodeReleases({ copies: true, limit: MAX_RELEASE_PAGE }).catch(
    () => null,
  );
  return linkPreviousVersions(
    (page?.releases ?? []).map((release) => releaseEntryOf(release, localNodeId)),
  );
}

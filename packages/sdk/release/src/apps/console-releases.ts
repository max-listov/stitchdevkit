import type { ReleaseActor } from '../../../src/release-actor.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import type { NodeReleaseRun } from '../node/release/runs.ts';
import {
  NodeReleaseRunsReadResultSchema,
  runNodeReleaseRunsRead,
} from '../node/release/runs-read-cli.ts';
import type { PublicationRun } from '../publication/observation-contract.ts';
import { openPublicationTail } from '../publication/runs-cursor.ts';
import { readPublicationRunsFromTail } from '../publication/runs-read.ts';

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
  readonly eventsCount: number | null;
}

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
const RECENT_PUBLICATION_RECORD_WINDOW = 500;

function formatReleaseActor(actor: ReleaseActor | undefined): string | null {
  if (!actor || actor.kind === 'unknown') return null;
  if (actor.kind === 'human') return actor.name;
  if (actor.kind === 'agent') {
    return actor.model ? `${actor.harness} (${actor.model})` : actor.harness;
  }
  return actor.workflow ? `${actor.provider}/${actor.workflow}` : actor.provider;
}

function mapNodeReleaseStatus(run: NodeReleaseRun): AppsReleaseEntry['status'] {
  if (run.state === 'verified') return 'verified';
  if (run.state === 'failed' || run.state === 'rejected') return 'failed';
  if (run.state === 'abandoned') return 'abandoned';
  if (!run.terminal) return 'running';
  return 'other';
}

/** Normalize a `node-release-runs/v2` deployment run into the unified console release shape. */
export function normalizeNodeReleaseRun(
  run: NodeReleaseRun,
  nodeId: string,
): AppsReleaseEntry {
  const versionFromProduct = run.productRelease?.release.version ?? null;
  const versionFromContent =
    run.releaseContent?.status === 'declared'
      ? (run.releaseContent.units[0]?.version ?? null)
      : null;
  const version = versionFromProduct ?? versionFromContent;
  const startMs = Date.parse(run.startedAt);
  const endMs = Date.parse(run.lastEventAt);
  const measuredMs =
    run.terminal && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? endMs - startMs
      : null;
  const id = `node:${nodeId}:${run.identity.projectId}:${run.identity.deploymentId}:${run.identity.environment}:${run.invocationId}:${run.attemptId ?? '-'}`;
  return {
    id,
    projectId: run.identity.projectId,
    environment: run.identity.environment,
    nodeId,
    version,
    previousVersion: null,
    sha: run.sha,
    status: mapNodeReleaseStatus(run),
    stage: run.stage,
    startedAt: run.startedAt,
    finishedAt: run.terminal ? run.lastEventAt : null,
    durationMs: measuredMs,
    stages: [],
    actorLabel: null,
    eventsCount: run.events,
  };
}

/** Normalize a `publication-runs/v2` publication run with per-stage timing breakdown. */
export function normalizePublicationRun(
  run: PublicationRun,
  nodeId: string,
): AppsReleaseEntry {
  const byStage = new Map<string, { durationMs: number | null; state: string }>();
  for (const event of run.stages) {
    const existing = byStage.get(event.stage);
    const nextDuration =
      event.state === 'superseded'
        ? (existing?.durationMs ?? null)
        : (event.durationMs ?? existing?.durationMs ?? null);
    byStage.set(event.stage, { durationMs: nextDuration, state: event.state });
  }
  const orderedNames: string[] = [];
  for (const name of run.plannedStages) {
    if (byStage.has(name)) orderedNames.push(name);
  }
  for (const name of byStage.keys()) {
    if (!orderedNames.includes(name)) orderedNames.push(name);
  }
  const stages: AppsReleaseStageTiming[] = orderedNames.map((stage) => {
    const info = byStage.get(stage);
    return {
      stage,
      durationMs: info?.durationMs ?? null,
      ...(info ? { state: info.state } : {}),
    };
  });
  const status: AppsReleaseEntry['status'] =
    run.state === 'verified'
      ? 'verified'
      : run.state === 'failed'
        ? 'failed'
        : run.state === 'running'
          ? 'running'
          : 'abandoned';
  const durationMs = run.durationMs ?? run.timing?.totalMs ?? null;
  const environment = run.identity.registry || 'publication';
  return {
    id: `pub:${nodeId}:${run.identity.projectId}:${environment}:${run.invocationId}`,
    projectId: run.identity.projectId,
    environment,
    nodeId,
    version: run.productRelease?.release.version ?? run.version,
    previousVersion: null,
    sha: run.sha,
    status,
    stage: run.stage,
    startedAt: run.startedAt,
    finishedAt: run.state === 'running' ? null : run.updatedAt,
    durationMs,
    stages,
    actorLabel: formatReleaseActor(run.actor),
    eventsCount: run.stages.length,
  };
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
  for (const entry of entries) deduped.set(entry.id, entry);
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

/** Read recent local publication runs (tail window) and local node release runs without throwing. */
export async function readLocalReleaseEntries(
  localNodeId: string,
  options: { readonly publicationRoot?: string } = {},
): Promise<readonly AppsReleaseEntry[]> {
  const entries: AppsReleaseEntry[] = [];
  const pubRoot = options.publicationRoot ?? hostAppsPlatformPaths({}).publicationRoot;

  try {
    const tail = await openPublicationTail({
      root: pubRoot,
      limit: RECENT_PUBLICATION_RECORD_WINDOW,
    });
    if (tail.status === 'ok' && tail.names.length > 0) {
      const windowNames = tail.names.slice(-RECENT_PUBLICATION_RECORD_WINDOW);
      const { digest: _dropped, ...tailBase } = tail;
      const page = await readPublicationRunsFromTail({
        ...tailBase,
        names: windowNames,
        limit: RECENT_PUBLICATION_RECORD_WINDOW,
        ownerCursor: null,
        cursor: null,
      });
      if (page.status === 'ok') {
        for (const run of page.runs) {
          entries.push(normalizePublicationRun(run, localNodeId));
        }
      }
    }
  } catch {
    // tolerates: absent or unreadable local publication journal still leaves node releases usable.
  }

  try {
    let raw = '';
    await runNodeReleaseRunsRead({
      args: ['--format', 'json', '--pages', '5'],
      write: (chunk) => {
        raw += chunk;
      },
    });
    const parsed = NodeReleaseRunsReadResultSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      for (const run of parsed.data.runs) {
        entries.push(normalizeNodeReleaseRun(run, localNodeId));
      }
    }
  } catch {
    // tolerates: host without a local node-release observation journal returns no node release entries.
  }

  return linkPreviousVersions(entries);
}

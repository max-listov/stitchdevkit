import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import {
  type NodeRunProgress,
  type RunProgressHistoryFile,
  type RunProgressKind,
  RunProgressKindSchema,
  resolveRunProgressRoot,
  summarizeRunProgress,
} from '../../../src/run-progress-contract.ts';
import { readAllRunProgressHistory } from '../../../src/run-progress-store.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  DEFAULT_PAUSE_HISTORY_WINDOW_MS,
  type NodeMemoryPauseHistoryEntry,
  NodeMemoryPauseHistoryEntrySchema,
  PauseHistoryReadError,
  readPauseHistory,
} from '../node/memory/pause-history.ts';
import {
  PauseContextReadError,
  PauseRecordReadError,
  pausingProcess,
  type ReleaseMemoryPause,
  type ReleaseMemoryPauseContext,
  readPauseContext,
  readReleaseMemoryPauseOrNull,
} from '../node/memory/pause-records.ts';
import { RELEASE_MEMORY_PAUSES, readReleaseMemory } from '../node/memory/stand-pause.ts';
import { declaredPausableStands } from '../node/policy/release-memory-contract.ts';
import { readNodeRunPolicy } from '../node/run-policy.ts';
import { readNodeRunProgress } from './node-progress.ts';
import { type NodeQueueHolder, readNodeQueue } from './node-queue.ts';

/** A development stand declared pausable in `release-memory.json`, with the machine's stated reason. */
export const NodeMemoryPauseConfiguredStandSchema = z.strictObject({
  name: z.string().min(1),
  reason: z.string(),
});
export type NodeMemoryPauseConfiguredStand = z.infer<
  typeof NodeMemoryPauseConfiguredStandSchema
>;

/** One recorded stand pause on this node, either currently held paused or awaiting settle after return. */
export const NodeMemoryPauseEntrySchema = z.strictObject({
  pid: z.int().positive(),
  stands: z.array(z.string().min(1)).min(1),
  pausedAt: UtcInstantSchema,
  returnedAt: UtcInstantSchema.nullable(),
  state: z.enum(['active', 'returned', 'orphaned', 'unknown']),
  admissionId: z.uuid().nullable(),
  label: z.string().min(1).nullable(),
  project: z.string().min(1).nullable(),
  kind: RunProgressKindSchema.nullable(),
  reasons: z.record(z.string().min(1), z.string()),
  expectedDurationMs: z.int().positive().nullable(),
  expectedReturnAt: UtcInstantSchema.nullable(),
});
export type NodeMemoryPauseEntry = z.infer<typeof NodeMemoryPauseEntrySchema>;

const NodeMemoryPauseUnavailableReasonSchema = z.enum([
  'policy-unreadable',
  'records-unreadable',
  'record-invalid',
]);

export const NodeMemoryPauseSnapshotSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    observedAt: UtcInstantSchema,
    pauses: z.array(NodeMemoryPauseEntrySchema),
    history: z.array(NodeMemoryPauseHistoryEntrySchema),
    configuredStands: z.array(NodeMemoryPauseConfiguredStandSchema),
  }),
  z.strictObject({ status: z.literal('unmanaged'), observedAt: UtcInstantSchema }),
  z.strictObject({
    status: z.literal('unavailable'),
    observedAt: UtcInstantSchema,
    reason: NodeMemoryPauseUnavailableReasonSchema,
    detail: z.string().min(1),
  }),
]);
export type NodeMemoryPauseSnapshot = z.infer<typeof NodeMemoryPauseSnapshotSchema>;

function isPermissionError(error: unknown): boolean {
  const candidate =
    error instanceof Error && 'cause' in error && error.cause instanceof Error
      ? error.cause
      : error;
  if (!(candidate instanceof Error) || !('code' in candidate)) return false;
  return candidate.code === 'EACCES' || candidate.code === 'EPERM';
}

function readConfiguredStands(policyDirectory: string): NodeMemoryPauseConfiguredStand[] {
  const memory = readReleaseMemory(policyDirectory);
  if (memory === null) return [];
  return declaredPausableStands(memory).map(({ name, reason }) => ({ name, reason }));
}

function resolveExpectedReturn(input: {
  pause: ReleaseMemoryPause;
  liveRoot: NodeRunProgress | null;
  project: string | null;
  kind: RunProgressKind | null;
  nowDate: Date;
  progressRuns: readonly NodeRunProgress[];
  historyEntries: readonly RunProgressHistoryFile[];
}): { expectedDurationMs: number | null; expectedReturnAt: string | null } {
  const nowMs = input.nowDate.getTime();
  const root = input.liveRoot;
  if (
    root !== null &&
    root.status === 'running' &&
    root.previousSuccess !== null &&
    root.previousSuccess.totalDurationMs > 0
  ) {
    const summary = summarizeRunProgress(root, input.nowDate, input.progressRuns);
    if (summary.estimatedRemainingMs !== null) {
      return {
        expectedDurationMs: root.previousSuccess.totalDurationMs,
        expectedReturnAt: new Date(nowMs + summary.estimatedRemainingMs).toISOString(),
      };
    }
  }
  if (input.project !== null && input.historyEntries.length > 0) {
    const effectiveKind =
      input.kind ?? (root !== null && root.status === 'running' ? root.kind : null);
    const byProject = input.historyEntries.filter(
      (entry) => entry.project === input.project && entry.totalDurationMs > 0,
    );
    let matching: RunProgressHistoryFile[];
    if (effectiveKind !== null) {
      matching = byProject.filter((entry) => entry.kind === effectiveKind);
    } else {
      const kinds = new Set(byProject.map((entry) => entry.kind));
      matching = kinds.size === 1 ? byProject : [];
    }
    if (matching.length > 0) {
      const newest = [...matching].sort((left, right) =>
        right.completedAt.localeCompare(left.completedAt),
      )[0];
      if (newest !== undefined) {
        return {
          expectedDurationMs: newest.totalDurationMs,
          expectedReturnAt: new Date(
            Date.parse(input.pause.pausedAt) + newest.totalDurationMs,
          ).toISOString(),
        };
      }
    }
  }
  return { expectedDurationMs: null, expectedReturnAt: null };
}

function reasonsFromConfigured(
  stands: readonly string[],
  configuredByName: ReadonlyMap<string, string>,
): Record<string, string> {
  const reasons: Record<string, string> = {};
  for (const name of stands) {
    const reason = configuredByName.get(name);
    if (reason !== undefined) reasons[name] = reason;
  }
  return reasons;
}

/**
 * Read active, orphaned, and settling stand pauses plus recent pause history recorded under this
 * node's admission state root without mutating them, so operators and monitors can see which run
 * paused a development stand, why, and when it is expected back.
 */
export async function readNodeMemoryPauses(
  input: {
    profileFile?: string;
    recordsDirectory?: string;
    policyDirectory?: string;
    progressRoot?: string;
    stand?: string;
    historyWindowMs?: number;
    now?: () => Date;
    owner?: typeof pausingProcess;
  } = {},
): Promise<NodeMemoryPauseSnapshot> {
  const nowDate = (input.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const observedAt = nowDate.toISOString();
  const unavailable = (
    reason: z.infer<typeof NodeMemoryPauseUnavailableReasonSchema>,
    error: unknown,
  ) =>
    NodeMemoryPauseSnapshotSchema.parse({
      status: 'unavailable',
      observedAt,
      reason,
      detail: error instanceof Error ? error.message : String(error),
    });

  let records = input.recordsDirectory;
  let policyDirectory = input.policyDirectory;
  let progressRoot = input.progressRoot;
  let allowQueueRead = false;
  if (records === undefined) {
    let node: Awaited<ReturnType<typeof readNodeRunPolicy>>;
    try {
      node = await readNodeRunPolicy(input.profileFile);
    } catch (error) {
      return unavailable('policy-unreadable', error);
    }
    if (node === null)
      return NodeMemoryPauseSnapshotSchema.parse({ status: 'unmanaged', observedAt });
    const stateRoot = node.policy.admissionRoot ?? node.stateRoot;
    records = path.join(stateRoot, RELEASE_MEMORY_PAUSES);
    policyDirectory ??= node.policyDirectory;
    progressRoot ??= path.join(stateRoot, 'run-progress');
    allowQueueRead = true;
  } else {
    allowQueueRead = input.profileFile !== undefined;
  }

  let configuredStands: NodeMemoryPauseConfiguredStand[] = [];
  if (policyDirectory !== undefined) {
    try {
      configuredStands = readConfiguredStands(policyDirectory);
    } catch (error) {
      return unavailable('policy-unreadable', error);
    }
  }
  const configuredByName = new Map(
    configuredStands.map((stand) => [stand.name, stand.reason]),
  );

  let entries: string[] | null;
  try {
    entries = await orNullWhenAbsent(() => readdir(records));
  } catch (error) {
    return unavailable('records-unreadable', error);
  }

  const rawPauses: Array<{
    pause: ReleaseMemoryPause;
    context: ReleaseMemoryPauseContext | null;
    state: NodeMemoryPauseEntry['state'];
  }> = [];
  for (const name of (entries ?? []).filter((entry) => entry.endsWith('.json')).sort()) {
    let pause: ReleaseMemoryPause | null;
    try {
      pause = await readReleaseMemoryPauseOrNull(path.join(records, name));
    } catch (error) {
      if (error instanceof PauseRecordReadError) {
        return unavailable(
          isPermissionError(error) ? 'records-unreadable' : error.reason,
          error,
        );
      }
      return unavailable(
        isPermissionError(error) ? 'records-unreadable' : 'record-invalid',
        error,
      );
    }
    if (pause === null) continue;
    let context: ReleaseMemoryPauseContext | null;
    try {
      context = await readPauseContext(records, pause);
    } catch (error) {
      if (error instanceof PauseContextReadError) {
        return unavailable(error.reason, error);
      }
      return unavailable('records-unreadable', error);
    }
    let state: NodeMemoryPauseEntry['state'];
    if (pause.returnedAt !== undefined) {
      state = 'returned';
    } else {
      const owner = await (input.owner ?? pausingProcess)(pause.pid, pause.process);
      state = owner === 'running' ? 'active' : owner === 'gone' ? 'orphaned' : 'unknown';
    }
    rawPauses.push({ pause, context, state });
  }

  const historyWindowMs = input.historyWindowMs ?? DEFAULT_PAUSE_HISTORY_WINDOW_MS;
  let history: Awaited<ReturnType<typeof readPauseHistory>>;
  try {
    history = await readPauseHistory(records, { nowMs, windowMs: historyWindowMs });
  } catch (error) {
    if (error instanceof PauseHistoryReadError) {
      return unavailable(error.reason, error);
    }
    return unavailable('records-unreadable', error);
  }

  const hasActive = rawPauses.some((entry) => entry.state === 'active');
  let queueHolders: NodeQueueHolder[] = [];
  let progressRuns: NodeRunProgress[] = [];
  let progressHistory: RunProgressHistoryFile[] | null = null;
  if (hasActive) {
    if (
      allowQueueRead &&
      rawPauses.some((entry) => entry.state === 'active' && entry.context === null)
    ) {
      // tolerates: queue fallback metadata is optional when pause context sidecar is absent.
      const queueSnapshot = await readNodeQueue({
        ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
        now: () => nowDate,
      }).catch(() => null);
      if (queueSnapshot?.status === 'ok') queueHolders = queueSnapshot.holders;
    }
    if (progressRoot !== undefined) {
      // tolerates: optional run-progress observation may be unavailable; ETA stays unknown.
      const progressSnapshot = await readNodeRunProgress({
        progressRoot,
        now: () => nowDate,
      }).catch(() => null);
      if (progressSnapshot?.status === 'ok') progressRuns = progressSnapshot.runs;
    }
  }

  const pauses: NodeMemoryPauseEntry[] = [];
  for (const { pause, context, state } of rawPauses) {
    const queueHolder =
      context === null && state === 'active'
        ? (queueHolders.find((holder) => holder.pid === pause.pid) ?? null)
        : null;
    const admissionId = context?.admissionId ?? queueHolder?.id ?? null;
    const label = context?.label ?? queueHolder?.label ?? null;
    const project = context?.project ?? queueHolder?.project ?? null;
    const kind = context?.kind ?? queueHolder?.kind ?? null;
    const reasons =
      context !== null
        ? Object.fromEntries(
            pause.stands.flatMap((name): Array<[string, string]> => {
              const reason = context.reasons[name];
              return reason === undefined ? [] : [[name, reason]];
            }),
          )
        : reasonsFromConfigured(pause.stands, configuredByName);
    let expectedDurationMs: number | null = null;
    let expectedReturnAt: string | null = null;
    if (state === 'active' && progressRoot !== undefined) {
      const liveRoot =
        admissionId !== null && progressRuns.length > 0
          ? resolveRunProgressRoot(progressRuns, { admissionId })
          : null;
      const liveFirst = resolveExpectedReturn({
        pause,
        liveRoot,
        project: null,
        kind,
        nowDate,
        progressRuns,
        historyEntries: [],
      });
      if (liveFirst.expectedReturnAt !== null) {
        expectedDurationMs = liveFirst.expectedDurationMs;
        expectedReturnAt = liveFirst.expectedReturnAt;
      } else if (project !== null) {
        progressHistory ??= await readAllRunProgressHistory(progressRoot);
        const fromHistory = resolveExpectedReturn({
          pause,
          liveRoot,
          project,
          kind,
          nowDate,
          progressRuns: [],
          historyEntries: progressHistory,
        });
        expectedDurationMs = fromHistory.expectedDurationMs;
        expectedReturnAt = fromHistory.expectedReturnAt;
      }
    }
    pauses.push({
      pid: pause.pid,
      stands: pause.stands,
      pausedAt: pause.pausedAt,
      returnedAt: pause.returnedAt ?? null,
      state,
      admissionId,
      label,
      project,
      kind,
      reasons,
      expectedDurationMs,
      expectedReturnAt,
    });
  }

  const standFilter = input.stand;
  const filteredPauses =
    standFilter === undefined
      ? pauses
      : pauses.filter((entry) => entry.stands.includes(standFilter));
  const filteredHistory =
    standFilter === undefined
      ? history
      : history.filter((entry) =>
          entry.stands.some((stand) => stand.name === standFilter),
        );
  const filteredConfigured =
    standFilter === undefined
      ? configuredStands
      : configuredStands.filter((stand) => stand.name === standFilter);

  return NodeMemoryPauseSnapshotSchema.parse({
    status: 'ok',
    observedAt,
    pauses: filteredPauses,
    history: filteredHistory,
    configuredStands: filteredConfigured,
  });
}

/** A stand whose newest pause history event is an unresolved `left-down` failure (excluding `left-pm2` and `left-systemd`). */
export interface UnresolvedLeftDownStand {
  name: string;
  endedAt: string;
  detail: string | null;
  pid: number;
  label: string | null;
  project: string | null;
  kind: RunProgressKind | null;
}

/**
 * Find stands whose most recent history entry is a return/recovery failure (`outcome: 'left-down'`,
 * excluding `detail: 'left-pm2'` and `detail: 'left-systemd'`). Any later `returned`,
 * `started-again`, or `started-externally` entry clears the stand. Expects `history` sorted
 * newest-first as returned by `readNodeMemoryPauses`.
 */
export function unresolvedLeftDownStands(
  history: readonly NodeMemoryPauseHistoryEntry[],
): UnresolvedLeftDownStand[] {
  const seen = new Set<string>();
  const unrecovered: UnresolvedLeftDownStand[] = [];
  for (const entry of history) {
    for (const stand of entry.stands) {
      if (seen.has(stand.name)) continue;
      seen.add(stand.name);
      if (
        entry.outcome === 'left-down' &&
        entry.detail !== 'left-pm2' &&
        entry.detail !== 'left-systemd'
      ) {
        unrecovered.push({
          name: stand.name,
          endedAt: entry.endedAt,
          detail: entry.detail,
          pid: entry.pid,
          label: entry.label,
          project: entry.project,
          kind: entry.kind,
        });
      }
    }
  }
  return unrecovered;
}

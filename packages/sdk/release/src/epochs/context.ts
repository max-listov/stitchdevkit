import { type ActiveEpochJournal, lastSliceAt } from '../../../src/epoch-journal.ts';
import type { NodeEpochSubjectResult, NodeEpochWindowResult } from './node-contract.ts';
import type { EpochProbeOutcome } from './probe.ts';
import type { SourceReason } from './window-contract.ts';

const EPOCH_CONTEXT_SCHEMA = 'epoch-context/v1';

/**
 * Everything an audit reads about the window `[last slice, now)`, as data.
 *
 * Counts, tables of normalised signatures with their `isNew` flags, resources and the
 * project's own numbers; never a log line. A source, a log file or a measurement the
 * node could not read stays in the document under its name instead of becoming a zero.
 */
export interface EpochContext {
  schema: typeof EPOCH_CONTEXT_SCHEMA;
  generatedAt: string;
  epoch: {
    id: string;
    scope: string;
    startedAt: string;
    cadence: string;
    slices: number;
    lastSliceAt: string | null;
  };
  window: { from: string; to: string };
  /** Days since the last new warn-or-worse signature, the smallest over the sources; null, with the reason, when a source cannot assert one. */
  daysClean: number | null;
  daysCleanUnknown: string | null;
  serving: { releaseSha: string; activatedAt: string };
  releases: NodeEpochWindowResult['runs'];
  sources: NodeEpochWindowResult['window']['sources'];
  resources: NodeEpochWindowResult['resources'];
  logs: NodeEpochWindowResult['logs'];
  /** What was not read in full; see `windowGaps`. */
  gaps: string[];
  probe: EpochProbeOutcome;
}

/** A reason in words: its code and what it counted, such as `unparsed-records: 1 of 4 records`. */
function reasonText(reason: SourceReason): string {
  return reason.detail === undefined ? reason.code : `${reason.code}: ${reason.detail}`;
}

/** Everything the window could not read in full, each with its reason: named, never summed into a zero. */
export function windowGaps(result: NodeEpochWindowResult): string[] {
  return [
    ...result.logs.unavailable.map((entry) => `${entry.origin}: ${entry.reason}`),
    ...result.logs.blocked.map(
      (entry) => `${entry.origin}: ${entry.path} refused (${entry.reason})`,
    ),
    ...result.window.sources
      .filter((source) => source.status !== 'complete')
      .map(
        (source) =>
          `${source.id}: ${source.status} (${source.reasons.map(reasonText).join('; ')})`,
      ),
  ];
}

export function buildEpochContext(input: {
  journal: ActiveEpochJournal;
  serving: NodeEpochSubjectResult;
  window: NodeEpochWindowResult;
  probe: EpochProbeOutcome;
}): EpochContext {
  const { header } = input.journal;
  const { window } = input.window;
  return {
    schema: EPOCH_CONTEXT_SCHEMA,
    generatedAt: window.generatedAt,
    epoch: {
      id: header.epochId,
      scope: header.scope,
      startedAt: input.window.baseline.startedAt,
      cadence: header.cadence,
      slices: input.journal.slices.length,
      lastSliceAt: lastSliceAt(input.journal)?.toISOString() ?? null,
    },
    window: { from: window.windowFrom, to: window.to },
    daysClean: window.daysClean,
    daysCleanUnknown: window.daysCleanUnknown,
    serving: {
      releaseSha: input.serving.releaseSha,
      activatedAt: input.serving.activatedAt,
    },
    releases: input.window.runs,
    sources: window.sources,
    resources: input.window.resources,
    logs: input.window.logs,
    gaps: windowGaps(input.window),
    probe: input.probe,
  };
}

import type { ReleaseTimingBreakdown } from '../../../src/release-observability.ts';
import type { PublicationStageTimingEntry } from './runs-read-helpers.ts';

/**
 * Fold raw stage transitions into the latest measured duration per stage, ignoring `superseded`
 * closures (which close a run without measuring a stage duration).
 */
function measuredPublicationStageDurations(
  stages: ReadonlyArray<{
    stage: string;
    state: 'running' | 'verified' | 'failed' | 'superseded';
    durationMs: number | null;
  }>,
): Map<string, number> {
  const measured = new Map<string, number>();
  for (const entry of stages) {
    if (entry.state === 'superseded' || entry.durationMs === null) continue;
    measured.set(entry.stage, entry.durationMs);
  }
  return measured;
}

/**
 * The sum of what was measured, or nothing.
 *
 * A partial sum presented as the run's duration is the shape this codebase refuses elsewhere: it
 * looks like an answer and is one only when every stage in the completed prefix was measured.
 * Requiring completeness against `plannedStages` also prevents a pagination boundary that splits
 * a run across pages from returning a partial sum for the trailing slice.
 */
function totalDuration(
  stages: readonly PublicationStageTimingEntry[],
  plannedStages: readonly string[],
  runState: 'running' | 'verified' | 'failed' | 'superseded',
  currentStage: string,
): number | null {
  if (runState === 'running' || runState === 'superseded') return null;
  const required =
    runState === 'verified'
      ? plannedStages
      : (() => {
          const index = plannedStages.indexOf(currentStage);
          return index >= 0 ? plannedStages.slice(0, index + 1) : [];
        })();
  if (required.length === 0) return null;
  const measured = measuredPublicationStageDurations(stages);
  let total = 0;
  for (const stage of required) {
    const duration = measured.get(stage);
    if (duration === undefined) return null;
    total += duration;
  }
  return total;
}

const GATE_STAGE_NAMES = new Set([
  'gates',
  'gate',
  'ci',
  'evidence',
  'certify',
  'verify',
  'attest',
]);
const BUILD_STAGE_NAMES = new Set(['assemble', 'build', 'package']);
const PUBLISH_STAGE_NAMES = new Set([
  'npm',
  'publish',
  'github-release',
  'publish-release',
  'push',
]);

function publicationTimingBreakdown(
  stages: readonly PublicationStageTimingEntry[],
  durationMs: number | null,
): ReleaseTimingBreakdown | undefined {
  const measured = measuredPublicationStageDurations(stages);
  if (measured.size === 0) return undefined;
  let gateMs: number | null = null;
  let buildMs: number | null = null;
  let publishMs: number | null = null;
  for (const [stage, ms] of measured) {
    if (
      GATE_STAGE_NAMES.has(stage) ||
      stage.endsWith('-gates') ||
      stage.startsWith('gate-')
    ) {
      gateMs = (gateMs ?? 0) + ms;
    } else if (BUILD_STAGE_NAMES.has(stage)) {
      buildMs = (buildMs ?? 0) + ms;
    } else if (PUBLISH_STAGE_NAMES.has(stage)) {
      publishMs = (publishMs ?? 0) + ms;
    }
  }
  return {
    scope: 'full-pipeline',
    deployMs: null,
    gateMs,
    buildMs,
    publishMs,
    totalMs: durationMs,
  };
}

/** How long a publication took as a whole and by its parts, from the stages it measured. */
export function summarizePublicationTiming(input: {
  stages: readonly PublicationStageTimingEntry[];
  plannedStages: readonly string[];
  runState: 'running' | 'verified' | 'failed' | 'superseded';
  currentStage: string;
}): { durationMs: number | null; timing: ReleaseTimingBreakdown | undefined } {
  const durationMs = totalDuration(
    input.stages,
    input.plannedStages,
    input.runState,
    input.currentStage,
  );
  return {
    durationMs,
    timing: publicationTimingBreakdown(input.stages, durationMs),
  };
}

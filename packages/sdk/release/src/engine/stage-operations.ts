import { AsyncLocalStorage } from 'node:async_hooks';
import {
  STAGE_STEP_NAME_MAX,
  type StageStepRecord,
} from '../release/log-artifact-contract.ts';
import { activeStageLog } from './stage-log.ts';

/** One named piece of a stage's work, as the interval it took. */
export interface StageOperationSpan {
  id: string;
  startedAtMs: number;
  finishedAtMs: number;
}

interface StageOperationSink {
  spans: StageOperationSpan[];
  /** The named operation this one runs inside, or null at the top of the stage. */
  parent: string | null;
}

const sinks = new AsyncLocalStorage<StageOperationSink>();

/** Run a stage so that the operations it names are kept; they are read from `spans` when it ends. */
export function collectStageOperations<T>(
  spans: StageOperationSpan[],
  action: () => Promise<T>,
): Promise<T> {
  return sinks.run({ spans, parent: null }, action);
}

/**
 * Open or close the attempt's outage: every step between is shown to the operator, while the
 * others stay in the stream. It is the attempt's own, on its stage log, so a release that failed
 * with its window open marks nothing of the next one.
 */
export function markOutage(open: boolean): void {
  const log = activeStageLog();
  if (log) log.outage = open;
}

/** A step as its record; the name a product gave its step was redacted where the product named it. */
function recordStep(record: Omit<StageStepRecord, 'schema'>): void {
  activeStageLog()?.engineRecord({
    schema: 'stage-step/v1',
    ...record,
    step: record.step.slice(0, STAGE_STEP_NAME_MAX),
  });
}

/**
 * Name a piece of the running stage's work; outside a stage the action runs unrecorded. An
 * operation named inside another is kept under its path (`outer/inner`): it says where the outer
 * one's time went and adds nothing to the stage's named time, which the outer one already holds.
 * Its start and its end are written to the stage log as they happen, so an operator reads which
 * step runs now, and not only, once the stage is over, where its time went. The engine names its
 * steps with its own literals, which are written as they are: a value of the release's environment
 * that happens to spell `main` or `backup` must not turn `maintenance-enter` into a redaction.
 */
export async function measureStageOperation<T>(
  id: string,
  action: () => Promise<T>,
): Promise<T> {
  const sink = sinks.getStore();
  if (!sink) return action();
  const path = sink.parent === null ? id : `${sink.parent}/${id}`;
  const startedAtMs = Date.now();
  /* The duration by the monotonic clock: a wall clock set back mid-step would make it negative. */
  const started = performance.now();
  const outage = activeStageLog()?.outage ?? false;
  recordStep({ step: path, phase: 'start', outage });
  let outcome: 'passed' | 'failed' = 'failed';
  try {
    const value = await sinks.run({ spans: sink.spans, parent: path }, action);
    outcome = 'passed';
    return value;
  } finally {
    const finishedAtMs = Date.now();
    sink.spans.push({ id: path, startedAtMs, finishedAtMs });
    recordStep({
      step: path,
      phase: 'finish',
      durationMs: Math.round(performance.now() - started),
      outcome,
      outage,
    });
  }
}

/**
 * Name a step of the product's own (`context.step`): its name is the product's free text, so it is
 * redacted once, here, and the stage log and the stage's account (the attempt and its receipt) hold
 * the same redacted name.
 */
export function measureProductStep<T>(id: string, action: () => Promise<T>): Promise<T> {
  return measureStageOperation(activeStageLog()?.redact(id) ?? id, action);
}

/** The length of the union of the intervals, cut to the window. */
function coveredMs(
  intervals: readonly { startedAtMs: number; finishedAtMs: number }[],
  window: { startedAtMs: number; finishedAtMs: number },
): number {
  const cut = intervals
    .map((interval) => ({
      from: Math.max(interval.startedAtMs, window.startedAtMs),
      to: Math.min(interval.finishedAtMs, window.finishedAtMs),
    }))
    .filter((interval) => interval.to > interval.from)
    .sort((left, right) => left.from - right.from);
  let covered = 0;
  let reached = window.startedAtMs;
  for (const interval of cut) {
    if (interval.to <= reached) continue;
    covered += interval.to - Math.max(interval.from, reached);
    reached = interval.to;
  }
  return covered;
}

/**
 * Where a stage's time went: its named operations summed by path in the order they began, the time its
 * commands waited for admission, and the part of the stage during which no named operation and no
 * command was running. That last number is the one nobody owns, so it is computed from the
 * intervals rather than by subtracting sums, which concurrency makes larger than the stage.
 */
export function accountStage(input: {
  stage: { startedAtMs: number; finishedAtMs: number };
  operations: readonly StageOperationSpan[];
  commands: readonly { startedAtMs: number; finishedAtMs: number; waitMs: number }[];
}): {
  operations: { id: string; durationMs: number }[];
  commandWaitMs: number;
  unaccountedMs: number;
} {
  const byId = new Map<string, { durationMs: number; firstStartedAtMs: number }>();
  for (const span of input.operations) {
    const known = byId.get(span.id);
    byId.set(span.id, {
      durationMs: (known?.durationMs ?? 0) + span.finishedAtMs - span.startedAtMs,
      firstStartedAtMs: Math.min(
        known?.firstStartedAtMs ?? span.startedAtMs,
        span.startedAtMs,
      ),
    });
  }
  const within = input.commands.filter(
    (command) =>
      command.startedAtMs >= input.stage.startedAtMs &&
      command.startedAtMs <= input.stage.finishedAtMs,
  );
  return {
    operations: [...byId]
      .sort(
        ([leftId, left], [rightId, right]) =>
          left.firstStartedAtMs - right.firstStartedAtMs || leftId.localeCompare(rightId),
      )
      .map(([id, { durationMs }]) => ({ id, durationMs })),
    commandWaitMs: within.reduce((sum, command) => sum + command.waitMs, 0),
    unaccountedMs:
      input.stage.finishedAtMs -
      input.stage.startedAtMs -
      coveredMs([...input.operations, ...within], input.stage),
  };
}

import type { RunTime } from '../../../src/run-times.ts';
import {
  type DeliverySpan,
  type DeliveryStage,
  type DeliveryStageName,
  DeliveryStageNameSchema,
  type KeptDelivery,
} from './delivery-contract.ts';

/** A stretch of one run that has one stage: its wait, its whole work, or one of its steps. */
interface Piece {
  readonly run: RunTime;
  readonly part: 'wait' | 'body' | 'step';
  readonly stage: DeliveryStageName;
  readonly from: number;
  readonly to: number;
}

const startOf = (run: RunTime): number => Date.parse(run.queuedAt ?? run.startedAt);

/**
 * The runs of a delivery: those that name it, those with one of its labels that name no other, and every run
 * started inside one of them.
 */
export function runsOfDelivery(
  delivery: Pick<KeptDelivery, 'id' | 'project' | 'labels' | 'startedAt'>,
  runs: readonly RunTime[],
  until: Date,
): RunTime[] {
  const from = Date.parse(delivery.startedAt);
  const within = runs.filter(
    (run) => Date.parse(run.finishedAt) > from && startOf(run) < until.getTime(),
  );
  const inside = Map.groupBy(within, ({ parentId }) => parentId);
  const chosen = new Map<string, RunTime>();
  const take = (run: RunTime): void => {
    if (chosen.has(run.id)) return;
    chosen.set(run.id, run);
    for (const child of inside.get(run.id) ?? []) take(child);
  };
  for (const run of within)
    if (
      run.deliveries.length > 0
        ? run.deliveries.includes(delivery.id)
        : run.project === delivery.project && delivery.labels.includes(run.label)
    )
      take(run);
  return [...chosen.values()];
}

type Outcome = 'passed' | 'failed' | 'stopped';

/** What a check is by the way it ended before, the earliest end first. */
function passOf(before: readonly Outcome[]): DeliveryStageName {
  if (before.length === 0) return 'first-pass';
  return before.findLast((outcome) => outcome !== 'stopped') === 'failed'
    ? 'repeat-after-red'
    : 'repeat';
}

const outcomeOf = ({ status }: RunTime): Outcome =>
  status === 'aborted' ? 'stopped' : status;

/** The stretches of one run, judged by the runs of its label that ended before it started. */
function piecesOf(run: RunTime, earlier: readonly RunTime[]): Piece[] {
  const started = Date.parse(run.startedAt);
  const pieces: Piece[] = [];
  if (run.queuedAt !== null && Date.parse(run.queuedAt) < started)
    pieces.push({
      run,
      part: 'wait',
      stage: 'queue',
      from: Date.parse(run.queuedAt),
      to: started,
    });
  const body = (stage: DeliveryStageName): void => {
    pieces.push({
      run,
      part: 'body',
      stage,
      from: started,
      to: Date.parse(run.finishedAt),
    });
  };
  if (run.kind === 'build') body('build');
  else if (run.kind === 'release') body('install');
  else {
    body(passOf(earlier.map(outcomeOf)));
    /* A repeat takes the parts that were red and the parts nobody got to: only its steps tell them apart. */
    if (run.stepsJudged)
      for (const { name, startedAt, finishedAt } of run.steps) {
        if (startedAt === null || finishedAt === null) continue;
        const before = earlier.flatMap(({ steps }) =>
          steps.flatMap((step): Outcome[] =>
            step.name === name && (step.status === 'passed' || step.status === 'failed')
              ? [step.status]
              : [],
          ),
        );
        pieces.push({
          run,
          part: 'step',
          stage: passOf(before),
          from: Date.parse(startedAt),
          to: Date.parse(finishedAt),
        });
      }
  }
  return pieces;
}

/** Of what goes on at an instant, the stretch of each run it belongs to: the innermost one that works. */
function working(active: ReadonlySet<Piece>): Piece[] {
  const parents = new Set<string>();
  const stepped = new Set<string>();
  let works = false;
  for (const { run, part } of active) {
    if (part === 'wait') continue;
    works = true;
    if (part === 'step') stepped.add(run.id);
    if (run.parentId !== null) parents.add(run.parentId);
  }
  const byRun = new Map<string, Piece>();
  for (const piece of active) {
    const { run, part, to } = piece;
    if (works && part === 'wait') continue;
    if (part !== 'wait' && parents.has(run.id)) continue;
    if (part === 'body' && stepped.has(run.id)) continue;
    const other = byRun.get(run.id);
    if (other === undefined || other.to < to) byRun.set(run.id, piece);
  }
  return [...byRun.values()];
}

/** Of runs that go beside each other, the one that ends last: it is the one that was waited for. */
const waitedFor = (pieces: readonly Piece[]): Piece | null =>
  pieces.reduce<Piece | null>(
    (last, piece) => (last === null || piece.to > last.to ? piece : last),
    null,
  );

/**
 * Where the time from `from` to `to` went. Every instant belongs to one stage, so the stages add up to the
 * whole: the innermost run that works, of several the one that ends last, then a run that waits, then a pause.
 */
export function deliveryTimes(
  runs: readonly RunTime[],
  from: Date,
  to: Date,
): { stages: DeliveryStage[]; spans: DeliverySpan[] } {
  const [start, end] = [from.getTime(), to.getTime()];
  const byLabel = Map.groupBy(
    [...runs].sort((left, right) => left.finishedAt.localeCompare(right.finishedAt)),
    ({ label }) => label,
  );
  const pieces = runs
    .flatMap((run) =>
      piecesOf(
        run,
        (byLabel.get(run.label) ?? []).filter(
          (other) => other.id !== run.id && other.finishedAt <= run.startedAt,
        ),
      ),
    )
    .map((piece) => ({
      ...piece,
      from: Math.max(start, piece.from),
      to: Math.min(end, piece.to),
    }))
    .filter((piece) => piece.from < piece.to)
    .sort((left, right) => left.from - right.from);
  const bounds = [
    ...new Set([start, end, ...pieces.flatMap((piece) => [piece.from, piece.to])]),
  ].sort((left, right) => left - right);
  const active = new Set<Piece>();
  const spans: (Omit<DeliverySpan, 'startedAt' | 'finishedAt'> & {
    from: number;
    to: number;
  })[] = [];
  const spent = new Map<DeliveryStageName, { ms: number; runs: Set<string> }>();
  let next = 0;
  for (const [index, at] of bounds.entries()) {
    const until = bounds[index + 1];
    if (until === undefined) break;
    for (const over of active) if (over.to <= at) active.delete(over);
    let piece = pieces[next];
    while (piece !== undefined && piece.from <= at) {
      active.add(piece);
      next += 1;
      piece = pieces[next];
    }
    const now = working(active);
    for (const { stage, run } of now) {
      const known = spent.get(stage) ?? { ms: 0, runs: new Set<string>() };
      known.ms += until - at;
      known.runs.add(run.id);
      spent.set(stage, known);
    }
    const owner = waitedFor(now);
    const stage = owner?.stage ?? 'pause';
    const runId = owner?.run.id ?? null;
    const last = spans.at(-1);
    if (last?.stage === stage && last.runId === runId) last.to = until;
    else
      spans.push({ stage, runId, label: owner?.run.label ?? null, from: at, to: until });
  }
  return {
    stages: DeliveryStageNameSchema.options.map((stage) => {
      const own = spans.filter((span) => span.stage === stage);
      const labels = new Map<string, number>();
      for (const span of own)
        if (span.label !== null)
          labels.set(span.label, (labels.get(span.label) ?? 0) + span.to - span.from);
      const [longest] = [...labels].sort(([, left], [, right]) => right - left);
      const durationMs = own.reduce((sum, span) => sum + span.to - span.from, 0);
      return {
        stage,
        durationMs,
        spentMs: spent.get(stage)?.ms ?? durationMs,
        runs: spent.get(stage)?.runs.size ?? 0,
        longest:
          longest === undefined ? null : { label: longest[0], durationMs: longest[1] },
      };
    }),
    spans: spans.map(({ from: at, to: until, ...span }) => ({
      ...span,
      startedAt: new Date(at).toISOString(),
      finishedAt: new Date(until).toISOString(),
    })),
  };
}

/** Time that a delivery without waiting, repeats and pauses would not have. */
const LOST_WHOLE: ReadonlySet<DeliveryStageName> = new Set([
  'queue',
  'repeat-after-red',
  'repeat',
  'pause',
]);

/** The stage that lost the most, against the installed deliveries that went before. */
export function biggestLoss(
  stages: readonly DeliveryStage[],
  before: readonly (readonly DeliveryStage[])[],
): { stage: DeliveryStageName; lostMs: number; whole: boolean } | null {
  let biggest: { stage: DeliveryStageName; lostMs: number; whole: boolean } | null = null;
  for (const { stage, durationMs } of stages) {
    const whole = LOST_WHOLE.has(stage);
    const known = before.flatMap((earlier) =>
      earlier.flatMap((one) =>
        one.stage === stage && one.durationMs > 0 ? [one.durationMs] : [],
      ),
    );
    const least = whole ? 0 : known.length === 0 ? durationMs : Math.min(...known);
    const lostMs = durationMs - least;
    if (lostMs > 0 && (biggest === null || lostMs > biggest.lostMs))
      biggest = { stage, lostMs, whole };
  }
  return biggest;
}

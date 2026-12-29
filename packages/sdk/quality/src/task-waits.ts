import { z } from 'zod';
import { type BacklogStage, parseBacklogReference } from './backlog-reference.ts';
import { DATE, stampInstant } from './document-time.ts';
import { ReleaseRequirementSchema } from './release-requirements.ts';
import type { TaskCard } from './task-card-schema.ts';
import { TaskCheckSchema } from './task-check.ts';
import { TaskWaitingOnSchema } from './task-waiting-on.ts';

/**
 * One thing a task waits for and whether it still holds the task.
 *
 * `unknown` is an answer of its own: the target is in no backlog the caller can see, the reference
 * names no task, or the entry cannot be read. It is neither a reason to stand nor a release.
 */
export const TaskWaitSchema = z.strictObject({
  source: z.enum(['depends-on', 'blocked-by', 'waiting-on', 'checked-by']),
  state: z.enum(['holds', 'released', 'unknown']),
  reason: z.enum([
    'task-open',
    'task-frozen',
    'task-closed',
    'task-not-found',
    'not-a-task-reference',
    'not-published',
    'published',
    'publication-unknown',
    'declared',
    'event-passed',
    'run-awaited',
    'unreadable',
  ]),
  /** The reference as it is written, for a dependency. */
  ref: z.string().nullable(),
  /** What the dependency also has to be published in. */
  requirements: z.array(ReleaseRequirementSchema),
  /** The entry as it is written, for `waiting-on`. */
  waitingOn: TaskWaitingOnSchema.nullable(),
  /** The run as it is written, for `checked-by`. */
  check: TaskCheckSchema.nullable(),
});
export type TaskWait = z.infer<typeof TaskWaitSchema>;

/** What the caller knows and a card does not. Nothing here is asked twice for one wait. */
export interface TaskWaitWorld {
  /** The moment the answer is given for, in epoch milliseconds. */
  readonly now: number;
  /** The task a reference names (`<name>.md` is of the card's own repository), `null` when not found. */
  readonly taskOf: (ref: string) => Pick<TaskCard, 'stage'> | null;
  /** Whether what a dependency has to be published in is published. */
  readonly publicationOf: (
    requirement: TaskCard['releaseRequirements'][number],
  ) => 'published' | 'not-published' | 'unknown';
}

/** What the answer is made of; a card has it, and so can a catalogue that keeps a shape of its own. */
export type TaskWaitSubject = Pick<
  TaskCard,
  | 'stage'
  | 'dependsOn'
  | 'blockedBy'
  | 'waitingOn'
  | 'waitingOnErrors'
  | 'checkedBy'
  | 'releaseRequirements'
>;

const DAY_MS = 86_400_000;

/** The moment `until` runs out: a stamp at its minute, a date with its last minute in UTC. */
function endOf(until: string): number | null {
  const written = until.trim();
  if (!DATE.test(written)) return stampInstant(written);
  const day = Date.parse(written);
  return Number.isNaN(day) ? null : day + DAY_MS;
}

const OPEN_STAGES: readonly (BacklogStage | null)[] = ['inbox', 'planned', 'in-progress'];

function dependencyWait(
  source: 'depends-on' | 'blocked-by',
  ref: string,
  card: TaskWaitSubject,
  world: TaskWaitWorld,
): TaskWait {
  const requirements = card.releaseRequirements.filter(({ task }) => task === ref);
  const answer = (state: TaskWait['state'], reason: TaskWait['reason']): TaskWait => ({
    source,
    state,
    reason,
    ref,
    requirements,
    waitingOn: null,
    check: null,
  });
  const parsed = parseBacklogReference(ref);
  const kind = parsed.ok ? parsed.reference.kind : null;
  if (kind !== 'task' && kind !== 'foreign-task')
    return answer('unknown', 'not-a-task-reference');
  const target = world.taskOf(ref);
  if (target === null) return answer('unknown', 'task-not-found');
  if (target.stage === 'icebox') return answer('holds', 'task-frozen');
  if (target.stage !== 'done')
    return OPEN_STAGES.includes(target.stage)
      ? answer('holds', 'task-open')
      : answer('unknown', 'task-not-found');
  if (requirements.length === 0) return answer('released', 'task-closed');
  const publications = requirements.map(world.publicationOf);
  if (publications.includes('not-published')) return answer('holds', 'not-published');
  if (publications.includes('unknown')) return answer('unknown', 'publication-unknown');
  return answer('released', 'published');
}

/**
 * What a task waits for: the tasks before it, then `waiting-on`, then the runs of `checked-by`.
 *
 * A closed dependency and an event whose `until` has passed are released. A term on a person or a
 * session is a wish: they are waited for until they answer. A dependency with a release requirement is
 * released only when the task is closed and everything required is published. A task in `done` or
 * `icebox` waits for nothing, whatever its header remembers.
 */
export function taskWaits(card: TaskWaitSubject, world: TaskWaitWorld): TaskWait[] {
  if (card.stage === 'done' || card.stage === 'icebox') return [];
  const dependsOn = [...new Set(card.dependsOn)];
  const blockedBy = [...new Set(card.blockedBy)].filter(
    (ref) => !dependsOn.includes(ref),
  );
  const unreadable = new Set(card.waitingOnErrors.map(({ path }) => path[1]));
  return [
    ...dependsOn.map((ref) => dependencyWait('depends-on', ref, card, world)),
    ...blockedBy.map((ref) => dependencyWait('blocked-by', ref, card, world)),
    ...card.waitingOn.map((waitingOn): TaskWait => {
      const until = waitingOn.until === undefined ? null : endOf(waitingOn.until);
      const passed = waitingOn.who === 'event' && until !== null && until <= world.now;
      return {
        source: 'waiting-on',
        state: passed ? 'released' : 'holds',
        reason: passed ? 'event-passed' : 'declared',
        ref: null,
        requirements: [],
        waitingOn,
        check: null,
      };
    }),
    ...[...unreadable].map(
      (): TaskWait => ({
        source: 'waiting-on',
        state: 'unknown',
        reason: 'unreadable',
        ref: null,
        requirements: [],
        waitingOn: null,
        check: null,
      }),
    ),
    ...card.checkedBy
      .filter(({ passed, failed }) => passed === undefined && failed === undefined)
      .map(
        (check): TaskWait => ({
          source: 'checked-by',
          state: 'holds',
          reason: 'run-awaited',
          ref: null,
          requirements: [],
          waitingOn: null,
          check,
        }),
      ),
  ];
}

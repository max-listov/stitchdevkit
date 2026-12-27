import type { BacklogStage } from './backlog-reference.ts';
import type { RequirementBasis } from './passport-rules-schema.ts';

/*
 * What DevKit itself says about the header of a task, for every repository alike. A passport adds
 * fields and requirements of its own and repeats none of these: a copy is a second source of one
 * rule, and every copy measured had drifted from it. Browser-safe: the schemas of the passport read it.
 */

/** What a live task states itself with: the title says what to do, the description why and what is left. */
export const STATED_TASK_FIELDS = ['title', 'description'] as const;

/**
 * The longest description of a live task, in characters. Measured on 498 open tasks: nine of ten
 * had 212 or fewer, and 19 had more than 250.
 */
export const TASK_DESCRIPTION_LIMIT = 250;

/** The stages whose tasks are held to it: a frozen one is when it is taken out. */
export const STATED_STAGES: readonly BacklogStage[] = ['inbox', 'planned', 'in-progress'];

/**
 * Fields that said a part of the description beside it. A task cut into such parts says one thought
 * twice, so an open one has the description alone; a closed one keeps what it was written with.
 */
const REPLACED_TASK_FIELDS: ReadonlySet<string> = new Set([
  'now',
  'future',
  'impact',
  'because',
]);

/** Whether `field` gave way to the description of a task. */
export function isReplacedTaskField(field: string): boolean {
  return REPLACED_TASK_FIELDS.has(field);
}

export interface SuiteTaskRequirement {
  field: string;
  since: string;
  basis?: RequirementBasis;
  shape?: 'timestamp';
  stages?: BacklogStage[];
}

const SINCE = '2026-11-04 00:00 +07:00';

/**
 * The fields every task owes, asked of a task edited from the hour on, so a closed record owes
 * nothing. The hour of `created` is asked of tasks written from then on, which an undated one cannot
 * be told from: the hour of an older one is known to nobody. A frozen task gets its journal when it is taken out.
 */
export const SUITE_TASK_REQUIREMENTS: readonly SuiteTaskRequirement[] = [
  { field: 'created', since: SINCE, basis: 'updated' },
  { field: 'created', since: SINCE, shape: 'timestamp', stages: [...STATED_STAGES] },
  { field: 'updated', since: SINCE, basis: 'updated', shape: 'timestamp' },
  { field: 'participants', since: SINCE, basis: 'updated', stages: [...STATED_STAGES] },
  { field: 'category', since: SINCE, basis: 'updated' },
  { field: 'priority', since: SINCE, basis: 'updated' },
];

/**
 * Whether a requirement a passport declares says nothing of its own: it repeats one of the suite,
 * or asks a field the description replaced. Another date, basis or stage is still a copy; a
 * shape the suite does not ask of the field is a requirement of its own.
 */
export function repeatsSuiteRequirement(declared: {
  readonly field: string;
  readonly shape?: string | undefined;
}): boolean {
  if (isReplacedTaskField(declared.field)) return true;
  if (STATED_TASK_FIELDS.some((field) => field === declared.field)) return true;
  const own = SUITE_TASK_REQUIREMENTS.filter(({ field }) => field === declared.field);
  return (
    own.length > 0 &&
    (declared.shape === undefined || own.some(({ shape }) => shape === declared.shape))
  );
}

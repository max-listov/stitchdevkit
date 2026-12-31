import { z } from 'zod';
import { BacklogStageSchema } from './backlog-reference.ts';
import { ReturnedCheckSchema } from './check-list.ts';
import { ShippableSchema } from './check-list-release.ts';
import type { TaskCard } from './task-card-schema.ts';
import { type TaskCheck, taskWorkState } from './task-check.ts';
import { TASK_COMMANDS } from './task-cli-arguments.ts';
import type { TaskDelivered, TaskDelivery } from './task-delivery.ts';
import { taskExecutor } from './task-executor.ts';

const DeliveredAnswerSchema = z.strictObject({
  product: z.string(),
  machine: z.string(),
  build: z.string(),
  installedAt: z.string(),
  state: z.enum(['delivered', 'not-delivered', 'changed-since', 'unknown']),
  certain: z.boolean(),
  files: z.array(z.string()),
});

type DeliveredAnswer = z.infer<typeof DeliveredAnswerSchema>;

const PublishedAnswerSchema = z.strictObject({
  /** The dependency the requirement is of. */
  task: z.string(),
  project: z.string(),
  registry: z.string(),
  package: z.string(),
  /** The version, or in words what the version has to carry. */
  asked: z.string(),
  state: z.enum(['published', 'not-published', 'unknown']),
  /** The version that satisfies it. */
  version: z.string().nullable(),
  why: z.string().nullable(),
});

const TaskAnswerSchema = z.strictObject({
  file: z.string(),
  name: z.string(),
  title: z.string(),
  stage: BacklogStageSchema,
  /** In work: `writing`, `checking` when all that is open waits for a run, `returned` when one failed. */
  work: z.enum(['writing', 'checking', 'returned']).nullable(),
  executor: z.string().nullable(),
  plan: z.string().nullable(),
  acceptance: z.string().nullable(),
  waits: z.array(z.string()),
  items: z
    .array(
      z.strictObject({
        id: z.string(),
        state: z.string(),
        text: z.string(),
        /** The heading of an item that is in neither the plan nor the acceptance. */
        under: z.string().optional(),
      }),
    )
    .optional(),
  /** Why the items could not be read, when they could not. */
  itemsError: z.string().optional(),
  /** A closed task against each installed build; empty when nobody said what is installed. */
  delivery: z.array(DeliveredAnswerSchema).optional(),
  /** What it needs published, as the release history answers. */
  published: z.array(PublishedAnswerSchema).optional(),
});
export type TaskAnswer = z.infer<typeof TaskAnswerSchema>;
export type PublishedAnswer = z.infer<typeof PublishedAnswerSchema>;

const KeptNumbersAnswerSchema = z.strictObject({
  count: z.number().int().positive(),
  notRead: z.string().nullable(),
});

/** What `devkit task … --json` prints. */
export const DevkitTaskOutputSchema = z.strictObject({
  schema: z.literal('devkit-task/v1'),
  command: z.enum(TASK_COMMANDS),
  tasks: z.array(TaskAnswerSchema),
  /** The live numbers `done` wrote as words, and why they are not those of now when they are not. */
  liveNumbers: KeptNumbersAnswerSchema.optional(),
  /** What `settle` found out for each task that waits. */
  settled: z
    .array(
      z.strictObject({
        name: z.string(),
        file: z.string(),
        state: z.enum(['waiting', 'partly', 'returned', 'proven', 'closed']),
        said: z.array(z.string()),
      }),
    )
    .optional(),
  /** What `settle` wrote into the common lists that a run said something new to. */
  lists: z
    .array(
      z.strictObject({
        name: z.string(),
        file: z.string(),
        passed: z.number().int().nonnegative(),
        returned: z.array(ReturnedCheckSchema),
        open: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  /** What `written` put into the common list, and where that is. */
  carried: z
    .strictObject({
      list: z.string(),
      items: z.array(
        z.strictObject({
          item: z.string(),
          text: z.string(),
          isAfterRelease: z.boolean(),
        }),
      ),
    })
    .optional(),
  /** What `shippable` found in the common list. */
  shippable: ShippableSchema.optional(),
  /** What `delivered` was judged against, and how many closed tasks came out which way. */
  installed: z
    .array(
      z.strictObject({
        product: z.string(),
        machine: z.string(),
        build: z.string(),
        installedAt: z.string(),
        differs: z.number().int().nonnegative(),
        delivered: z.number().int().nonnegative(),
        notDelivered: z.number().int().nonnegative(),
        changedSince: z.number().int().nonnegative(),
        unknown: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});
export type DevkitTaskOutput = z.infer<typeof DevkitTaskOutputSchema>;

const count = (boxes: { done: number; total: number } | undefined) =>
  boxes === undefined ? null : `${boxes.done}/${boxes.total}`;

export function answerOf(card: TaskCard, absolute: string): TaskAnswer {
  if (card.stage === null) throw new Error(`task-outside-stages: ${absolute}`);
  return {
    file: absolute,
    name: card.name,
    title: card.title,
    stage: card.stage,
    work: taskWorkState(card),
    executor: taskExecutor(card.participants)?.address ?? null,
    plan: count(card.progress?.plan),
    acceptance: count(card.progress?.acceptance),
    waits: [
      ...card.dependsOn.map((ref) => `task: ${ref}`),
      ...card.waitingOn.map(
        ({ who, what, until }) =>
          `${who}: ${what}${until === undefined ? '' : ` (until ${until})`}`,
      ),
      ...card.checkedBy.map(describeCheck),
    ],
  };
}

export function describe(answer: TaskAnswer): string[] {
  const counts = [
    ...(answer.plan === null ? [] : [`plan ${answer.plan}`]),
    ...(answer.acceptance === null ? [] : [`acceptance ${answer.acceptance}`]),
  ].join(', ');
  return [
    `${answer.stage}${answer.work === null || answer.work === 'writing' ? '' : ` (${answer.work})`}  ${answer.name}${counts === '' ? '' : `  ${counts}`}`,
    `  ${answer.title}`,
    ...answer.waits.map((wait) => `  waits for ${wait}`),
    ...(answer.items ?? []).map(
      ({ id, state, text, under }) =>
        `  ${id} [${state === 'done' ? 'x' : state === 'open' ? ' ' : state}] ${text}${under === undefined ? '' : `  (under «${under}», in neither list)`}`,
    ),
    ...(answer.itemsError === undefined ? [] : [`  ${answer.itemsError}`]),
    ...(answer.published ?? []).map(
      (one) =>
        `  ${one.state === 'unknown' ? 'publication not known' : one.state}: ${one.package} of ${one.project} in ${one.registry}, ${one.asked}${one.version === null || one.version === one.asked ? '' : ` → ${one.version}`}${one.why === null ? '' : ` (${one.why})`}`,
    ),
    ...(answer.delivery ?? []).map(describeDelivered),
    ...(answer.delivery?.length === 0
      ? ['  delivery not known: no installer has said what is installed']
      : []),
  ];
}

function describeCheck({ run, parts, passed, failed, since }: TaskCheck): string {
  const asked = `run ${run}${parts === undefined ? '' : ` (${parts.join(', ')})`}`;
  if (failed !== undefined) return `${asked}: ${failed}`;
  return passed === undefined
    ? `${asked} on sources from ${since} on`
    : `${asked}: ${passed}`;
}

function describeDelivered(answer: DeliveredAnswer): string {
  const { product, machine, build, state, certain, files } = answer;
  const said = {
    delivered: certain ? 'is in' : 'is likely in',
    'not-delivered': certain ? 'is not in' : 'may not be in',
    'changed-since': 'has files changed after it was closed that are not in',
    unknown: 'not known whether it is in',
  }[state];
  return `  ${said} ${product} ${build} on ${machine}${files.length === 0 ? '' : `: ${files.join(', ')}`}`;
}

export function deliveredAnswer(
  { product, machine, build, installedAt }: TaskDelivery,
  { state, certain, files }: TaskDelivered,
): DeliveredAnswer {
  return { product, machine, build, installedAt, state, certain, files: [...files] };
}

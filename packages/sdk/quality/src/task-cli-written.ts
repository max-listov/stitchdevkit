import path from 'node:path';
import { listsOfOpenBatches } from './check-list-batch.ts';
import { describeKeptNumbers } from './live-numbers.ts';
import { answerOf } from './task-answer.ts';
import {
  type TaskArguments,
  type TaskCommand,
  TaskUsageError,
} from './task-cli-arguments.ts';
import type { TaskCliIo, Told } from './task-cli-io.ts';
import { findTask } from './task-find.ts';
import type { TaskChanged } from './task-move.ts';
import { taskSigner } from './task-signer.ts';
import { taskStepOutput } from './task-step.ts';
import { writeTaskOff } from './task-written.ts';

/** What follows the task on the line, two by two. */
export function pairsOf([, ...words]: readonly string[]): [string, string][] {
  if (words.length % 2 !== 0)
    throw new TaskUsageError('items are followed by what is said of each, two by two');
  return words.flatMap((item, index): [string, string][] =>
    index % 2 === 0 ? [[item, words[index + 1] ?? '']] : [],
  );
}

export function describeChange(
  command: TaskCommand,
  changed: TaskChanged,
  cwd: string,
): string[] {
  const where = path.relative(cwd, changed.file);
  const moved =
    changed.from === changed.stage ? changed.stage : `${changed.from} → ${changed.stage}`;
  return [
    `${command === 'new' ? 'new in inbox' : moved}: ${where.startsWith('../../..') ? changed.file : where} · ${changed.at}`,
    ...changed.dropped.map(({ who, what }) => `  no longer waits for ${who}: ${what}`),
    ...(changed.numbers === null ? [] : [`  ${describeKeptNumbers(changed.numbers)}`]),
  ];
}

/** The list of the open batch of this project on this machine, as its lead named it. */
export async function batchList(io: TaskCliIo): Promise<string> {
  const [only, ...more] = await listsOfOpenBatches(io.cwd, io.batches);
  if (only === undefined || more.length > 0)
    throw new TaskUsageError(
      only === undefined
        ? 'no open batch of this project names a common list; name the list'
        : `the open batches of this project name several lists (${[only, ...more].join(', ')}); name one`,
    );
  return only;
}

export async function writtenOff(
  parsed: TaskArguments,
  io: TaskCliIo,
  asked: string,
): Promise<Told> {
  const { values, rest } = parsed;
  if (values.parts !== undefined && values.run === undefined)
    throw new TaskUsageError('--parts are the parts of a --run');
  const task = await findTask(io.cwd, asked);
  io.onStepOutput?.(taskStepOutput(task.card, task.absolute, { from: task.card.stage }));
  const list = await findTask(io.cwd, values.to ?? (await batchList(io)));
  const { changed, carried } = await writeTaskOff(
    task,
    list,
    {
      pairs: pairsOf(rest).map(([item, how]) => ({ item, how })),
      rest:
        values.run === undefined
          ? null
          : {
              run: values.run,
              parts: values.parts?.split(',').map((part) => part.trim()),
            },
    },
    {
      signer: await taskSigner(io.environment, values.as),
      environment: io.environment,
      callerDirectory: io.cwd,
    },
  );
  const after = await findTask(io.cwd, changed.file);
  io.onStepOutput?.(
    taskStepOutput(after.card, after.absolute, {
      from: changed.from,
      to: changed.stage,
      ticked: [],
    }),
  );
  return {
    answers: [answerOf(after.card, after.absolute)],
    lines: [
      ...describeChange('written', changed, io.cwd),
      `  ${carried.length} to check in ${list.card.name}`,
      ...carried.map(({ taskItem, how }) => `    ${taskItem}: ${how.text}`),
    ],
    more: {
      carried: {
        list: list.absolute,
        items: carried.map(({ taskItem, how }) => ({ item: taskItem, ...how })),
      },
      ...(changed.numbers === null ? {} : { liveNumbers: changed.numbers }),
    },
  };
}

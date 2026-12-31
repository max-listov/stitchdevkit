import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { nodeRunProgressRoot } from '../../release/src/run/run-history.ts';
import { stepRefusalOf } from '../../src/step-output.ts';
import { describeShippable, judgeCheckList } from './check-list-release.ts';
import { describeSettledList } from './check-list-settle.ts';
import { documentPassportAt } from './document-passport.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { sessionKeyOf } from './participant-identity.ts';
import {
  answerOf,
  type DevkitTaskOutput,
  DevkitTaskOutputSchema,
  deliveredAnswer,
  describe,
  type TaskAnswer,
} from './task-answer.ts';
import {
  describeSettled,
  settleCheckLists,
  settleTaskChecks,
} from './task-check-result.ts';
import {
  onlyTask,
  owed,
  parseTaskArguments,
  TASK_USAGE,
  type TaskArguments,
  TaskUsageError,
} from './task-cli-arguments.ts';
import type { TaskCliIo, Told } from './task-cli-io.ts';
import { batchList, describeChange, pairsOf, writtenOff } from './task-cli-written.ts';
import { createTask } from './task-create.ts';
import { taskDelivery } from './task-delivery.ts';
import { endOpenDelivery } from './task-delivery-end.ts';
import {
  readTaskDeliveries,
  tasksAgainst,
  writeTaskDelivery,
} from './task-delivery-store.ts';
import { taskExecutor } from './task-executor.ts';
import {
  type FoundTask,
  findTask,
  isOpenTask,
  newTaskBacklog,
  projectTasks,
  taskHome,
  writtenTask,
} from './task-find.ts';
import {
  changeTask,
  type TaskChange,
  type TaskChanged,
  type TaskWriter,
  VOCABULARY_UNDECLARED,
} from './task-move.ts';
import { tasksWithPublications } from './task-published.ts';
import { taskSigner } from './task-signer.ts';
import { taskStepOutput } from './task-step.ts';
import { namedTaskItems } from './task-text.ts';
import { type TaskWaitingOn, TaskWaitingOnSchema } from './task-waiting-on.ts';

function waitOf(said: string, until: string | undefined): TaskWaitingOn {
  const at = said.indexOf(':');
  const wait = TaskWaitingOnSchema.safeParse({
    who: said.slice(0, Math.max(at, 0)).trim(),
    what: said.slice(at + 1).trim(),
    ...(until === undefined ? {} : { until }),
  });
  if (!wait.success)
    throw new TaskUsageError(
      `--for takes <owner|session|event|task>:<what>, not ${said}`,
    );
  return wait.data;
}

async function changeOf(
  parsed: TaskArguments,
  cwd: string,
  of: FoundTask,
): Promise<TaskChange> {
  const { command, rest, values } = parsed;
  if (command === 'take') return { kind: 'take', takeOver: values['take-over'] === true };
  if (command === 'hold') {
    if (values.for === undefined && values.after === undefined)
      throw new TaskUsageError('devkit task hold needs --for or --after');
    if (values.until !== undefined && values.for === undefined)
      throw new TaskUsageError('--until is the end of a --for');
    const after: string[] = [];
    for (const asked of values.after ?? []) {
      /* A reference to another repository is kept as it is written; one of this project has to exist. */
      if (/^[^/:]+\/[^/:]+:/.test(asked)) after.push(asked);
      else {
        const task = await findTask(cwd, asked);
        if (task.root !== of.root)
          throw new TaskUsageError(
            `--after ${asked}: the task is in another repository; write <owner/repo>:${task.card.name}`,
          );
        after.push(task.card.name);
      }
    }
    return {
      kind: 'hold',
      waits: (values.for ?? []).map((said) => waitOf(said, values.until)),
      after,
    };
  }
  if (command === 'freeze')
    return {
      kind: 'freeze',
      reason: owed(values, 'reason'),
      until: owed(values, 'until'),
    };
  if (command === 'tick') {
    const pairs = pairsOf(rest);
    if (pairs.length === 0)
      throw new TaskUsageError('devkit task tick takes <item> <evidence> pairs');
    return {
      kind: 'tick',
      ticks: pairs.map(([item, evidence]) => ({ item, evidence })),
    };
  }
  if (command === 'check') {
    const parts = values.parts?.split(',').map((part) => part.trim());
    return {
      kind: 'check',
      run: owed(values, 'run'),
      project: values.project,
      parts,
      items: values.item ?? [],
    };
  }
  return { kind: 'done' };
}

async function settle(parsed: TaskArguments, io: TaskCliIo): Promise<Told> {
  if (parsed.rest.length > 0)
    throw new TaskUsageError('devkit task settle takes no task');
  const { run } = parsed.values;
  const settled = await settleTaskChecks({
    cwd: io.cwd,
    progressRoot: io.progressRoot ?? (await nodeRunProgressRoot()),
    environment: io.environment,
    ...(run === undefined ? {} : { label: run }),
  });
  const lists = await settleCheckLists({
    cwd: io.cwd,
    progressRoot: io.progressRoot ?? (await nodeRunProgressRoot()),
    environment: io.environment,
    ...(run === undefined ? {} : { label: run }),
  });
  return {
    answers: [],
    lines:
      settled.length + lists.length === 0
        ? ['no task waits for a run']
        : [...settled.flatMap(describeSettled), ...lists.flatMap(describeSettledList)],
    more: {
      settled: settled.map((task) => ({ ...task, said: [...task.said] })),
      lists: lists.map((list) => ({ ...list, returned: [...list.returned] })),
    },
  };
}

/** Whether the common list lets the tree of this directory out. */
async function shippable(parsed: TaskArguments, io: TaskCliIo): Promise<Told> {
  const [asked, ...more] = parsed.rest;
  if (more.length > 0) throw new TaskUsageError('devkit task shippable takes one list');
  const list = await findTask(io.cwd, asked ?? (await batchList(io)));
  const answer = await judgeCheckList(list, {
    tree: io.cwd,
    progressRoot: io.progressRoot ?? (await nodeRunProgressRoot()),
  });
  return {
    answers: [answerOf(list.card, list.absolute)],
    lines: describeShippable(answer),
    more: { shippable: answer },
    waits: !answer.isShippable,
  };
}

async function delivered(parsed: TaskArguments, io: TaskCliIo): Promise<Told> {
  if (parsed.rest.length > 0)
    throw new TaskUsageError('devkit task delivered takes no task');
  const { from, all } = parsed.values;
  const said = await textOf(io, from);
  const { deliveries, unreadable } =
    said === undefined
      ? await readTaskDeliveries(await taskHome(io.cwd))
      : { deliveries: [await writeTaskDelivery(io.cwd, said)], unreadable: [] };
  const [written] = said === undefined ? [] : deliveries;
  const answers: TaskAnswer[] = [];
  const lines = unreadable.map((name) => `cannot be read: ${name}`);
  const installed: NonNullable<DevkitTaskOutput['installed']> = [];
  for (const delivery of deliveries) {
    const tasks = await tasksAgainst(io.cwd, delivery);
    const count = (state: string) => tasks.filter((task) => task.state === state).length;
    const { product, machine, build, installedAt, differs } = delivery;
    const counts = {
      delivered: count('delivered'),
      notDelivered: count('not-delivered'),
      changedSince: count('changed-since'),
      unknown: count('unknown'),
    };
    installed.push({
      product,
      machine,
      build,
      installedAt,
      differs: differs.length,
      ...counts,
    });
    lines.push(
      `${product} ${build} on ${machine}, installed ${installedAt}: ${differs.length} files differ from the tree`,
      `  closed tasks: ${counts.delivered} in it or likely, ${counts.notDelivered} not in it or maybe not, ${counts.changedSince} with files changed since, ${counts.unknown} not known`,
    );
    for (const { task, ...answer } of tasks) {
      if (!all && answer.state !== 'not-delivered') continue;
      const told = {
        ...answerOf(task.card, task.absolute),
        delivery: [deliveredAnswer(delivery, answer)],
      };
      answers.push(told);
      lines.push(...describe(told).map((line) => `  ${line}`));
    }
  }
  if (lines.length === 0)
    lines.push('delivery not known: no installer has said what is installed');
  if (written !== undefined) lines.push(...(await endOpenDelivery(io, written)));
  return { answers, lines, more: { installed } };
}

/** Whether what tasks need published is: of one task, or of every open one of the project. */
async function published(parsed: TaskArguments, io: TaskCliIo): Promise<Told> {
  const [asked, ...more] = parsed.rest;
  if (more.length > 0) throw new TaskUsageError('devkit task published takes one task');
  const tasks =
    asked === undefined
      ? (await projectTasks(io.cwd, ['in-progress', 'planned', 'inbox'])).filter(
          isOpenTask,
        )
      : [await findTask(io.cwd, asked)];
  const answers = await tasksWithPublications(tasks, io.readReleases);
  return {
    answers,
    lines:
      answers.length === 0
        ? [
            asked === undefined
              ? 'no open task names a publication'
              : 'it names no publication',
          ]
        : answers.flatMap(describe),
    waits: answers.some((answer) =>
      answer.published?.some(({ state }) => state !== 'published'),
    ),
  };
}

async function textOf(
  io: TaskCliIo,
  file: string | undefined,
): Promise<string | undefined> {
  if (file === undefined) return undefined;
  if (file === '-') return (io.readInput ?? (() => Bun.stdin.text()))();
  return readFile(path.resolve(io.cwd, file), 'utf8');
}

async function run(parsed: TaskArguments, io: TaskCliIo): Promise<Told> {
  const { command, values } = parsed;
  if (command === 'settle') return settle(parsed, io);
  if (command === 'shippable') return shippable(parsed, io);
  if (command === 'delivered') return delivered(parsed, io);
  if (command === 'published') return published(parsed, io);
  if (command === 'list') {
    if (parsed.rest.length > 0)
      throw new TaskUsageError('devkit task list takes no task');
    const address = values.all
      ? undefined
      : (await taskSigner(io.environment, values.as)).address;
    if (!values.all && address === undefined)
      throw new Error(
        'task-signer-unknown: this session has no address; add --as or --all',
      );
    const tasks = (
      await projectTasks(io.cwd, ['in-progress', 'planned', 'inbox'])
    ).filter((task) => {
      const session = taskExecutor(task.card.participants)?.address;
      return (
        address === undefined ||
        (session !== undefined && sessionKeyOf(session) === sessionKeyOf(address))
      );
    });
    const answers = tasks
      .filter(isOpenTask)
      .map(({ card, absolute }) => answerOf(card, absolute));
    return {
      answers,
      lines: answers.length === 0 ? ['no open tasks'] : answers.flatMap(describe),
    };
  }
  const asked = onlyTask(parsed);
  if (command === 'show') {
    const { card, absolute, root } = await findTask(io.cwd, asked);
    io.onStepOutput?.(taskStepOutput(card, absolute));
    const vocabulary = declaredVocabulary(
      (await documentPassportAt(absolute))?.passport.rules?.vocabulary,
    );
    const text = await readFile(path.join(root, card.file), 'utf8');
    const { deliveries } =
      card.stage === 'done'
        ? await readTaskDeliveries(await taskHome(io.cwd))
        : { deliveries: [] };
    const answer = {
      ...answerOf(card, absolute),
      ...(vocabulary === null
        ? { itemsError: VOCABULARY_UNDECLARED }
        : {
            items: namedTaskItems(text, vocabulary).map(
              ({ id, state, text, sectionHeading }) => ({
                id,
                state,
                text,
                ...(id.startsWith('o') ? { under: sectionHeading } : {}),
              }),
            ),
          }),
      ...(card.stage === 'done'
        ? {
            delivery: deliveries.flatMap((delivery) => {
              const said = taskDelivery(card, text, delivery);
              return said === null ? [] : [deliveredAnswer(delivery, said)];
            }),
          }
        : {}),
    };
    return { answers: [answer], lines: describe(answer) };
  }
  if (command === 'written') return writtenOff(parsed, io, asked);
  const found = command === 'new' ? null : await findTask(io.cwd, asked);
  if (found !== null)
    io.onStepOutput?.(
      taskStepOutput(found.card, found.absolute, { from: found.card.stage }),
    );
  const change = found === null ? null : await changeOf(parsed, io.cwd, found);
  const draft =
    found === null
      ? {
          slug: path.basename(asked, '.md'),
          title: owed(values, 'title'),
          description: owed(values, 'description'),
          category: owed(values, 'category'),
          priority: owed(values, 'priority'),
          requestedBy: values['requested-by'],
          text: await textOf(io, values.text),
        }
      : null;
  const writer: TaskWriter = {
    signer: await taskSigner(io.environment, values.as),
    environment: io.environment,
    callerDirectory: io.cwd,
  };
  let changed: TaskChanged;
  if (draft !== null) {
    const backlog =
      values.backlog === undefined
        ? await newTaskBacklog(io.cwd)
        : path.resolve(io.cwd, values.backlog);
    changed = await createTask({ ...draft, backlog }, writer);
  } else if (found !== null && change !== null) {
    changed = await changeTask(found.absolute, change, writer);
  } else {
    throw new Error('unreachable: a command writes a new task or changes a found one');
  }
  const after =
    command === 'new'
      ? await writtenTask(changed.file)
      : await findTask(io.cwd, changed.file);
  const answer = answerOf(after.card, after.absolute);
  io.onStepOutput?.(
    taskStepOutput(after.card, after.absolute, {
      from: command === 'new' ? null : changed.from,
      to: changed.stage,
      ticked: changed.ticked,
    }),
  );
  return {
    answers: [answer],
    lines: [
      ...describeChange(command, changed, io.cwd),
      ...(command === 'check' ? answer.waits.map((wait) => `  waits for ${wait}`) : []),
      ...(command === 'check' && answer.work === 'writing'
        ? ['  items that wait for no run are still open: devkit task show names them']
        : []),
    ],
    ...(changed.numbers === null ? {} : { more: { liveNumbers: changed.numbers } }),
  };
}

/** `devkit task`: exit 0 done, 1 refused and nothing changed, or something not published, 2 the command was not understood. */
export async function runTaskCli(
  argv: readonly string[],
  io: TaskCliIo,
): Promise<number> {
  if (argv.length === 0 || argv.includes('--help')) {
    (argv.length === 0 ? io.err : io.out)(TASK_USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  try {
    const parsed = parseTaskArguments(argv);
    const { answers, lines, more, waits } = await run(parsed, io);
    if (parsed.values.json)
      io.out(
        JSON.stringify(
          DevkitTaskOutputSchema.parse({
            schema: 'devkit-task/v1',
            command: parsed.command,
            tasks: answers,
            ...more,
          }),
        ),
      );
    else for (const line of lines) io.out(line);
    return waits === true ? 1 : 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.onStepRefusal?.(stepRefusalOf(error));
    if (!(error instanceof TaskUsageError)) return 1;
    io.err(TASK_USAGE);
    return 2;
  }
}

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { nodeRunProgressRoot } from '../../release/src/run/run-history.ts';
import type { ProcessEnvironment } from './cli-context.ts';
import { documentPassportAt } from './document-passport.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { describeKeptNumbers } from './live-numbers.ts';
import { sessionKeyOf } from './participant-identity.ts';
import {
  answerOf,
  type DevkitTaskOutput,
  DevkitTaskOutputSchema,
  deliveredAnswer,
  describe,
  type TaskAnswer,
  type TaskCommand,
} from './task-answer.ts';
import { describeSettled, settleTaskChecks } from './task-check-result.ts';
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
} from './task-find.ts';
import {
  changeTask,
  createTask,
  type TaskChange,
  type TaskChanged,
  type TaskWriter,
  VOCABULARY_UNDECLARED,
} from './task-move.ts';
import { taskSigner } from './task-signer.ts';
import { namedTaskItems } from './task-text.ts';
import { type TaskWaitingOn, TaskWaitingOnSchema } from './task-waiting-on.ts';

const USAGE = [
  'Usage: devkit task <command> [options]',
  '',
  '  new <name> --title <text> --description <text> --category <word> --priority <word>',
  '                              write a task into inbox; its text from --text <file|-> (- is stdin)',
  '      [--requested-by <who>] [--backlog <directory>]',
  '  take <task> [--take-over]   take it into work; refused while another session does it',
  '  hold <task> --for <who>:<what> [--until <moment>] | --after <task>...',
  '                              put it off to planned; <who> is owner, session, event or task',
  '  done <task>                 close it, its live numbers as words; refused with every item and step that is open',
  '  freeze <task> --reason <text> --until <event or date>',
  '                              put it into icebox',
  '  tick <task> <item> <evidence> [<item> <evidence>]...',
  '                              close items; <item> is p1, a2, o3 or words of one item',
  '  check <task> --run <label> [--parts <a,b,…>] [--item <item>]... [--project <id>]',
  '                              its code is written and waits for a run, or for these parts of it;',
  '                              what the run says is written into the task when it ends',
  '  settle [--run <label>]      write what ended runs say into the tasks that wait for them',
  '  delivered [--from <file|->] [--all]',
  '                              which closed tasks are not in what is installed; --from keeps what an',
  '                              installer says of a build (task-delivery/v1)',
  '  show <task>                 its stage, items with their names, and what it waits for',
  '  list [--all]                the open tasks of this session, or of everybody',
  '',
  '  <task> is a file name, with or without .md, a part of it only one open task has, or a path.',
  "  --as 'harness=…,model=…,address=…'  who signs, where the session does not say it; 'name=…' for a person",
  '  --json                      the answer as devkit-task/v1',
  '',
  '  A command changes the folder, status, dates and journal together, or nothing. The Git index stays.',
].join('\n');

const OPTIONS = {
  title: { type: 'string' },
  description: { type: 'string' },
  category: { type: 'string' },
  priority: { type: 'string' },
  text: { type: 'string' },
  'requested-by': { type: 'string' },
  backlog: { type: 'string' },
  'take-over': { type: 'boolean' },
  for: { type: 'string', multiple: true },
  after: { type: 'string', multiple: true },
  until: { type: 'string' },
  reason: { type: 'string' },
  run: { type: 'string' },
  parts: { type: 'string' },
  item: { type: 'string', multiple: true },
  project: { type: 'string' },
  from: { type: 'string' },
  all: { type: 'boolean' },
  as: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean' },
} as const;
type OptionName = keyof typeof OPTIONS;
const REPEATED: ReadonlySet<string> = new Set(['for', 'after', 'item']);

/** What each command takes beside `--as` and `--json`; another option is refused, never passed over. */
const TAKES: Readonly<Record<TaskCommand, readonly OptionName[]>> = {
  new: [
    'title',
    'description',
    'category',
    'priority',
    'text',
    'requested-by',
    'backlog',
  ],
  take: ['take-over'],
  hold: ['for', 'after', 'until'],
  done: [],
  freeze: ['reason', 'until'],
  tick: [],
  check: ['run', 'parts', 'item', 'project'],
  settle: ['run'],
  delivered: ['from', 'all'],
  show: [],
  list: ['all'],
};

export interface TaskCliIo {
  readonly cwd: string;
  readonly environment: ProcessEnvironment;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** The text of `--text -`; the input of the process by default. */
  readonly readInput?: () => Promise<string>;
  /** Where the records of runs are; the node's own by default. */
  readonly progressRoot?: string;
}

class TaskUsageError extends Error {}

function parse(argv: readonly string[]) {
  let parsed: ReturnType<typeof read>;
  function read() {
    return parseArgs({
      args: [...argv],
      options: OPTIONS,
      allowPositionals: true,
      tokens: true,
    });
  }
  try {
    parsed = read();
  } catch (error) {
    throw new TaskUsageError(error instanceof Error ? error.message : String(error));
  }
  /* The parser keeps the last of a repeated option and says nothing of the others. */
  const once = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || REPEATED.has(token.name)) continue;
    if (once.has(token.name)) throw new TaskUsageError(`--${token.name} stands twice`);
    once.add(token.name);
  }
  const [word, ...rest] = parsed.positionals;
  const command = DevkitTaskOutputSchema.shape.command.safeParse(word);
  if (!command.success)
    throw new TaskUsageError(
      word === undefined ? 'no command' : `unknown command: ${word}`,
    );
  for (const given of Object.keys(parsed.values))
    if (!['as', 'json', 'help', ...TAKES[command.data]].includes(given))
      throw new TaskUsageError(`devkit task ${command.data} takes no --${given}`);
  return { command: command.data, rest, values: parsed.values };
}
type Parsed = ReturnType<typeof parse>;

function owed(
  values: Parsed['values'],
  name: 'title' | 'description' | 'category' | 'priority' | 'reason' | 'until' | 'run',
) {
  const value = values[name]?.trim();
  if (!value) throw new TaskUsageError(`--${name} is required`);
  return value;
}

function onlyTask({ command, rest }: Parsed): string {
  const [task] = rest;
  if (task === undefined || (command !== 'tick' && rest.length > 1))
    throw new TaskUsageError(
      `devkit task ${command} takes one ${command === 'new' ? 'name' : 'task'}`,
    );
  return task;
}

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

async function changeOf(parsed: Parsed, cwd: string, of: FoundTask): Promise<TaskChange> {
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
    const pairs = rest.slice(1);
    if (pairs.length === 0 || pairs.length % 2 !== 0)
      throw new TaskUsageError('devkit task tick takes <item> <evidence> pairs');
    return {
      kind: 'tick',
      ticks: pairs.flatMap((item, index) =>
        index % 2 === 0 ? [{ item, evidence: pairs[index + 1] ?? '' }] : [],
      ),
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

interface Told {
  readonly answers: TaskAnswer[];
  readonly lines: string[];
  readonly more?: Pick<DevkitTaskOutput, 'settled' | 'installed' | 'liveNumbers'>;
}

async function settle(parsed: Parsed, io: TaskCliIo): Promise<Told> {
  if (parsed.rest.length > 0)
    throw new TaskUsageError('devkit task settle takes no task');
  const { run } = parsed.values;
  const settled = await settleTaskChecks({
    cwd: io.cwd,
    progressRoot: io.progressRoot ?? (await nodeRunProgressRoot()),
    environment: io.environment,
    ...(run === undefined ? {} : { label: run }),
  });
  return {
    answers: [],
    lines:
      settled.length === 0
        ? ['no task waits for a run']
        : settled.flatMap(describeSettled),
    more: { settled: settled.map((task) => ({ ...task, said: [...task.said] })) },
  };
}

async function delivered(parsed: Parsed, io: TaskCliIo): Promise<Told> {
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

function describeChange(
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

async function textOf(
  io: TaskCliIo,
  file: string | undefined,
): Promise<string | undefined> {
  if (file === undefined) return undefined;
  if (file === '-') return (io.readInput ?? (() => Bun.stdin.text()))();
  return readFile(path.resolve(io.cwd, file), 'utf8');
}

async function run(parsed: Parsed, io: TaskCliIo): Promise<Told> {
  const { command, values } = parsed;
  if (command === 'settle') return settle(parsed, io);
  if (command === 'delivered') return delivered(parsed, io);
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
  const found = command === 'new' ? null : await findTask(io.cwd, asked);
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
  const after = await findTask(io.cwd, changed.file);
  const answer = answerOf(after.card, after.absolute);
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

/** `devkit task`: exit 0 done, 1 refused and nothing changed, 2 the command was not understood. */
export async function runTaskCli(
  argv: readonly string[],
  io: TaskCliIo,
): Promise<number> {
  if (argv.length === 0 || argv.includes('--help')) {
    (argv.length === 0 ? io.err : io.out)(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  try {
    const parsed = parse(argv);
    const { answers, lines, more } = await run(parsed, io);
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
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    if (!(error instanceof TaskUsageError)) return 1;
    io.err(USAGE);
    return 2;
  }
}

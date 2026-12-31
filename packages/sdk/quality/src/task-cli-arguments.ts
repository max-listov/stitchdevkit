import { parseArgs } from 'node:util';

export const TASK_COMMANDS = [
  'new',
  'take',
  'hold',
  'done',
  'written',
  'freeze',
  'tick',
  'check',
  'settle',
  'shippable',
  'delivered',
  'published',
  'show',
  'list',
] as const;
export type TaskCommand = (typeof TASK_COMMANDS)[number];

export const TASK_USAGE = [
  'Usage: devkit task <command> [options]',
  '',
  '  new <name> --title <text> --description <text> --category <word> --priority <word>',
  '                              write a task into inbox; its text from --text <file|-> (- is stdin)',
  '      [--requested-by <who>] [--backlog <directory>]',
  '  take <task> [--take-over]   take it into work; refused while another session does it',
  '  hold <task> --for <who>:<what> [--until <moment>] | --after <task>...',
  '                              put it off to planned; <who> is owner, session, event or task',
  '  done <task>                 close it, its live numbers as words; refused with every item and step that is open',
  '  written <task> [<item> <how>]... [--run <label> [--parts <a,b,…>]] [--to <task>]',
  '                              close it when its code is written: its open acceptance goes word for word into the',
  '                              common list, --to or the one of the open batch (devkit batch), and no box is ticked;',
  '                              <how> is words, run:<label>, run:<label>/<part>,<part>, or after:<how> for what is',
  '                              seen only after the release; --run answers for the items that are not named',
  '  freeze <task> --reason <text> --until <event or date>',
  '                              put it into icebox',
  '  tick <task> <item> <evidence> [<item> <evidence>]...',
  '                              close items; <item> is p1, a2, o3 or words of one item',
  '  check <task> --run <label> [--parts <a,b,…>] [--item <item>]... [--project <id>]',
  '                              its code is written and waits for a run, or for these parts of it;',
  '                              what the run says is written into the task when it ends',
  '  settle [--run <label>]      write what ended runs say into the tasks that wait for them and into the common lists;',
  '                              what is red is named by the session it goes back to',
  '  shippable [<list>]          whether the common list lets this tree out: exit 1 while a check of it is open, or a run',
  '                              that proved one was of another tree; what is seen only after the release holds nothing',
  '  delivered [--from <file|->] [--all]',
  '                              which closed tasks are not in what is installed; --from keeps what an',
  '                              installer says of a build (task-delivery/v1)',
  '  published [<task>]          whether what the open tasks, or this one, need published is published, by the releases',
  '                              this machine knows; exit 1 while something is not, or nobody knows',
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
  to: { type: 'string' },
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
  written: ['run', 'parts', 'to'],
  freeze: ['reason', 'until'],
  tick: [],
  check: ['run', 'parts', 'item', 'project'],
  settle: ['run'],
  shippable: [],
  delivered: ['from', 'all'],
  published: [],
  show: [],
  list: ['all'],
};

export class TaskUsageError extends Error {}

/** The command, its positionals and its options; a line it does not take throws `TaskUsageError`. */
export function parseTaskArguments(argv: readonly string[]) {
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
  const command = TASK_COMMANDS.find((known) => known === word);
  if (command === undefined)
    throw new TaskUsageError(
      word === undefined ? 'no command' : `unknown command: ${word}`,
    );
  for (const given of Object.keys(parsed.values))
    if (!['as', 'json', 'help', ...TAKES[command]].includes(given))
      throw new TaskUsageError(`devkit task ${command} takes no --${given}`);
  return { command, rest, values: parsed.values };
}
export type TaskArguments = ReturnType<typeof parseTaskArguments>;

export function owed(
  values: TaskArguments['values'],
  name: 'title' | 'description' | 'category' | 'priority' | 'reason' | 'until' | 'run',
) {
  const value = values[name]?.trim();
  if (!value) throw new TaskUsageError(`--${name} is required`);
  return value;
}

export function onlyTask({ command, rest }: TaskArguments): string {
  const [task] = rest;
  if (
    task === undefined ||
    (command !== 'tick' && command !== 'written' && rest.length > 1)
  )
    throw new TaskUsageError(
      `devkit task ${command} takes one ${command === 'new' ? 'name' : 'task'}`,
    );
  return task;
}

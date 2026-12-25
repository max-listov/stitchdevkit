import {
  formatRunSeconds,
  type RunTime,
  slowerSteps,
  type UsualRunTime,
} from '../../../src/run-times.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { type NodeRunHistory, readNodeRunHistory } from '../run/run-history.ts';
import { RunLabelSchema, RunProjectSchema } from './run-place-args.ts';

const DEFAULT_LIMIT = 10;
const LONGEST_STEPS = 3;

const USAGE =
  'Usage: devkit run history [--label <name>] [--project <id> | --all-projects] [--limit <1-2000>] [--json]\n' +
  'With --label: its last runs, their longest steps and the usual time. Without it: every label. The project is the one of this directory.';

interface HistoryArguments {
  label?: string;
  project?: string;
  allProjects: boolean;
  limit: number;
  json: boolean;
}

function parseHistoryArguments(args: readonly string[]): HistoryArguments {
  const parsed: HistoryArguments = {
    allProjects: false,
    limit: DEFAULT_LIMIT,
    json: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (name === '--json') parsed.json = true;
    else if (name === '--all-projects') parsed.allProjects = true;
    else {
      const value = args[++index];
      if (name === '--label' && RunLabelSchema.safeParse(value).success)
        parsed.label = value;
      else if (name === '--project' && RunProjectSchema.safeParse(value).success)
        parsed.project = value;
      else if (
        name === '--limit' &&
        /^[1-9]\d{0,3}$/u.test(value ?? '') &&
        Number(value) <= 2_000
      )
        parsed.limit = Number(value);
      else
        throw new Error(
          `refused: ${[name, value].filter((part) => part !== undefined).join(' ')}`,
        );
    }
  }
  if (parsed.allProjects && parsed.project !== undefined)
    throw new Error('--project and --all-projects are one choice');
  return parsed;
}

function rows(cells: readonly (readonly string[])[]): string[] {
  const widths = (cells[0] ?? []).map((_, column) =>
    Math.max(...cells.map((row) => (row[column] ?? '').length)),
  );
  return cells.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd(),
  );
}

const minuteOf = (instant: string): string =>
  `${instant.slice(0, 16).replace('T', ' ')}Z`;

const outcomeOf = ({ status, failedStep }: RunTime): string =>
  status === 'failed' && failedStep !== null ? `failed at ${failedStep}` : status;

/** Who started a run, by the shortest name that tells one from another. */
function starterOf({ actor }: RunTime): string {
  switch (actor?.kind) {
    case 'agent':
      return actor.address ?? actor.title ?? actor.harness;
    case 'human':
      return actor.name;
    case 'ci':
      return actor.workflow ?? actor.provider;
    default:
      return actor?.kind ?? '-';
  }
}

/** The longest steps of a run, the ones that are slower than usual with their usual time. */
function stepsOf(run: RunTime, usual: UsualRunTime | null): string {
  const slower = new Map(
    (usual === null ? [] : slowerSteps(run, usual)).map((step) => [step.name, step]),
  );
  return run.steps
    .flatMap(({ name, durationMs }) =>
      durationMs === null ? [] : [{ name, durationMs }],
    )
    .sort((left, right) => right.durationMs - left.durationMs)
    .slice(0, LONGEST_STEPS)
    .map(({ name, durationMs }) => {
      const usually = slower.get(name)?.usualMs;
      return `${name} ${formatRunSeconds(durationMs)}${usually === undefined ? '' : ` (usually ${formatRunSeconds(usually)})`}`;
    })
    .join(', ');
}

const titleOf = ({ label, project }: NodeRunHistory): string =>
  `${label} · ${project ?? 'no project'}`;

const usualOf = (usual: UsualRunTime | null): string =>
  usual === null ? 'too few runs' : formatRunSeconds(usual.durationMs);

function describeLabel(history: NodeRunHistory): string[] {
  const { usual, runs, totalRuns, unreadable } = history;
  return [
    `${titleOf(history)}: ${totalRuns} run(s)`,
    usual === null
      ? 'usual time: fewer than three passed runs to say'
      : `usual time: ${formatRunSeconds(usual.durationMs)}, the median of the last ${usual.runs} passed runs`,
    ...rows([
      ['ended', 'time', 'outcome', 'by', 'longest steps'],
      ...runs.map((run) => [
        minuteOf(run.finishedAt),
        formatRunSeconds(run.durationMs),
        outcomeOf(run),
        starterOf(run),
        stepsOf(run, usual),
      ]),
    ]),
    ...(unreadable > 0 ? [`${unreadable} kept line(s) could not be read`] : []),
  ];
}

function describeLabels(histories: readonly NodeRunHistory[]): string[] {
  return rows([
    ['label', 'project', 'runs', 'usual', 'last', 'ended'],
    ...histories.flatMap(({ label, project, totalRuns, usual, runs: [last] }) =>
      last === undefined
        ? []
        : [
            [
              label,
              project ?? '-',
              String(totalRuns),
              usualOf(usual),
              `${formatRunSeconds(last.durationMs)}${last.status === 'passed' ? '' : ` ${last.status}`}`,
              minuteOf(last.finishedAt),
            ],
          ],
    ),
  ]);
}

/** `devkit run history`: the last runs of a label, or every label of a project. */
export async function runHistoryCli(
  args: readonly string[],
  io: {
    write: (line: string) => void;
    writeError: (line: string) => void;
    cwd?: string;
    progressRoot?: string;
  },
): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    io.write(USAGE);
    return 0;
  }
  let parsed: HistoryArguments;
  try {
    parsed = parseHistoryArguments(args);
  } catch (error) {
    io.writeError(`${USAGE}\n${error instanceof Error ? error.message : String(error)}`);
    return 64;
  }
  const own = parsed.project ?? (await passportProjectOf(io.cwd ?? process.cwd()));
  const project = parsed.allProjects || own === null ? undefined : own;
  const histories = await readNodeRunHistory({
    ...(parsed.label === undefined ? {} : { label: parsed.label }),
    ...(project === undefined ? {} : { project }),
    ...(io.progressRoot === undefined ? {} : { progressRoot: io.progressRoot }),
    limit: parsed.limit,
  });
  if (parsed.json) {
    io.write(JSON.stringify({ schema: 'run-history/v1', histories }, null, 2));
    return 0;
  }
  if (histories.length === 0) {
    io.write(
      `no finished run is kept for ${parsed.label ?? 'any label'}${project === undefined ? '' : ` of ${project}; --all-projects looks beyond it`}`,
    );
    return 0;
  }
  if (parsed.label === undefined)
    for (const line of describeLabels(histories)) io.write(line);
  else
    for (const [index, history] of histories.entries())
      for (const line of [...(index > 0 ? [''] : []), ...describeLabel(history)])
        io.write(line);
  return 0;
}

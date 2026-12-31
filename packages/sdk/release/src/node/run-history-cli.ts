import {
  describeOutOfTurn,
  describeUndeclaredResource,
  formatRunSeconds,
  type RunTime,
  slowerSteps,
  type UsualRunTime,
} from '../../../src/run-times.ts';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { percent } from '../run/compressor-hold.ts';
import { type NodeRunHistory, readNodeRunHistory } from '../run/run-history.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import { actorName, minuteOf, rows } from './history-table.ts';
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

export function parseHistoryArguments(args: readonly string[]): HistoryArguments {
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

const outcomeOf = ({ status, failedStep }: RunTime): string =>
  status === 'failed' && failedStep !== null ? `failed at ${failedStep}` : status;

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

/** How long a run stood in the line; a run that takes no place, or kept no time of it, has none. */
const waitedOf = ({ queuedAt, startedAt }: RunTime): string =>
  queuedAt === null
    ? '-'
    : formatRunSeconds(Math.max(0, Date.parse(startedAt) - Date.parse(queuedAt)));

const titleOf = ({ label, project, repository }: NodeRunHistory): string =>
  `${label} · ${project ?? 'no project'}${repository === null ? '' : ` · ${repository}`}`;

const usualOf = (usual: UsualRunTime | null): string =>
  usual === null ? 'too few runs' : formatRunSeconds(usual.durationMs);

function describeLabel(history: NodeRunHistory): string[] {
  const {
    usual,
    runs,
    totalRuns,
    unreadable,
    oldestStartedAt,
    olderMayBeDropped,
    flakes,
  } = history;
  return [
    `${titleOf(history)}: ${totalRuns} run(s) since ${minuteOf(oldestStartedAt)}${olderMayBeDropped ? ', earlier ones may have been dropped' : ''}`,
    usual === null
      ? 'usual time: fewer than three passed runs to say'
      : `usual time: ${formatRunSeconds(usual.durationMs)}, the median of the last ${usual.runs} passed runs`,
    ...rows([
      ['ended', 'in line', 'time', 'outcome', 'by', 'longest steps'],
      ...runs.map((run) => [
        minuteOf(run.finishedAt),
        waitedOf(run),
        formatRunSeconds(run.durationMs),
        outcomeOf(run),
        actorName(run.actor),
        stepsOf(run, usual),
      ]),
    ]),
    ...runs.flatMap((run) =>
      run.outOfTurn === null
        ? []
        : [
            `${minuteOf(run.finishedAt)} ${sanitizeTerminalText(describeOutOfTurn(run.outOfTurn))}`,
          ],
    ),
    ...runs.flatMap((run) =>
      (run.undeclaredResources ?? []).map(
        (used) =>
          `${minuteOf(run.finishedAt)} ${sanitizeTerminalText(describeUndeclaredResource(used))}`,
      ),
    ),
    ...runs.flatMap(({ finishedAt, compressedMemory }) =>
      compressedMemory?.stoppedAt === undefined
        ? []
        : [
            `${minuteOf(finishedAt)} the run was stopped to keep the machine up: ${percent(compressedMemory.stoppedAt)} of the room for compressed memory was taken`,
          ],
    ),
    ...(flakes.length > 0
      ? [
          `flakes: ${flakes.length} run(s) ended otherwise than the last one on the same files, the last of them ${flakes[0]?.status} at ${minuteOf(flakes[0]?.at ?? '')}`,
        ]
      : []),
    ...(unreadable > 0 ? [`${unreadable} kept line(s) could not be read`] : []),
  ];
}

function describeLabels(histories: readonly NodeRunHistory[]): string[] {
  return rows([
    ['label', 'project', 'repository', 'runs', 'usual', 'last', 'ended'],
    ...histories.flatMap(
      ({ label, project, repository, totalRuns, usual, runs: [last] }) =>
        last === undefined
          ? []
          : [
              [
                label,
                project ?? '-',
                repository ?? '-',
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
    onStepOutput?: StepOutputObserver;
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
  io.onStepOutput?.({
    labels: histories.length,
    runs: histories.reduce((sum, entry) => sum + entry.totalRuns, 0),
    items: histories.map((entry) => ({
      label: entry.label,
      runs: entry.totalRuns,
      lastStatus: entry.runs[0]?.status ?? 'none',
    })),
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

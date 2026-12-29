import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { documentStamp } from '../../../quality/src/document-stamp.ts';
import {
  resolveDocumentStampZone,
  type StampEnvironment,
} from '../../../quality/src/document-stamp-zone.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { formatRunSeconds, type RunTime, RunTimeSchema } from '../../../src/run-times.ts';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';
import { rows } from '../node/history-table.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import {
  DeliveryNameSchema,
  type DeliveryStageName,
  type NodeDelivery,
} from './delivery-contract.ts';
import {
  type DeliveryNode,
  DeliveryRefusedError,
  endDelivery,
  labelsWithoutRuns,
  openDelivery,
  readNodeDeliveries,
  startDelivery,
} from './delivery-store.ts';
import { resolveRunActor } from './run-origin.ts';

const USAGE = [
  'Usage: devkit delivery start <product> [--machine <name>] [--label <run label>]… [--since <instant>] [--first]',
  '       devkit delivery end <product> --build <build> [--machine <name>] [--at <instant>] [--runs <file|->]',
  '       devkit delivery stop <product> --reason <why> [--machine <name>] [--at <instant>] [--runs <file|->]',
  '       devkit delivery show [<product>] [--machine <name>] [--limit <1-100>] [--all-projects]',
  'Each takes [--project <id>] and [--json]. The project is the one of this directory.',
  'A delivery is the time from the start until the product is installed. Its runs are those with a --label of it and those that name it (devkit run --delivery <product>); --label and --machine stay as they were in the last delivery of the product.',
  '--first: until the delivery ends, the runs that name it go before the others in the line of this machine. A run that waited longer than the setting delivery-wait-limit (20 minutes) takes the next place before them. It is said of each delivery anew.',
  '--runs: the runs another machine kept of it, as `devkit run history --json --limit 2000` prints them there.',
  '`devkit task delivered --from …` ends the open delivery of the same product and machine by itself.',
].join('\n');

const USAGE_EXIT = 64;
const DEFAULT_LIMIT = 5;
const LONGEST_PAUSES = 3;

const TITLES: Readonly<Record<DeliveryStageName, string>> = {
  queue: 'waiting in line',
  build: 'build',
  'first-pass': 'first pass of checks',
  'repeat-after-red': 'repeats after red',
  repeat: 'repeats without a red',
  install: 'install',
  pause: 'pause, nothing ran',
};

const COMMANDS = {
  start: ['project', 'machine', 'label', 'since'],
  end: ['project', 'machine', 'build', 'at', 'runs'],
  stop: ['project', 'machine', 'reason', 'at', 'runs'],
  show: ['project', 'machine', 'limit'],
} as const;
type DeliveryCommand = keyof typeof COMMANDS;

class DeliveryUsageError extends Error {}

interface Parsed {
  readonly command: DeliveryCommand;
  readonly product: string | undefined;
  readonly values: ReadonlyMap<string, readonly string[]>;
  readonly allProjects: boolean;
  readonly goesFirst: boolean;
  readonly json: boolean;
}

const isCommand = (word: string | undefined): word is DeliveryCommand =>
  word !== undefined && Object.hasOwn(COMMANDS, word);

function parse(args: readonly string[]): Parsed {
  const [command, ...rest] = args;
  if (!isCommand(command))
    throw new DeliveryUsageError(
      command === undefined ? 'say what to do' : `there is no command ${command}`,
    );
  const known: readonly string[] = COMMANDS[command];
  const values = new Map<string, string[]>();
  let product: string | undefined;
  let allProjects = false;
  let goesFirst = false;
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index] ?? '';
    if (word === '--json') json = true;
    else if (word === '--all-projects' && command === 'show') allProjects = true;
    else if (word === '--first' && command === 'start') goesFirst = true;
    else if (word.startsWith('--')) {
      const name = word.slice(2);
      const value = rest[++index];
      if (!known.includes(name))
        throw new DeliveryUsageError(`devkit delivery ${command} has no ${word}`);
      if (value === undefined || value === '' || value.startsWith('--'))
        throw new DeliveryUsageError(`${word} needs a value`);
      const said = values.get(name) ?? [];
      if (said.length > 0 && name !== 'label')
        throw new DeliveryUsageError(`${word} is said once`);
      values.set(name, [...said, value]);
    } else if (product === undefined) product = word;
    else throw new DeliveryUsageError(`one product at a time, not ${word}`);
  }
  if (allProjects && values.has('project'))
    throw new DeliveryUsageError('--project and --all-projects are one choice');
  return { command, product, values, allProjects, goesFirst, json };
}

function nameOf(what: string, value: string): string {
  if (!DeliveryNameSchema.safeParse(value).success)
    throw new DeliveryUsageError(
      `${what} is a name of letters, digits, ".", "_" and "-", not ${value}`,
    );
  return value;
}

function instantOf(flag: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const at = new Date(value);
  if (!OffsetInstantSchema.safeParse(value).success || at.getTime() > Date.now())
    throw new DeliveryUsageError(
      `${flag} is a past instant with its offset (2026-01-31T10:00:00+04:00), not ${value}`,
    );
  return at;
}

const ToldRunsSchema = z.object({
  histories: z.array(z.object({ runs: z.array(RunTimeSchema) })),
});

async function runsFrom(
  cwd: string,
  file: string | undefined,
  readStdin: () => Promise<string>,
): Promise<RunTime[]> {
  if (file === undefined) return [];
  const text =
    file === '-' ? await readStdin() : await readFile(path.resolve(cwd, file), 'utf8');
  const read = ToldRunsSchema.safeParse(parseJsonOrNull(text));
  if (!read.success)
    throw new DeliveryUsageError(
      `--runs is what \`devkit run history --json\` prints: ${z.prettifyError(read.error)}`,
    );
  return read.data.histories.flatMap(({ runs }) => runs);
}

/** This machine by its own name, as a name a delivery may have. */
function thisMachine(): string {
  const name = os
    .hostname()
    .replace(/\.local$/, '')
    .replaceAll(/[^A-Za-z0-9._-]/g, '-');
  return DeliveryNameSchema.safeParse(name).success ? name : 'this-machine';
}

const plain = (text: string): string => sanitizeTerminalText(text);

/** An instant as the owner's clock shows it, with its offset. */
type Clock = (instant: string) => string;

/**
 * The clock of the owner file, or of the machine without one. Whoever reads how long a delivery took remembers the
 * hours of the day, and a server keeps UTC.
 */
export async function deliveryClock(environment: StampEnvironment): Promise<Clock> {
  const { zone } = await resolveDocumentStampZone({
    file: 'delivery',
    governing: null,
    environment,
  });
  return (instant) => documentStamp(new Date(instant), zone);
}

function stateLine(delivery: NodeDelivery, clock: Clock): string {
  const { product, machine, project, state, startedAt, endedAt, build, reason } =
    delivery;
  const goesFirst = delivery.goesFirst && state === 'open';
  const said =
    state === 'open'
      ? 'goes on'
      : state === 'installed'
        ? `installed ${clock(endedAt ?? startedAt)}${build === null ? '' : `, build ${plain(build)}`}`
        : `broken off ${clock(endedAt ?? startedAt)}${reason === null ? '' : `: ${plain(reason)}`}`;
  return `${product} to ${machine} · ${project}${goesFirst ? ', goes first' : ''}: started ${clock(startedAt)}, ${said}, ${formatRunSeconds(delivery.durationMs)}`;
}

const partOf = (durationMs: number, whole: number): string =>
  durationMs === 0
    ? '-'
    : `${formatRunSeconds(durationMs)} (${Math.round((durationMs / Math.max(1, whole)) * 100)}%)`;

/** Of the time in line, the part spent behind its own runs, behind those of others, and behind nobody knows whom. */
const WAITED = [
  ['for its own runs', 'ownMs'],
  ['for the runs of others', 'othersMs'],
  ['for whom is not known', 'unknownMs'],
] as const;

function waitingRows(deliveries: readonly NodeDelivery[]): string[][] {
  const inLine = ({ stages }: NodeDelivery) =>
    stages.find(({ stage }) => stage === 'queue')?.durationMs ?? 0;
  if (deliveries.every((delivery) => inLine(delivery) === 0)) return [];
  return WAITED.filter(
    ([, part]) =>
      part !== 'unknownMs' ||
      deliveries.some(({ waiting }) => (waiting?.[part] ?? 0) > 0),
  ).map(([title, part]) => [
    `  ${title}`,
    ...deliveries.map((delivery) =>
      delivery.waiting === null && inLine(delivery) > 0
        ? 'unknown'
        : partOf(delivery.waiting?.[part] ?? 0, delivery.durationMs),
    ),
  ]);
}

/** More names than this say less in one line; `--json` has them all. */
const SHOWN_OTHERS = 5;

function othersLine({ waiting }: NodeDelivery): string[] {
  const others = waiting?.others ?? [];
  if (others.length === 0) return [];
  const named = others
    .slice(0, SHOWN_OTHERS)
    .map(({ project, label, resource, durationMs }) => {
      const who = label === null ? 'something outside the line' : plain(label);
      const of = project === null ? '' : ` of ${plain(project)}`;
      const held = resource === null ? '' : ` with ${plain(resource)}`;
      return `${who}${of}${held} ${formatRunSeconds(durationMs)}`;
    });
  const more = others.length - named.length;
  return [
    `waited for others: ${named.join('; ')}${more > 0 ? `; and ${more} more` : ''}`,
  ];
}

/** Day and minute: the offset stands in the line above the table. */
const columnOf = ({ state, startedAt, endedAt }: NodeDelivery, clock: Clock): string =>
  state === 'open'
    ? 'now'
    : `${clock(endedAt ?? startedAt).slice(5, 16)}${state === 'broken-off' ? ' broken off' : ''}`;

function lossLine({ biggestLoss, stages }: NodeDelivery): string {
  if (biggestLoss === null) return 'biggest loss: none';
  const { stage, lostMs, whole } = biggestLoss;
  const longest = stages.find((one) => one.stage === stage)?.longest ?? null;
  return `biggest loss: ${TITLES[stage]}, ${formatRunSeconds(lostMs)}${whole ? '' : ' over the shortest one of the earlier deliveries'}${longest === null ? '' : `, the most of it ${plain(longest.label)}`}`;
}

/** Whether an installed delivery took longer than the installed one before it, and which stage changed the most. */
function againstEarlier([last, ...earlier]: readonly NodeDelivery[]): string[] {
  const before = earlier.find(({ state }) => state === 'installed');
  if (last?.state !== 'installed' || before === undefined) return [];
  const differenceMs = last.durationMs - before.durationMs;
  if (differenceMs === 0) return ['as long as the delivery before it'];
  const longer = differenceMs > 0;
  const [most] = last.stages
    .map(({ stage, durationMs }) => {
      const was = before.stages.find((one) => one.stage === stage)?.durationMs ?? 0;
      return { stage, changedMs: longer ? durationMs - was : was - durationMs };
    })
    .sort((left, right) => right.changedMs - left.changedMs);
  const word = longer ? 'longer' : 'shorter';
  return [
    `${formatRunSeconds(Math.abs(differenceMs))} ${word} than the delivery before it${most === undefined ? '' : `, the most in ${TITLES[most.stage]}: ${formatRunSeconds(most.changedMs)} ${word}`}`,
  ];
}

/** The last delivery of a product to a machine, its stages beside those of the ones before it. */
export function describeDeliveries(
  deliveries: readonly NodeDelivery[],
  clock: Clock,
): string[] {
  const [last] = deliveries;
  if (last === undefined) return [];
  const pauses = last.spans
    .filter(({ stage }) => stage === 'pause')
    .map(({ startedAt, finishedAt }) => ({
      startedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    }))
    .sort((left, right) => right.durationMs - left.durationMs)
    .slice(0, LONGEST_PAUSES);
  const runs = last.stages.some((stage) => stage.runs > 0);
  return [
    stateLine(last, clock),
    ...rows([
      ['stage', ...deliveries.map((delivery) => columnOf(delivery, clock))],
      ...last.stages.flatMap(({ stage }) => [
        [
          TITLES[stage],
          ...deliveries.map((delivery) =>
            partOf(
              delivery.stages.find((one) => one.stage === stage)?.durationMs ?? 0,
              delivery.durationMs,
            ),
          ),
        ],
        ...(stage === 'queue' ? waitingRows(deliveries) : []),
      ]),
      ['whole', ...deliveries.map(({ durationMs }) => formatRunSeconds(durationMs))],
    ]),
    ...againstEarlier(deliveries),
    lossLine(last),
    ...othersLine(last),
    ...(pauses.length === 0
      ? []
      : [
          `longest pauses: ${pauses.map(({ startedAt, durationMs }) => `${formatRunSeconds(durationMs)} from ${clock(startedAt)}`).join(', ')}`,
        ]),
    ...(runs
      ? []
      : [
          `no run belongs to it: ${last.labels.length === 0 ? 'it names no --label' : `none of ${last.labels.map(plain).join(', ')} ran`}, and no run named it with --delivery`,
        ]),
  ];
}

export interface DeliveryCliIo extends DeliveryNode {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly readStdin?: () => Promise<string>;
}

async function run(parsed: Parsed, io: DeliveryCliIo) {
  const { command, values } = parsed;
  const one = (name: string): string | undefined => values.get(name)?.[0];
  const project = one('project') ?? (await passportProjectOf(io.cwd));
  const product =
    parsed.product === undefined ? undefined : nameOf('the product', parsed.product);
  const said = one('machine');
  const machine = said === undefined ? undefined : nameOf('--machine', said);
  const where = machine === undefined ? {} : { machine };
  const lines: string[] = [];
  const clock = await deliveryClock(io.environment);
  if (command === 'show') {
    const limit = one('limit') ?? String(DEFAULT_LIMIT);
    if (!/^(?:[1-9]\d?|100)$/.test(limit))
      throw new DeliveryUsageError('--limit is a number from 1 to 100');
    const answer = await readNodeDeliveries({
      ...io,
      ...(parsed.allProjects || project === null ? {} : { project }),
      ...(product === undefined ? {} : { product }),
      ...where,
      limit: Number(limit),
    });
    const groups = Map.groupBy(
      answer.deliveries,
      (delivery) => `${delivery.project} ${delivery.product} ${delivery.machine}`,
    );
    for (const group of groups.values())
      lines.push(...(lines.length > 0 ? [''] : []), ...describeDeliveries(group, clock));
    if (groups.size === 0)
      lines.push(
        `no delivery${product === undefined ? '' : ` of ${product}`} is kept${project === null || parsed.allProjects ? '' : ` for ${project}`}; start one with \`devkit delivery start <product>\``,
      );
    for (const name of answer.unreadable) lines.push(`cannot be read: ${name}`);
    return { answer, lines };
  }
  if (product === undefined)
    throw new DeliveryUsageError(`devkit delivery ${command} names the product`);
  if (project === null)
    throw new DeliveryUsageError(
      'this directory belongs to no project; name one with --project',
    );
  const id = await (async (): Promise<string> => {
    if (command === 'start') {
      const since = instantOf('--since', one('since'));
      const labels = values.get('label');
      const started = await startDelivery(
        {
          project,
          product,
          ...where,
          thisMachine: thisMachine(),
          ...(labels === undefined ? {} : { labels }),
          ...(since === undefined ? {} : { since }),
          goesFirst: parsed.goesFirst,
          startedBy: await resolveRunActor({ env: io.environment }),
        },
        io,
      );
      lines.push(
        `${product} to ${started.machine}: the delivery is open since ${clock(started.startedAt)}`,
        started.labels.length === 0
          ? `its runs are those that name it: devkit run --delivery ${product} …`
          : `its runs: ${started.labels.map(plain).join(', ')}, and those with --delivery ${product}`,
      );
      if (started.goesFirst)
        lines.push(
          `until it ends, the runs with --delivery ${product} go before the others on this machine; those that it has by a label alone wait in turn`,
        );
      const unknown = await labelsWithoutRuns(started, io);
      if (unknown.length > 0)
        lines.push(
          `no run of ${project} with the label ${unknown.map(plain).join(', ')} is kept on this machine: is it spelt as in \`devkit run history\`?`,
        );
      return started.id;
    }
    const build = one('build');
    const reason = one('reason');
    if (command === 'end' && build === undefined)
      throw new DeliveryUsageError('devkit delivery end needs --build <build>');
    if (command === 'stop' && reason === undefined)
      throw new DeliveryUsageError('devkit delivery stop needs --reason <why>');
    const at = instantOf('--at', one('at'));
    const runs = await runsFrom(
      io.cwd,
      one('runs'),
      io.readStdin ?? (() => Bun.stdin.text()),
    );
    const open = await openDelivery({ project, product, ...where }, io);
    await endDelivery(
      open,
      {
        state: command === 'end' ? 'installed' : 'broken-off',
        ...(at === undefined ? {} : { at }),
        ...(build === undefined ? {} : { build }),
        ...(reason === undefined ? {} : { reason }),
        runs,
      },
      io,
    );
    return open.id;
  })();
  const all = await readNodeDeliveries({ ...io, project, product, ...where });
  const changed = all.deliveries.find((delivery) => delivery.id === id);
  if (command !== 'start' && changed !== undefined)
    lines.push(
      ...describeDeliveries(
        all.deliveries
          .filter(
            (delivery) =>
              delivery.machine === changed.machine &&
              delivery.startedAt <= changed.startedAt,
          )
          .slice(0, DEFAULT_LIMIT),
        clock,
      ),
    );
  return {
    answer: { ...all, deliveries: changed === undefined ? [] : [changed] },
    lines,
  };
}

/** `devkit delivery`: how long a product took from the change to the machine, stage by stage. */
export async function runDeliveryCli(
  args: readonly string[],
  io: DeliveryCliIo,
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    io.out(USAGE);
    return 0;
  }
  try {
    const parsed = parse(args);
    const { answer, lines } = await run(parsed, io);
    if (parsed.json) io.out(JSON.stringify(answer, null, 2));
    else for (const line of lines) io.out(line);
    return 0;
  } catch (error) {
    if (error instanceof DeliveryUsageError) {
      io.err(`${error.message}\n${USAGE}`);
      return USAGE_EXIT;
    }
    if (!(error instanceof DeliveryRefusedError)) throw error;
    io.err(error.message);
    return 1;
  }
}

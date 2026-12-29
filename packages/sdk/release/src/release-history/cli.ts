import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { formatRunSeconds } from '../../../src/run-times.ts';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { actorName, minuteOf, rows } from '../node/history-table.ts';
import { ReleaseNodeIdSchema } from '../node/identity.ts';
import {
  NodeCliUsageError,
  type NodeOptionKind,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import {
  isOneReleaseQuestion,
  MAX_RELEASE_PAGE,
  type NodeRelease,
  type NodeReleaseHistoryPageWriter,
  type NodeReleaseHistoryReadInput,
  NodeReleaseKindSchema,
  NodeReleaseOutcomeSchema,
  type NodeReleaseSummaryWriter,
  ReleaseHistoryCursorSchema,
  ReleaseHistoryMarkSchema,
} from './contract.ts';
import { readNodeRelease, readNodeReleases } from './read.ts';
import {
  acceptTransferredReleases,
  parseTransferredReleases,
  type ReleaseHistoryPlace,
} from './transfer.ts';

const USAGE = [
  'usage: devkit release-history [list|show|accept] [options]',
  'subcommands:',
  '  list   [--project <id>] [--kind <deployment|publication>] [--outcome <name,name>] [--version <v>]',
  '         [--since <date>] [--until <date>] [--node <name> | --all-nodes] [--limit <1-500>] [--cursor <next> | --after <mark|start>] [--json]',
  '         the releases of this machine, newest first, with how many there are in all;',
  '         with --after, what changed since the mark of an earlier page, the oldest change first',
  '  show   <id> [--json]',
  '         one release: its outcome, its stages and what went into it',
  '  accept <file> --from <who> [--dry-run] [--json]',
  '         take in the releases another keeper has, one JSON object to a line',
  'exit: 0 answered, 1 no such release or it failed, 2 invalid arguments',
].join('\n');

const LIST_OPTIONS: Readonly<Record<string, NodeOptionKind>> = {
  '--project': 'string',
  '--kind': 'string',
  '--outcome': 'string',
  '--version': 'string',
  '--since': 'string',
  '--until': 'string',
  '--node': 'string',
  '--all-nodes': 'flag',
  '--limit': 'integer',
  '--cursor': 'string',
  '--after': 'string',
  '--json': 'flag',
};

const Text = z.string().trim().min(1);
const DateSchema = z
  .union([z.iso.date(), OffsetInstantSchema], {
    error: 'takes a date like 2026-12-26 or an instant like 2026-12-26T09:00:00Z',
  })
  .transform((text) => new Date(text).toISOString());
/** `start` asks for every release there is; a program that has seen nothing yet has no mark. */
const AfterSchema = z.union([
  z.literal('start').transform(() => null),
  ReleaseHistoryMarkSchema,
]);
const OutcomesSchema = z
  .string()
  .transform((text) => text.split(','))
  .pipe(z.array(NodeReleaseOutcomeSchema));

const placeOf = ({ identity }: NodeReleaseSummaryWriter | NodeRelease): string =>
  'registry' in identity
    ? `${identity.packageName} → ${identity.registry}`
    : `${identity.deploymentId} · ${identity.environment}`;

const timeOf = ({ durationMs }: NodeReleaseSummaryWriter | NodeRelease): string =>
  durationMs === null ? '-' : formatRunSeconds(durationMs);

const outcomeOf = ({ outcome, stage }: NodeReleaseSummaryWriter | NodeRelease): string =>
  outcome === 'failed' && stage !== null ? `failed at ${stage}` : outcome;

const firstLine = (text: string | null): string => text?.split('\n', 1)[0] ?? '';

function describePage(page: NodeReleaseHistoryPageWriter, changes: boolean): string[] {
  if (page.completeSince === null)
    return [
      'this machine keeps no history of its releases yet: its node service begins one when it starts',
    ];
  const { releases, total, oldestAt, nextCursor, mark } = page;
  return [
    `${total} release(s)${oldestAt === null ? '' : `, the oldest of ${minuteOf(oldestAt)}`}; nothing is missing since ${minuteOf(page.completeSince)}`,
    ...(releases.length === 0
      ? []
      : rows([
          [
            'started',
            'project',
            'where',
            'version',
            'outcome',
            'time',
            'by',
            'id',
            'why',
          ],
          ...releases.map((release) => [
            minuteOf(release.startedAt),
            release.identity.projectId,
            `${placeOf(release)}${release.node === null ? '' : ` @ ${release.node}`}`,
            release.version ?? release.sha.slice(0, 12),
            outcomeOf(release),
            timeOf(release),
            actorName(release.actor),
            release.id,
            firstLine(release.reason),
          ]),
        ])),
    ...(nextCursor === null
      ? []
      : [`${releases.length} shown; the next page: --cursor ${nextCursor}`]),
    ...(changes ? [`what changes next: --after ${mark}`] : []),
  ];
}

function spentOn({ timing }: NodeRelease): string | null {
  if (timing === null) return null;
  const parts: [string, number | null][] = [
    ['gates', timing.gateMs],
    ['build', timing.buildMs],
    ['publish', timing.publishMs],
    ['deploy', timing.deployMs],
  ];
  return (
    parts
      .flatMap(([name, ms]) => (ms === null ? [] : [`${name} ${formatRunSeconds(ms)}`]))
      .join(', ') || null
  );
}

const downtimeOf = ({ availability }: NodeRelease): string | null =>
  availability === null
    ? null
    : availability.interruptionMs === null
      ? availability.status
      : `at most ${formatRunSeconds(availability.interruptionMs)}`;

const migrationsOf = ({ migrations }: NodeRelease): string | null =>
  migrations === null
    ? null
    : migrations.count === null
      ? `${migrations.status}${migrations.reason === null ? '' : `: ${migrations.reason}`}`
      : `${migrations.count} migration(s)${migrations.names.length === 0 ? '' : `: ${migrations.names.join(', ')}`}`;

const recoveryOf = ({ recovery }: NodeRelease): string | null =>
  recovery === null ? null : [recovery.state, ...recovery.reasons].join(', ');

function describeRelease(release: NodeRelease): string[] {
  const facts: [string, string | null][] = [
    ['outcome', outcomeOf(release)],
    ['why', release.reason],
    ['version', release.version],
    ['repository', release.repository ?? null],
    ['release', release.releaseUrl ?? null],
    ['commit', release.sha],
    ['', release.commitSubject],
    ['before it', release.previousSha],
    ['machine', release.node],
    ['started', minuteOf(release.startedAt)],
    ['time', timeOf(release)],
    ['spent on', spentOn(release)],
    ['downtime', downtimeOf(release)],
    ['database', migrationsOf(release)],
    ['recovery', recoveryOf(release)],
    ['by', actorName(release.actor)],
    ['purpose', release.purpose],
    ['tasks', release.workItems.map(({ workItemId }) => workItemId).join(', ') || null],
    [
      'handed over',
      release.transferred &&
        `by ${release.transferred.from}, ${minuteOf(release.transferred.at)}`,
    ],
  ];
  return [
    `${release.kind} ${release.id}: ${release.identity.projectId}, ${placeOf(release)}`,
    ...facts.flatMap(([name, value]) =>
      (value ?? '')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line, index) => `  ${(index === 0 ? name : '').padEnd(12)}${line}`),
    ),
    ...release.stages.map(
      ({ name, state, durationMs }) =>
        `  ${state === 'failed' ? '✗' : state === 'running' ? '…' : '✓'} ${name}${durationMs === null ? '' : ` ${formatRunSeconds(durationMs)}`}`,
    ),
    ...release.contents.flatMap(({ unit, version, summary, notes }) => [
      `  ${unit} ${version}${summary === null ? '' : `: ${summary}`}`,
      ...(notes === null ? [] : notes.split('\n').map((line) => `    ${line}`.trimEnd())),
    ]),
  ];
}

/** The one word a subcommand takes before its options. */
function subjectOf(args: readonly string[], what: string): [string, string[]] {
  const [subject, ...rest] = args;
  if (subject === undefined || subject.startsWith('-'))
    throw new NodeCliUsageError(`${what} is required\n${USAGE}`, null);
  return [subject, rest];
}

/** `devkit release-history <list|show|accept>`: what this machine released, without a term. */
export async function runReleaseHistoryCli(input: {
  args: readonly string[];
  write: (line: string) => void;
  onStepOutput?: StepOutputObserver;
  /** The history to work on; the one of this machine without it. */
  place?: ReleaseHistoryPlace;
}): Promise<number> {
  if (input.args.some((token) => token === '--help' || token === '-h'))
    throw new NodeCliUsageError(USAGE, null, true);
  const [first, ...others] = input.args;
  const listed = first === undefined || first.startsWith('-');
  const subcommand = listed ? 'list' : first;
  const args = listed ? [...input.args] : others;
  const answer = (json: boolean, value: unknown, lines: () => string[]): void => {
    if (json) input.write(JSON.stringify(value));
    else for (const line of lines()) input.write(sanitizeTerminalText(line));
  };

  if (subcommand === 'list') {
    const options = parseFixedNodeReleaseArguments(args, LIST_OPTIONS, 'list');
    const text = (name: string) => nodeOption(Text.optional(), options, name);
    const question: NodeReleaseHistoryReadInput = {
      project: text('--project'),
      version: text('--version'),
      kind: nodeOption(NodeReleaseKindSchema.optional(), options, '--kind'),
      outcomes: nodeOption(OutcomesSchema.optional(), options, '--outcome'),
      since: nodeOption(DateSchema.optional(), options, '--since'),
      until: nodeOption(DateSchema.optional(), options, '--until'),
      limit: nodeOption(z.number().max(MAX_RELEASE_PAGE).optional(), options, '--limit'),
      cursor: nodeOption(ReleaseHistoryCursorSchema.optional(), options, '--cursor'),
      after: nodeOption(AfterSchema.optional(), options, '--after'),
      node: nodeOption(ReleaseNodeIdSchema.optional(), options, '--node'),
      allNodes: options['--all-nodes'] === true,
    };
    if (!isOneReleaseQuestion(question))
      throw new NodeCliUsageError(
        '--cursor or --after, and --node or --all-nodes: each pair is one choice',
        null,
      );
    const page = await readNodeReleases(question, input.place?.root);
    input.onStepOutput?.({ total: page.total, shown: page.releases.length });
    answer(options['--json'] === true, page, () =>
      describePage(page, question.after !== undefined),
    );
    return 0;
  }
  if (subcommand === 'show') {
    const [subject, rest] = subjectOf(args, 'the id of a release');
    const options = parseFixedNodeReleaseArguments(rest, { '--json': 'flag' }, 'show');
    const id = nodeOption(ReleaseInvocationIdSchema, { id: subject }, 'id');
    const releases = await readNodeRelease(id, input.place?.root);
    input.onStepOutput?.({ total: releases.length, shown: releases.length });
    answer(options['--json'] === true, releases, () =>
      releases.length === 0
        ? [`release-not-in-history: ${id}`]
        : releases.flatMap(describeRelease),
    );
    return releases.length === 0 ? 1 : 0;
  }
  if (subcommand === 'accept') {
    const [file, rest] = subjectOf(args, 'the file of the handover');
    const options = parseFixedNodeReleaseArguments(
      rest,
      { '--from': 'string', '--dry-run': 'flag', '--json': 'flag' },
      'accept',
    );
    const from = nodeOption(Text, options, '--from');
    const records = parseTransferredReleases(await readFile(file, 'utf8'));
    const result = await acceptTransferredReleases(
      {
        records,
        from,
        dryRun: options['--dry-run'] === true,
      },
      input.place,
    );
    const { added, updated, known, dryRun } = result;
    input.onStepOutput?.({ total: records.length, shown: added + updated });
    answer(options['--json'] === true, result, () => [
      `${dryRun ? 'would take in' : '✓ took in'} ${records.length} release(s) from ${from}: ${added} new, ${updated} changed, ${known} known already`,
    ]);
    return 0;
  }
  throw new NodeCliUsageError(`unknown subcommand ${subcommand}\n${USAGE}`, null);
}

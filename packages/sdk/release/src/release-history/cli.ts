import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { formatRunSeconds } from '../../../src/run-times.ts';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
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
import type { ReleaseFailureNote } from './failure-note-contract.ts';
import {
  acceptReleaseFailureNotes,
  readReleaseFailureNotes,
  withdrawReleaseFailureNote,
  writeReleaseFailureNote,
} from './failure-notes.ts';
import { readNodeRelease, readNodeReleases } from './read.ts';
import { settleOpenReleases } from './settle.ts';
import {
  acceptTransferredReleases,
  parseTransferredNotes,
  parseTransferredReleases,
  type ReleaseHistoryPlace,
} from './transfer.ts';
import { readUpcomingReleases } from './upcoming.ts';
import type { UpcomingRelease } from './upcoming-contract.ts';

const USAGE = [
  'usage: devkit release-history [list|show|upcoming|note|take|settle|accept] [options]',
  'subcommands:',
  '  list   [--project <id>] [--kind <deployment|publication>] [--outcome <name,name>] [--version <v>]',
  '         [--since <date>] [--until <date>] [--node <name> | --all-nodes] [--limit <1-500>] [--cursor <next> | --after <mark|start>] [--json]',
  '         the releases of this machine and its copies of others, newest first, with how many there are;',
  '         with --after, what changed since the mark of an earlier page, the oldest change first',
  '  show   <id> [--json]',
  '         one release: its outcome, its stages and what went into it',
  '  upcoming [--project <name>] [--json]',
  '         what the checkouts of this machine have and nobody has released: changelog, commits, closed tasks',
  '  note   <id> --cause <text> [--action <text>] [--tasks <task,task>] [--who <name>] [--json]',
  '         say why a failed release failed and what is done about it; it is told to whoever hears the releases',
  '  note   --withdraw <note> --why <text> [--who <name>] [--json]',
  '         take a note back; `show` prints the notes of a release with their ids',
  '  take   [<node>...] [--json]',
  '         read the releases of other machines now and keep them here as copies: the named machines,',
  '         or the ones of the setting take-releases-from, which are also read at each release',
  '  settle [--json]',
  '         ask the other machines how the releases launched from this one ended, when it did not hear',
  '  accept <file> --from <who> [--notes] [--dry-run] [--json]',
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

const outcomeOf = ({
  outcome,
  stage,
  pausedBefore,
}: NodeReleaseSummaryWriter | NodeRelease): string => {
  if (outcome === 'running' && pausedBefore) return `paused before ${pausedBefore}`;
  return outcome === 'failed' && stage !== null ? `failed at ${stage}` : outcome;
};

/** The outcomes somebody has to explain; a release that gave way to another one needs no words. */
const isFailure = (outcome: NodeReleaseSummaryWriter['outcome']): boolean =>
  outcome === 'failed' || outcome === 'rejected' || outcome === 'abandoned';

const firstLine = (text: string | null): string => text?.split('\n', 1)[0] ?? '';

function describePage(page: NodeReleaseHistoryPageWriter, changes: boolean): string[] {
  if (page.completeSince === null)
    return [
      'this machine keeps no history of its releases yet: its node service begins one when it starts',
    ];
  const { releases, total, oldestAt, nextCursor, mark } = page;
  const explained = new Set(page.failureNotes?.map(({ release }) => release));
  const unexplained = releases.filter(
    ({ id, outcome }) => isFailure(outcome) && !explained.has(id),
  );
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
            `${isFailure(release.outcome) && !explained.has(release.id) && !changes ? '(no note) ' : ''}${firstLine(release.reason)}`,
          ]),
        ])),
    ...(changes || unexplained.length === 0
      ? []
      : [
          `${unexplained.length} failed without a note: devkit release-history note <id> --cause <why> --action <what is done>`,
        ]),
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

const commitsSince = ({ commitCount, commits }: NodeRelease): string | null =>
  typeof commitCount === 'number' && commits !== undefined
    ? [
        `${commitCount} since then${commitCount > commits.length ? `, the last ${commits.length} of them` : ''}`,
        ...commits.map(({ sha, subject }) => `${sha.slice(0, 12)} ${subject}`),
      ].join('\n')
    : null;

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
    ['commits', commitsSince(release)],
    ['machine', release.node],
    ['launched on', release.copy?.launchedFrom ?? null],
    ['last heard', release.copy?.heardAt ? minuteOf(release.copy.heardAt) : null],
    ['lost since', release.copy?.lostAt ? minuteOf(release.copy.lostAt) : null],
    ['started', minuteOf(release.startedAt)],
    ['came out', release.publishedAt ? minuteOf(release.publishedAt) : null],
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

const describeNote = (note: ReleaseFailureNote): string[] => [
  `  ${note.withdrawn === null ? 'note' : 'withdrawn note'} ${note.id}, ${minuteOf(note.at)}${note.who === null ? '' : `, ${note.who}`}`,
  ...note.cause
    .split('\n')
    .map((line, index) => `    ${index === 0 ? 'cause: ' : ''}${line}`),
  ...(note.action ?? '')
    .split('\n')
    .filter((line) => line !== '')
    .map((line, index) => `    ${index === 0 ? 'action: ' : ''}${line}`),
  ...(note.tasks.length === 0 ? [] : [`    tasks: ${note.tasks.join(', ')}`]),
  ...(note.withdrawn === null ? [] : [`    withdrawn: ${note.withdrawn.why}`]),
];

/** The one word a subcommand takes before its options. */
function subjectOf(args: readonly string[], what: string): [string, string[]] {
  const [subject, ...rest] = args;
  if (subject === undefined || subject.startsWith('-'))
    throw new NodeCliUsageError(`${what} is required\n${USAGE}`, null);
  return [subject, rest];
}

function describeUpcoming(one: UpcomingRelease): string[] {
  const { closedTasks, parts, problem, project } = one;
  return [
    `${project}: ${closedTasks.length} task(s) closed since the last release`,
    ...(problem === null ? [] : [`  cannot be read: ${problem}`]),
    ...parts.flatMap(({ commitCount, commits, released, sections, units }) => [
      `  ${units.length === 0 ? '' : `${units.join(', ')} `}after ${released.version ?? released.sha.slice(0, 12)} of ${minuteOf(released.at)}: ${commitCount === null ? 'the checkout went another way' : `${commitCount} commit(s)`}`,
      ...sections.map(
        ({ summary, version }) =>
          `    ${version}${summary === null ? '' : `: ${summary}`}`,
      ),
      ...(commits ?? []).map(({ sha, subject }) => `    ${sha.slice(0, 12)} ${subject}`),
    ]),
  ];
}

/** The note a command line says or takes back. */
async function noteFrom(
  args: readonly string[],
  root: string | undefined,
): Promise<ReleaseFailureNote> {
  const isWithdrawal = args.includes('--withdraw');
  const [subject, rest] = isWithdrawal
    ? [null, [...args]]
    : subjectOf(args, 'the id of a failed release');
  const options = parseFixedNodeReleaseArguments(
    rest,
    isWithdrawal
      ? { '--withdraw': 'string', '--why': 'string', '--who': 'string', '--json': 'flag' }
      : {
          '--cause': 'string',
          '--action': 'string',
          '--tasks': 'string',
          '--who': 'string',
          '--json': 'flag',
        },
    'note',
  );
  const named = nodeOption(Text.optional(), options, '--who');
  const place = root === undefined ? {} : { root };
  const who = named ?? actorName(await resolveActorAsync());
  if (subject === null)
    return await withdrawReleaseFailureNote(
      {
        id: nodeOption(z.uuid(), options, '--withdraw'),
        why: nodeOption(Text, options, '--why'),
        who,
      },
      place,
    );
  return await writeReleaseFailureNote(
    {
      release: nodeOption(ReleaseInvocationIdSchema, { id: subject }, 'id'),
      cause: nodeOption(Text, options, '--cause'),
      action: nodeOption(Text.optional(), options, '--action') ?? null,
      tasks: (nodeOption(Text.optional(), options, '--tasks') ?? '')
        .split(',')
        .map((task) => task.trim())
        .filter((task) => task !== ''),
      who,
    },
    place,
  );
}

/** `devkit release-history <list|show|upcoming|note|take|settle|accept>`: what this machine released, without a term. */
export async function runReleaseHistoryCli(input: {
  args: readonly string[];
  write: (line: string) => void;
  onStepOutput?: StepOutputObserver;
  /** Where the command stands; the directory of the process by default. */
  cwd?: string;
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
      copies: options['--node'] === undefined && options['--all-nodes'] !== true,
      failureNotes: true,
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
    const failureNotes = await readReleaseFailureNotes(id, input.place?.root);
    answer(
      options['--json'] === true,
      releases.map((release) => ({ ...release, failureNotes })),
      () => [
        ...(releases.length === 0
          ? [`release-not-in-history: ${id}`]
          : releases.flatMap(describeRelease)),
        ...failureNotes.flatMap(describeNote),
      ],
    );
    return releases.length === 0 ? 1 : 0;
  }
  if (subcommand === 'upcoming') {
    const options = parseFixedNodeReleaseArguments(
      args,
      { '--project': 'string', '--json': 'flag' },
      'upcoming',
    );
    const project = nodeOption(Text.optional(), options, '--project');
    const root = input.place?.root;
    const upcoming = await readUpcomingReleases({
      near: [input.cwd ?? process.cwd()],
      texts: true,
      ...(root === undefined ? {} : { history: root }),
      ...(project === undefined ? {} : { project }),
    });
    const { problem, releases } = upcoming;
    input.onStepOutput?.({ total: releases.length, shown: releases.length });
    answer(options['--json'] === true, upcoming, () => {
      if (problem !== null) return [`not known: ${problem}`];
      return releases.length === 0
        ? ['nothing waits for a release']
        : releases.flatMap(describeUpcoming);
    });
    return problem === null ? 0 : 1;
  }
  if (subcommand === 'note') {
    const note = await noteFrom(args, input.place?.root);
    input.onStepOutput?.({ total: 1, shown: 1 });
    answer(args.includes('--json'), note, () => [
      `✓ ${note.withdrawn === null ? 'noted' : 'withdrawn'}: ${note.release}`,
      ...describeNote(note),
    ]);
    return 0;
  }
  if (subcommand === 'take') {
    const named = args.filter((token) => !token.startsWith('-'));
    const options = parseFixedNodeReleaseArguments(
      args.filter((token) => token.startsWith('-')),
      { '--json': 'flag' },
      'take',
    );
    const nodes = named.map((node) => nodeOption(ReleaseNodeIdSchema, { node }, 'node'));
    // load-on-demand: reading this history never loads the way to another machine.
    const { takeReleasesNow } = await loadOnDemand(
      () => import('../node/release/other-release-histories.ts'),
    );
    const result = await takeReleasesNow({
      ...(nodes.length > 0 ? { nodes } : {}),
      ...(input.place ? { place: input.place } : {}),
    });
    const silent = result.nodes.filter((one) => 'why' in one).length;
    input.onStepOutput?.({
      total: result.nodes.length,
      shown: result.nodes.length - silent,
    });
    answer(options['--json'] === true, result, () =>
      result.nodes.length === 0
        ? [
            'no machine is named: devkit settings take-releases-from <node> <topic> --why <reason>',
          ]
        : result.nodes.map((one) =>
            'why' in one
              ? `⚠ ${one.node}: ${one.why}`
              : `✓ ${one.node}: ${one.kept} release(s) kept, ${one.added} new, ${one.updated} changed${one.unread > 0 ? `; ${one.unread} this version cannot read` : ''}`,
          ),
    );
    return silent > 0 ? 1 : 0;
  }
  if (subcommand === 'settle') {
    const options = parseFixedNodeReleaseArguments(args, { '--json': 'flag' }, 'settle');
    const result = await settleOpenReleases({
      all: true,
      ...(input.place?.root === undefined ? {} : { root: input.place.root }),
    });
    const { open, settled, unanswered } = result;
    input.onStepOutput?.({ total: open, shown: settled });
    answer(options['--json'] === true, result, () => [
      `${settled} of ${open} open release(s) have their end now`,
      ...unanswered.map(({ id, node, why }) => `⚠ ${id} @ ${node}: ${why}`),
    ]);
    return 0;
  }
  if (subcommand === 'accept') {
    const [file, rest] = subjectOf(args, 'the file of the handover');
    const options = parseFixedNodeReleaseArguments(
      rest,
      {
        '--from': 'string',
        '--notes': 'flag',
        '--dry-run': 'flag',
        '--json': 'flag',
      },
      'accept',
    );
    const from = nodeOption(Text, options, '--from');
    const text = await readFile(file, 'utf8');
    if (options['--notes'] === true) {
      const notes = parseTransferredNotes(text);
      const root = input.place?.root;
      const taken = await acceptReleaseFailureNotes(notes, {
        dryRun: options['--dry-run'] === true,
        ...(root === undefined ? {} : { root }),
      });
      input.onStepOutput?.({ total: notes.length, shown: taken.added + taken.updated });
      answer(options['--json'] === true, taken, () => [
        `${taken.dryRun ? 'would take in' : '✓ took in'} ${notes.length} note(s) from ${from}: ${taken.added} new, ${taken.updated} withdrawn, ${taken.known} known already`,
      ]);
      return 0;
    }
    const records = parseTransferredReleases(text);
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

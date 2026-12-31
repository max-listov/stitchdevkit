import { z } from 'zod';
import { repositoryAt } from '../../../src/run-repository.ts';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import { RunLabelSchema } from '../node/run-place-args.ts';
import { resolveNodeQueueState } from '../node/run-policy.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { deliveryClock } from './delivery-cli.ts';
import {
  type BatchSession,
  closeRunBatch,
  describeRunBatch,
  openRunBatch,
  type RunBatch,
  RunBatchesSchema,
  readRunBatches,
  startBatchChecks,
} from './run-batch.ts';
import { batchSessionOf } from './run-batch-rule.ts';
import { resolveRunActor } from './run-origin.ts';
import { RunWorkloadError } from './workload/errors.ts';

const USAGE = [
  'Usage: devkit batch open  [--lead <address>] [--stop-at <instant>] [--open-to-all <label>]… [--list <document>]',
  '       devkit batch check [--until <instant>]',
  '       devkit batch close',
  '       devkit batch show',
  'Each takes [--repository <id>] and [--json]; the repository is the one of this directory. open, check and close take [--source <message>].',
  'A batch is for several sessions that write in one repository. While it is open, only its lead starts runs that take a place (devkit run, a gate), in every copy of the tree. The others are refused before the line and run the tests of their own files without a place.',
  '--lead: the session that starts them; this one by default. --open-to-all: a label every session may start, a common check of seconds.',
  '--list: the document the checks are written in; a refused session is sent there, and devkit task written writes there.',
  '--stop-at: when writing stops. It is shown, and changes nothing by itself.',
  'check: the common checks begin. Runs of the batch go first, and heavy runs of other projects wait while one of them works or waits and 10 minutes after. A run a person raised, and a short one, does not wait. --until is what those who wait are told; say it again when it moves.',
  'open again changes what is said and keeps the batch. Only its lead or a person changes an open batch; another session names the message of the person with --source.',
].join('\n');

const USAGE_EXIT = 64;
const Instant = OffsetInstantSchema.transform((value) => new Date(value));
const Text = z.string().trim().min(1).max(512);
const Address = z
  .string()
  .regex(/^\S{1,160}$/u, 'is the address of a session, without spaces');

const SHARED = {
  '--repository': 'string',
  '--source': 'string',
  '--json': 'flag',
} as const;
const OPTIONS = {
  open: {
    ...SHARED,
    '--lead': 'string',
    '--stop-at': 'string',
    '--list': 'string',
  },
  check: { ...SHARED, '--until': 'string' },
  close: SHARED,
  show: { '--repository': 'string', '--json': 'flag' },
} as const;
type BatchCommand = keyof typeof OPTIONS;
const isCommand = (word: string | undefined): word is BatchCommand =>
  word !== undefined && Object.hasOwn(OPTIONS, word);

/** `--open-to-all` stands several times, and the fixed options of a node command once each. */
function takeLabels(args: readonly string[]): { labels: string[]; rest: string[] } {
  const labels: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? '';
    if (word !== '--open-to-all') {
      rest.push(word);
      continue;
    }
    index += 1;
    const label = RunLabelSchema.safeParse(args[index]);
    if (!label.success)
      throw new NodeCliUsageError('--open-to-all takes the label of a run', null);
    labels.push(label.data);
  }
  return { labels: [...new Set(labels)], rest };
}

export interface BatchCliIo {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly profileFile?: string;
}

interface Asked {
  readonly stateRoot: string;
  readonly repository: string;
  readonly by: BatchSession;
  readonly word: string | null;
}

async function open(
  asked: Asked,
  options: Readonly<Record<string, string | number | boolean>>,
  labels: string[],
  io: BatchCliIo,
): Promise<RunBatch> {
  const named = nodeOption(Address.optional(), options, '--lead') ?? null;
  const address = named ?? asked.by.address;
  if (address === null)
    throw new NodeCliUsageError(
      '--lead names the session that starts the runs: this command was not started by one',
      null,
    );
  const before = (await readRunBatches(asked.stateRoot)).find(
    ({ repository }) => repository === asked.repository,
  );
  const keepsLead = named === null && before !== undefined && asked.by.isPerson;
  return await openRunBatch({
    ...asked,
    batch: {
      repository: asked.repository,
      project: await passportProjectOf(io.cwd),
      lead: keepsLead
        ? before.lead
        : { address, sessionId: named === null ? asked.by.sessionId : null },
      openedBy: await resolveRunActor({ env: io.environment }),
      stopAt:
        nodeOption(Instant.optional(), options, '--stop-at')?.toISOString() ??
        before?.stopAt ??
        null,
      openToAll: labels.length > 0 ? labels : (before?.openToAll ?? []),
      list: nodeOption(Text.optional(), options, '--list') ?? before?.list ?? null,
    },
  });
}

async function run(args: readonly string[], io: BatchCliIo): Promise<number> {
  const [command, ...words] = args;
  if (!isCommand(command))
    throw new NodeCliUsageError(
      command === undefined ? 'say what to do' : `there is no command ${command}`,
      null,
    );
  const { labels, rest } =
    command === 'open' ? takeLabels(words) : { labels: [], rest: [...words] };
  const options = parseFixedNodeReleaseArguments(rest, OPTIONS[command], command);
  const node = await resolveNodeQueueState(io.profileFile);
  if (node === null) {
    io.err(
      'run-queue-unmanaged: this machine declares no run places, so a batch holds nobody',
    );
    return 1;
  }
  const { stateRoot } = node;
  const clock = await deliveryClock(io.environment);
  const named = nodeOption(Text.optional(), options, '--repository');
  const say = (batches: readonly RunBatch[], lines: readonly string[]) => {
    if (options['--json'] === true)
      io.out(
        JSON.stringify(RunBatchesSchema.parse({ schema: 'run-batches/v1', batches })),
      );
    else for (const line of lines) io.out(line);
    return 0;
  };
  if (command === 'show') {
    const batches = (await readRunBatches(stateRoot)).filter(
      ({ repository }) => named === undefined || repository === named,
    );
    return say(
      batches,
      batches.length === 0
        ? ['no batch is open on this machine']
        : batches.map((batch) => describeRunBatch(batch, clock)),
    );
  }
  const repository = named ?? (await repositoryAt(io.cwd));
  if (repository === null)
    throw new NodeCliUsageError(
      'no passport names the repository of this directory; name it with --repository',
      null,
    );
  const asked: Asked = {
    stateRoot,
    repository,
    by: batchSessionOf(await resolveRunActor({ env: io.environment }), io.environment),
    word: nodeOption(Text.optional(), options, '--source') ?? null,
  };
  if (command === 'open') {
    const batch = await open(asked, options, labels, io);
    return say([batch], [describeRunBatch(batch, clock)]);
  }
  if (command === 'check') {
    const until = nodeOption(Instant.optional(), options, '--until') ?? null;
    const batch = await startBatchChecks({ ...asked, until });
    return say([batch], [describeRunBatch(batch, clock)]);
  }
  const closed = await closeRunBatch(asked);
  return say(
    [closed],
    [`the batch of ${repository} is closed: every session starts runs again`],
  );
}

/** `devkit batch`: one session checks what several write in one repository. */
export async function runBatchCli(
  args: readonly string[],
  io: BatchCliIo,
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    io.out(USAGE);
    return 0;
  }
  try {
    return await run(args, io);
  } catch (error) {
    if (error instanceof NodeCliUsageError) {
      io.err(`${error.message}\n${USAGE}`);
      return USAGE_EXIT;
    }
    if (!(error instanceof RunWorkloadError)) throw error;
    io.err(error.message);
    return 1;
  }
}

#!/usr/bin/env bun

import { z } from 'zod';
import { parseCompactDurationMs } from '../../../src/compact-duration.ts';
import {
  type NodeRunProgress,
  summarizeRunProgress,
} from '../../../src/run-progress-contract.ts';
import { describeOutOfTurn, formatRunSeconds } from '../../../src/run-times.ts';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readNodeRunProgress } from '../run/node-progress.ts';
import {
  type NodeQueueHolder,
  type NodeQueueSnapshot,
  type NodeQueueWaiter,
  readNodeQueue,
} from '../run/node-queue.ts';
import { lowerRuns, type RunRaiseRequest, raiseRuns } from '../run/run-raise-command.ts';
import {
  describeRunRaise,
  RUN_RAISE_MAX_SECONDS,
  RunRaiseSchema,
  type RunRaiseTarget,
} from '../run/run-raises.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import { runNodeCommandMain } from './commands/answer.ts';
import {
  NodeCliUsageError,
  type NodeOptionKind,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from './release/cli-arguments.ts';
import { resolveNodeQueueState } from './run-policy.ts';

const USAGE_TEXT = [
  'usage: devkit queue [show|raise|lower] [options]    (on a node: node-run-queue)',
  'subcommands:',
  '  show   [--json]',
  '         who holds a run place, who waits and in which order, and what is raised',
  '  raise  (--project <key> | --run <pid or id>) --for <30m|2h|1h30m> --reason <text>',
  '         [--source <message or recording>] [--actor <who>] [--json]',
  '         first in the line until the time is over; runs that hold a place keep it',
  '  lower  (--project <key> | --run <pid or id>) [--json]',
  '         end a raise before its time',
  'exit: 0 done, 1 refused, 2 invalid arguments',
].join('\n');

/** The answer of `node-run-queue raise|lower --json`. */
export const NodeRunRaiseResultSchema = z.strictObject({
  schema: z.literal('node-run-raise/v1'),
  action: z.enum(['raised', 'lowered']),
  raise: RunRaiseSchema,
  /** The waiting runs it covers, by their id in the line. */
  runs: z.array(z.uuid()),
});

const Text = z.string().trim().min(1).max(512);

const RAISE_OPTIONS: Readonly<Record<string, NodeOptionKind>> = {
  '--project': 'string',
  '--run': 'string',
  '--for': 'string',
  '--reason': 'string',
  '--source': 'string',
  '--actor': 'string',
  '--json': 'flag',
};
const LOWER_OPTIONS: Readonly<Record<string, NodeOptionKind>> = {
  '--project': 'string',
  '--run': 'string',
  '--json': 'flag',
};

type Options = ReturnType<typeof parseFixedNodeReleaseArguments>;

function targetOption(options: Options): RunRaiseRequest {
  const project = nodeOption(Text.optional(), options, '--project');
  const run = nodeOption(Text.optional(), options, '--run');
  if (project !== undefined && run === undefined) return { project };
  if (run !== undefined && project === undefined) return { run };
  throw new NodeCliUsageError('name one of --project and --run', null);
}

function secondsOption(options: Options): number {
  const raw = nodeOption(Text, options, '--for');
  const ms = parseCompactDurationMs(raw, RUN_RAISE_MAX_SECONDS * 1_000);
  if (ms === null || ms < 1_000)
    throw new NodeCliUsageError(
      `--for ${raw} is not a time from 1s to ${RUN_RAISE_MAX_SECONDS / 3_600}h, like 30m or 1h30m`,
      null,
    );
  return Math.round(ms / 1_000);
}

const targetName = (target: RunRaiseTarget): string =>
  target.kind === 'project' ? `project ${target.project}` : `run ${target.label}`;

/** Why a holder did not take its place in the ordinary order, when it did not. */
const markOf = ({ outOfTurn, raised, shortPlace }: NodeQueueHolder): string =>
  shortPlace
    ? ', in the short place'
    : outOfTurn !== null
      ? `, ${describeOutOfTurn(outOfTurn)}`
      : raised !== null
        ? `, ${describeRunRaise(raised)}`
        : '';

const usually = (usualMs: number | null): string =>
  usualMs === null ? '' : `, usually ${formatRunSeconds(usualMs)}`;

const holderUsually = (holder: NodeQueueHolder, observedAt: string): string => {
  if (holder.usualMs === null) return '';
  const elapsedMs = Date.parse(observedAt) - Date.parse(holder.admittedAt);
  const pastUsual = Number.isFinite(elapsedMs) && elapsedMs >= holder.usualMs;
  return `, usually ${formatRunSeconds(holder.usualMs)}${pastUsual ? ' (past usual)' : ''}`;
};

const holderNeedsOf = (holder: NodeQueueHolder): string =>
  holder.needs && holder.needs.length > 0 ? `, holds ${holder.needs.join(', ')}` : '';

const waiterNeedsOf = (waiter: NodeQueueWaiter): string => {
  if (waiter.waitingForResource) {
    const { resource, holder } = waiter.waitingForResource;
    return holder.kind === 'run'
      ? `, waiting for ${resource} (held by ${holder.label}, PID ${holder.pid})`
      : `, waiting for ${resource} (held outside the queue)`;
  }
  return waiter.needs && waiter.needs.length > 0
    ? `, needs ${waiter.needs.join(', ')}`
    : '';
};

const activeWaitLine = (run: NodeRunProgress, observedAt: string): string => {
  const summary = summarizeRunProgress(run, new Date(observedAt));
  const named = `${run.label}${run.project === null ? '' : ` (${run.project})`}, PID ${run.pid}`;
  const stepPart = summary.activeStepName === null ? '' : ` · ${summary.activeStepName}`;
  const progressPart = `, ${summary.completedSteps}/${summary.totalSteps} (${summary.percent}%)${stepPart}`;
  const deadlinePart =
    run.deadlineAt === undefined || run.deadlineAt === null
      ? ''
      : `, until ${run.deadlineAt}`;
  return `  waits  ${named}${progressPart}, since ${run.startedAt}${deadlinePart}`;
};

const activeTopLevelWaits = (waits: readonly NodeRunProgress[]): NodeRunProgress[] =>
  waits.filter(
    (run) => run.kind === 'wait' && run.status === 'running' && run.parentId === null,
  );

/** The line as a person reads it: holders, then the waiters in the order they get a place, plus active waits that hold no place. */
export function renderNodeQueue(
  queue: NodeQueueSnapshot,
  waits: readonly NodeRunProgress[] = [],
): string[] {
  const waitLines = activeTopLevelWaits(waits).map((run) =>
    activeWaitLine(run, queue.observedAt),
  );
  if (queue.status === 'unmanaged') {
    return ['this machine declares no run places', ...waitLines];
  }
  if (queue.status === 'unavailable')
    return [`the queue cannot be read: ${queue.reason} ${queue.detail ?? ''}`.trim()];
  const named = (run: { label: string; project: string | null; pid: number }) =>
    `${run.label}${run.project === null ? '' : ` (${run.project})`}, PID ${run.pid}`;
  const idle = queue.raises.filter(
    (raise) => !queue.waiters.some((waiter) => waiter.raised?.id === raise.id),
  );
  return [
    `run places: ${queue.holders.filter(({ shortPlace }) => !shortPlace).length} of ${queue.concurrentRuns} held`,
    ...queue.holders.map(
      (holder) =>
        `  runs   ${named(holder)}, since ${holder.admittedAt}${holderUsually(holder, queue.observedAt)}${holderNeedsOf(holder)}${markOf(holder)}`,
    ),
    ...queue.waiters.map(
      (waiter) =>
        `  ${String(waiter.position).padStart(2)}.    ${named(waiter)}, since ${waiter.waitingSince}${usually(waiter.usualMs)}${waiter.short ? ', short' : waiter.whyLong === null ? '' : `, long: ${waiter.whyLong}`}${waiter.expectedWaitMs === null ? '' : `, starts in about ${formatRunSeconds(waiter.expectedWaitMs)}`}, waits up to ${waiter.waitSeconds} s${waiterNeedsOf(waiter)}${waiter.earlierDevkit ? ', by the rules of an earlier DevKit' : ''}${waiter.raised ? `, ${describeRunRaise(waiter.raised)}` : ''}`,
    ),
    ...idle.map(
      (raise) => `  raised ${targetName(raise.target)}, ${describeRunRaise(raise)}`,
    ),
    ...waitLines,
  ];
}

/** Parse `devkit queue` subcommand and optional target (`--project` / `--run`). */
export function parseQueueInvocation(args: readonly string[]): {
  readonly subcommand: string;
  readonly rest: string[];
  readonly target?: string;
} {
  const [first, ...others] = args;
  const bare = first === undefined || first === '--json';
  const subcommand = bare ? 'show' : first;
  const rest = bare ? [...args] : others;
  let target: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '--project' || token === '--run') {
      const value = rest[index + 1];
      if (value !== undefined && !value.startsWith('-')) {
        target = value;
        break;
      }
    }
  }
  return { subcommand, rest, ...(target === undefined ? {} : { target }) };
}

/** `node-run-queue <show|raise|lower>`, and `devkit queue` on the machine itself. */
export async function runNodeRunQueueCli(input: {
  args: readonly string[];
  targetRoot?: string;
  profileFile?: string;
  progressRoot?: string;
  write?: (line: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  onStepOutput?: StepOutputObserver;
}): Promise<number> {
  const write = input.write ?? console.log;
  const { subcommand, rest } = parseQueueInvocation(input.args);
  if ([input.args[0], ...rest].some((token) => token === '--help' || token === '-h'))
    throw new NodeCliUsageError(USAGE_TEXT, null, true);
  const profileFile =
    input.profileFile ??
    (input.targetRoot === undefined
      ? undefined
      : hostAppsPlatformPaths({ targetRoot: input.targetRoot }).profileFile);
  const located = profileFile === undefined ? {} : { profileFile };

  if (subcommand === 'show') {
    const options = parseFixedNodeReleaseArguments(rest, { '--json': 'flag' }, 'show');
    const queue = await readNodeQueue(located);
    input.onStepOutput?.(
      queue.status === 'ok'
        ? {
            status: 'ok',
            holders: queue.holders.length,
            concurrentRuns: queue.concurrentRuns,
            waiters: queue.waiters.length,
            raises: queue.raises.length,
          }
        : { status: queue.status },
    );
    if (options['--json'] === true) write(JSON.stringify(queue));
    else {
      const progressTarget =
        input.progressRoot !== undefined ? { progressRoot: input.progressRoot } : located;
      // tolerates: active-wait lookup is observational and never breaks displaying the run queue.
      const progress = await readNodeRunProgress(progressTarget).catch(() => null);
      const waits = progress !== null && progress.status === 'ok' ? progress.runs : [];
      for (const line of renderNodeQueue(queue, waits)) write(sanitizeTerminalText(line));
    }
    return queue.status === 'unavailable' ? 1 : 0;
  }
  if (subcommand !== 'raise' && subcommand !== 'lower')
    throw new NodeCliUsageError(`unknown subcommand ${subcommand}\n${USAGE_TEXT}`, null);

  const raising = subcommand === 'raise';
  const options = parseFixedNodeReleaseArguments(
    rest,
    raising ? RAISE_OPTIONS : LOWER_OPTIONS,
    subcommand,
  );
  const target = targetOption(options);
  const asked = raising
    ? {
        seconds: secondsOption(options),
        reason: nodeOption(Text, options, '--reason'),
        source: nodeOption(Text.optional(), options, '--source') ?? null,
        actor: nodeOption(Text.optional(), options, '--actor'),
      }
    : null;
  const node = await resolveNodeQueueState(profileFile);
  if (node === null) {
    input.onStepOutput?.({ status: 'unmanaged' });
    write('run-queue-unmanaged: this machine declares no run places');
    return 1;
  }
  const { raise, runs } =
    asked === null
      ? await lowerRuns({ stateRoot: node.stateRoot, target })
      : await raiseRuns({
          stateRoot: node.stateRoot,
          target,
          ...asked,
          actor: await resolveActorAsync({
            ...(asked.actor === undefined ? {} : { explicit: asked.actor }),
            ...(input.env === undefined ? {} : { env: input.env }),
          }),
        });
  input.onStepOutput?.({
    status: raising ? 'raised' : 'lowered',
    coveredRuns: runs.length,
  });
  if (options['--json'] === true)
    write(
      JSON.stringify(
        NodeRunRaiseResultSchema.parse({
          schema: 'node-run-raise/v1',
          action: raising ? 'raised' : 'lowered',
          raise,
          runs,
        }),
      ),
    );
  else
    write(
      sanitizeTerminalText(
        raising
          ? `✓ ${targetName(raise.target)} goes first until ${raise.until}: ${runs.length} waiting run(s), and every one that comes before then`
          : `✓ ${targetName(raise.target)} stands in the ordinary order again: ${runs.length} waiting run(s)`,
      ),
    );
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain('node-run-queue', () =>
    runNodeRunQueueCli({ args: Bun.argv.slice(2) }),
  );

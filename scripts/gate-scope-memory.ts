import { z } from 'zod';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import type { GateScope } from './gate-scope.ts';

/*
 * Whether a gate run that failed ran out of memory, read where the system wrote it down.
 *
 * A gate scope carries `MemoryMax`, and systemd stops a scope one of whose processes the kernel
 * killed for memory: the kernel kills one compiler, systemd then sends SIGTERM to everything
 * still in the scope, and the run reports `bun terminated by SIGTERM` over the list of tests that
 * happened to be running. Every word of that is true and none of it is the cause. Two release
 * attempts ended exactly so, and the cause surfaced only from the kernel journal, read by hand.
 *
 * The scope is gone by the time anyone asks (`--collect`), so its `memory.events` cannot be read
 * afterwards; the journal keeps what the kernel and systemd said about it, by the scope's name,
 * which is unique to the run.
 */

/*
 * The two records are found by `MESSAGE_ID`, the fixed identifier systemd gives each kind of message it
 * logs (its catalog: `journalctl --dump-catalog`), because the wording of a message changes between
 * systemd versions and the identifier does not.
 */
/** «A start job for unit <unit> has finished successfully». Every scope logs it, so a reader that cannot see it cannot see the rest. */
const UNIT_STARTED = '39f53479d3a045ac8e11786248231fbf';
/** «A process of <unit> unit has been killed by the OOM killer». */
const UNIT_OOM_KILLED = 'fe6faa94e7774663a0da52717891d8ef';

/** A process the kernel killed in the scope, and the cgroup whose limit it was killed for. */
interface ScopeOomKill {
  task: string;
  pid: number;
  /** `oom_memcg`: the scope itself, or a slice above it whose own limit was reached first. */
  limitedCgroup: string;
}

export type ScopeMemoryVerdict =
  | { status: 'within-limit' }
  | { status: 'out-of-memory'; kills: ScopeOomKill[]; systemdRecords: number }
  | { status: 'unread'; detail: string };

export type ScopeMemoryReader = (
  scope: GateScope,
  since: Date,
) => Promise<ScopeMemoryVerdict>;

const JournalRecordSchema = z.looseObject({
  MESSAGE: z.unknown(),
  MESSAGE_ID: z.string().optional(),
  _TRANSPORT: z.string().optional(),
});

/** A journal message as text; journald writes a message that is not UTF-8 as an array of bytes. */
function messageText(message: unknown): string {
  if (typeof message === 'string') return message;
  if (Array.isArray(message) && message.every((byte) => typeof byte === 'number'))
    return new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(message));
  return '';
}

const OOM_KILL_LINE =
  /oom-kill:.*?oom_memcg=([^,]*),task_memcg=([^,]*),task=([^,]*),pid=(\d+)/;

/**
 * The verdict for one scope from `journalctl -o json` lines of systemd's records about the unit and
 * the kernel's records that name it.
 *
 * The record of the unit starting is the positive control: journald gives a reader without access to
 * the system journal an empty answer and exit 0, which reads exactly like a run that never ran out of
 * memory. Without that record nothing about the scope was read, and the verdict says so.
 */
export function scopeMemoryVerdict(
  journalJson: string,
  unit: string,
): ScopeMemoryVerdict {
  let started = false;
  let systemdRecords = 0;
  const kills: ScopeOomKill[] = [];
  for (const line of journalJson.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = JournalRecordSchema.safeParse(JSON.parse(line));
    if (!parsed.success) continue;
    const record = parsed.data;
    const text = messageText(record.MESSAGE);
    if (record.MESSAGE_ID === UNIT_STARTED && text.includes(unit)) started = true;
    if (record.MESSAGE_ID === UNIT_OOM_KILLED && text.startsWith(`${unit}:`))
      systemdRecords += 1;
    if (record._TRANSPORT !== 'kernel') continue;
    const kill = OOM_KILL_LINE.exec(text);
    if (!kill) continue;
    const [, limitedCgroup = '', taskCgroup = '', task = '', pid = ''] = kill;
    if (!(taskCgroup.endsWith(`/${unit}`) || taskCgroup.includes(`/${unit}/`))) continue;
    kills.push({ task, pid: Number(pid), limitedCgroup });
  }
  if (!started)
    return {
      status: 'unread',
      detail: `the journal shows this reader no record of ${unit} starting, so it cannot see what the kernel and systemd said about it`,
    };
  return kills.length === 0 && systemdRecords === 0
    ? { status: 'within-limit' }
    : { status: 'out-of-memory', kills, systemdRecords };
}

/** The bound of one journal query: it reads a few records of one scope. */
const JOURNAL_TIMEOUT_MS = 30_000;

/**
 * Read the journal about one gate scope since the run began.
 *
 * journald takes the kernel's lines asynchronously, so it is first asked to write out what it holds;
 * only root may ask, and anyone else reads what is already written. A scope in a user's own manager
 * is logged to that user's journal, which this does not read, and the verdict says so rather than
 * reading the system journal and finding nothing.
 */
export const readScopeMemory: ScopeMemoryReader = async (scope, since) => {
  if (scope.manager !== 'system')
    return {
      status: 'unread',
      detail: `${scope.unit} lives in a user's own manager, whose journal is not read here`,
    };
  // tolerates: a sync only root may request; the query below then reads what journald has already written.
  await runFiniteCommand({
    argv: ['journalctl', '--sync'],
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: JOURNAL_TIMEOUT_MS,
  }).catch(() => null);
  const sinceSeconds = Math.floor(since.getTime() / 1_000) - 1;
  let outcome: Awaited<ReturnType<typeof runFiniteCommand>>;
  try {
    outcome = await runFiniteCommand({
      argv: [
        'journalctl',
        '--no-pager',
        '--quiet',
        '-o',
        'json',
        '--since',
        `@${sinceSeconds}`,
        '--grep',
        scope.unit.replaceAll('.', '\\.'),
        '_PID=1',
        `UNIT=${scope.unit}`,
        '+',
        '_TRANSPORT=kernel',
      ],
      cwd: '/',
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4 * 1024 * 1024 } },
      timeoutMs: JOURNAL_TIMEOUT_MS,
    });
  } catch (error) {
    return {
      status: 'unread',
      detail: `journalctl did not run: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const stdout = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
  const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
  /* With --grep, a query that matches nothing exits 1 and says nothing; the control record then decides. */
  if (
    outcome.exitCode !== 0 &&
    !(outcome.exitCode === 1 && stdout === '' && stderr === '')
  )
    return {
      status: 'unread',
      detail: `journalctl ${outcome.exitCode === null ? `terminated by ${outcome.signal}` : `exited ${outcome.exitCode}`}${stderr === '' ? '' : `: ${stderr.slice(-500)}`}`,
    };
  return scopeMemoryVerdict(stdout, scope.unit);
};

function processList(kills: readonly ScopeOomKill[]): string {
  const named = kills.map((kill) => `${kill.task} pid ${kill.pid}`).join(', ');
  return `${kills.length} ${kills.length === 1 ? 'process' : 'processes'} (${named})`;
}

/**
 * The line that leads a refusal of a run that ran out of memory, or says that nobody could tell.
 *
 * It comes first because everything after it is a consequence: the commands it lists were stopped
 * by the scope ending, and reading them as failures sends the next person into the wrong file.
 */
export function describeScopeMemory(
  unit: string,
  verdict: Exclude<ScopeMemoryVerdict, { status: 'within-limit' }>,
  memoryMb: number | null,
): string {
  if (verdict.status === 'unread')
    return `gate-scope-memory-unread: whether ${unit} ran out of memory was not read: ${verdict.detail}. The kernel journal (journalctl -k) holds the answer.`;
  const ownLimit = verdict.kills.every((kill) => kill.limitedCgroup.endsWith(`/${unit}`));
  const limit = ownLimit
    ? `${unit} reached its memory limit${memoryMb === null ? '' : ` of ${memoryMb} MiB`}`
    : `${unit} ran out of memory: ${[...new Set(verdict.kills.map((kill) => kill.limitedCgroup).filter((cgroup) => !cgroup.endsWith(`/${unit}`)))].join(', ')} reached its own limit first`;
  const killed =
    verdict.kills.length > 0
      ? `the kernel killed ${processList(verdict.kills)} in it`
      : `systemd recorded ${verdict.systemdRecords} kill by the OOM killer in it`;
  return `gate-scope-out-of-memory: ${limit}; ${killed}, and systemd then stopped the whole scope, so every command still running in it ended by SIGTERM. The commands the failure names were interrupted, not failed: the run needs less memory at one time.`;
}

/** What a failed run in `scope` adds to its failure: the memory line, or `null` when memory was not the cause. */
export async function scopeMemoryAfterFailure(input: {
  scope: GateScope;
  since: Date;
  memoryMb: number | null;
  read?: ScopeMemoryReader;
}): Promise<{ line: string; cause: boolean } | null> {
  const verdict = await (input.read ?? readScopeMemory)(input.scope, input.since).catch(
    (error: unknown): ScopeMemoryVerdict => ({
      status: 'unread',
      detail: error instanceof Error ? error.message : String(error),
    }),
  );
  if (verdict.status === 'within-limit') return null;
  return {
    line: describeScopeMemory(input.scope.unit, verdict, input.memoryMb),
    cause: verdict.status === 'out-of-memory',
  };
}

/**
 * Run a command in a gate scope and, when it fails, lead its failure with whether the scope ran out
 * of memory.
 *
 * A run that passes reads nothing. A failure the journal does not tie to memory travels unchanged; one
 * it does is preceded by the memory line; one nobody could read is followed by a line saying so, after
 * the failure, because it is not the cause, only the question left open.
 */
export async function nameScopeOutOfMemory<T>(input: {
  scope: GateScope | null;
  memoryMb: number | null;
  action: () => Promise<T>;
  read?: ScopeMemoryReader;
}): Promise<T> {
  const since = new Date();
  try {
    return await input.action();
  } catch (error) {
    if (input.scope === null) throw error;
    const memory = await scopeMemoryAfterFailure({
      scope: input.scope,
      since,
      memoryMb: input.memoryMb,
      ...(input.read === undefined ? {} : { read: input.read }),
    });
    if (memory === null) throw error;
    const failure = error instanceof Error ? error.message : String(error);
    throw new Error(
      memory.cause ? `${memory.line}\n${failure}` : `${failure}\n${memory.line}`,
      { cause: error },
    );
  }
}

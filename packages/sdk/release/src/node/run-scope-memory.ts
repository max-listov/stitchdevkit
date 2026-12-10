import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { unitEndRecordOf } from '../foreign-text/journalctl.ts';
import {
  workloadJournalArguments,
  workloadOomKillEvidence,
} from '../run/workload/oom-evidence.ts';
import type { RunScope } from './run-place-scope.ts';

/** How long the journal is given to record that a scope ended; journald writes it within a second. */
const END_RECORD_WAIT_MS = 10_000;
/** How long after the result line the peak line is waited for; systemd usually writes both at once. */
const PEAK_RECORD_WAIT_MS = 1_000;
const END_RECORD_POLL_MS = 250;
const MIB = 1_048_576;

/** What the journal of a scope says about how it ended. */
export interface EndedScopeMemory {
  /** systemd recorded `Failed with result 'oom-kill'` for the unit. */
  oomKilled: boolean;
  /** The unit's result line is in the journal, so the answer is final rather than read too early. */
  ended: boolean;
  /** The memory peak systemd recorded when the unit ended, or `null` when it recorded none. */
  memoryPeakBytes: number | null;
}

/** The text of a unit's journal, or `null` when it could not be read. */
export type ReadScopeJournal = (scope: RunScope) => Promise<string | null>;

export interface EndedScopeMemoryDeps {
  readJournal?: ReadScopeJournal;
  waitMs?: number;
  clock?: { now: () => number; sleep: (milliseconds: number) => Promise<void> };
}

async function readScopeJournal(scope: RunScope): Promise<string | null> {
  const outcome = await runFiniteCommand({
    argv: ['/usr/bin/journalctl', ...workloadJournalArguments(scope.unit, scope.manager)],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 65_536 } },
    timeoutMs: 5_000,
    // tolerates: a host without journalctl or a journal this account cannot read; the answer is then unknown, said as such.
  }).catch(() => null);
  return outcome?.exitCode === 0 ? commandText(outcome, 'stdout', { trim: false }) : null;
}

/**
 * Read how a scope this process opened ended, from its journal.
 *
 * The kernel kills one process of a scope over its `MemoryMax`, systemd then stops the rest
 * (`OOMPolicy=stop`), and the process that started the scope sees only its child end on SIGTERM.
 * The scope is collected, so its `Result` property is gone; the journal keeps `Failed with result
 * 'oom-kill'` and the line with the memory peak. The result line is the fact waited for: read
 * before journald has it, an OOM kill would read as an ordinary failure. The peak line usually
 * comes with it and is given a moment more. `null` is a journal that could not be read or holds
 * nothing of the unit, which says nothing about memory.
 */
export async function readEndedScopeMemory(
  scope: RunScope,
  deps: EndedScopeMemoryDeps = {},
): Promise<EndedScopeMemory | null> {
  const read = deps.readJournal ?? readScopeJournal;
  const clock = deps.clock ?? {
    now: () => performance.now(),
    sleep: (milliseconds: number) => Bun.sleep(milliseconds),
  };
  let deadline = clock.now() + (deps.waitMs ?? END_RECORD_WAIT_MS);
  let endSeen = false;
  for (;;) {
    const text = await read(scope);
    /* A journal that never heard of the unit cannot say how it ended: as unknown as an unreadable one. */
    if (text === null || !text.includes(scope.unit)) return null;
    const record = unitEndRecordOf(text, scope.unit);
    if (record.ended && !endSeen) {
      endSeen = true;
      deadline = Math.min(deadline, clock.now() + PEAK_RECORD_WAIT_MS);
    }
    const remaining = deadline - clock.now();
    if ((record.ended && record.consumed) || remaining <= 0)
      return {
        oomKilled: workloadOomKillEvidence(text, record.result ?? ''),
        ended: record.ended,
        memoryPeakBytes: record.memoryPeakBytes,
      };
    await clock.sleep(Math.min(END_RECORD_POLL_MS, remaining));
  }
}

/** The refusal line of a run whose scope the kernel stopped for memory. */
export function describeRunMemoryExceeded(
  unit: string,
  memory: EndedScopeMemory,
  envelopeMb: number | null,
): string {
  /* A memory-cgroup kill happens at `MemoryMax`, so a scope without a peak line still reached it. */
  const peak =
    memory.memoryPeakBytes === null
      ? 'peak at the envelope (systemd wrote no peak line)'
      : `peak ${Math.round(memory.memoryPeakBytes / MIB)} MiB`;
  const envelope =
    envelopeMb === null ? 'envelope unknown' : `envelope ${envelopeMb} MiB`;
  return `run-memory-exceeded: ${unit} was stopped by systemd after the kernel killed a process of it for memory (oom-kill); ${peak}, ${envelope}`;
}

/**
 * Say why a failed run in its own scope ended, when the reason is memory: one line naming
 * `oom-kill`, the scope, the peak and the envelope. A run that failed for any other reason says
 * nothing more, and a journal that could not be read is said, because unknown is not "not OOM".
 */
export async function reportEndedScopeMemory(
  scope: RunScope,
  envelopeMb: number | null,
  report: (line: string) => void,
  deps: EndedScopeMemoryDeps = {},
): Promise<void> {
  let memory: EndedScopeMemory | null;
  try {
    memory = await readEndedScopeMemory(scope, deps);
  } catch (error) {
    // tolerates: the run's own exit code stands; the reading failure is said instead of the cause.
    report(
      `→ ${scope.unit}: its journal could not be read, so whether memory ended the run is unknown: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (memory === null) {
    report(
      `→ ${scope.unit}: its journal could not be read or holds nothing of it, so whether memory ended the run is unknown`,
    );
    return;
  }
  if (memory.oomKilled) report(describeRunMemoryExceeded(scope.unit, memory, envelopeMb));
}

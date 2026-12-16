import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  journalCursorNamesAnEntry,
  readSystemdJournalLog,
} from '../runtime/logs/journal-logs.ts';
import { type TrafficSwitchError, TrafficSwitchErrorSchema } from './contract.ts';

/** The host's `systemctl` as the switch's installer uses it, and the refusal an install ends with. */

type TrafficSwitchInstallRefusalCode =
  | 'traffic-switch-asset-digest-mismatch'
  | 'traffic-switch-asset-foreign-architecture'
  | 'traffic-switch-asset-not-an-executable'
  | 'traffic-switch-asset-missing'
  | 'traffic-switch-policy-unreadable'
  | 'traffic-switch-unit-unreadable'
  | 'traffic-switch-unchanged'
  | 'traffic-switch-systemctl-failed'
  | 'traffic-switch-not-answering'
  | 'traffic-switch-self-check-failed'
  | 'traffic-switch-handover-failed'
  | 'traffic-switch-busy'
  | 'traffic-switch-restart-failed'
  | 'traffic-switch-unstable'
  | 'traffic-switch-rollback-failed'
  | 'traffic-switch-rollback-incomplete';

export class TrafficSwitchInstallRefusal extends Error {
  readonly code: TrafficSwitchInstallRefusalCode;
  readonly action: string;
  constructor(code: TrafficSwitchInstallRefusalCode, message: string, action: string) {
    super(`${code}: ${message}. ${action}`);
    this.name = 'TrafficSwitchInstallRefusal';
    this.code = code;
    this.action = action;
  }
}

export type Systemctl = (args: readonly string[]) => Promise<void>;

/** The host's `systemctl`, refused by name with what it printed. */
export const hostSystemctl: Systemctl = async (args) => {
  const outcome = await runFiniteCommand({
    argv: ['systemctl', ...args],
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 256 * 1024 } },
    timeoutMs: 120_000,
  });
  if (outcome.exitCode !== 0)
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-systemctl-failed',
      `systemctl ${args.join(' ')} exited ${outcome.exitCode}: ${commandText(outcome, 'stderr', { trim: true })}`,
      'Read the unit journal (journalctl -u <unit>) and apply again',
    );
};

/** `systemctl is-active <unit>` stdout trimmed, or `null` when `systemctl` cannot be asked. */
export async function readTrafficSwitchSocketState(
  socketUnit: string,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  const outcome = await runFiniteCommand({
    argv: ['systemctl', 'is-active', socketUnit],
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: 5_000,
    ...(signal ? { signal } : {}),
    // tolerates: a command that is not on this machine; null marks systemd-unreadable in callers.
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    return null;
  });
  return outcome === null ? null : commandText(outcome, 'stdout', { trim: true });
}

/**
 * The unit's journal as the installer reads it: a mark at its end before a reload, and what the
 * unit wrote after that mark. It is the package's one reader of a unit journal
 * (`readSystemdJournalLog`), which seeks by the journal's own cursor, so a refusal of an earlier
 * attempt is never taken for this one's.
 */
export interface TrafficSwitchJournal {
  /** Where the unit's journal ends now; null where the journal cannot be read. */
  mark(service: string): Promise<TrafficSwitchJournalMark | null>;
  /** The lines the unit wrote after `mark`, oldest first; none where they cannot be read. */
  after(service: string, mark: TrafficSwitchJournalMark): Promise<string[]>;
}

/** A position in the unit's journal; `after` is undefined when the journal held nothing yet. */
export interface TrafficSwitchJournalMark {
  readonly after: string | undefined;
}

const JOURNAL_READ_TIMEOUT_MS = 10_000;

/** The host's journal of the unit, read through `command` (the host's runner unless named). */
export function hostTrafficSwitchJournal(
  command: typeof runFiniteCommand = runFiniteCommand,
): TrafficSwitchJournal {
  const query = (unit: string) => ({
    command,
    domainArgs: ['--boot'],
    unit,
    signal: AbortSignal.timeout(JOURNAL_READ_TIMEOUT_MS),
  });
  return {
    async mark(service) {
      const slice = await readSystemdJournalLog({
        query: query(service),
        maxBytes: 1024 * 1024,
        maxLines: 1,
      });
      if (slice.status !== 'live' && slice.status !== 'ended') return null;
      /* The tail, whether or not its last entry had a line: only an empty journal has none. */
      return {
        after: journalCursorNamesAnEntry(slice.tailCursor) ? slice.tailCursor : undefined,
      };
    },
    async after(service, mark) {
      const slice = await readSystemdJournalLog({
        query: query(service),
        after: mark.after,
        maxBytes: 1024 * 1024,
        maxLines: 1_000,
      });
      return slice.status === 'live' || slice.status === 'ended' ? slice.lines : [];
    },
  };
}

/**
 * The last refusal `devkit-switch handover` wrote after `mark`. `systemctl reload` says only that
 * the job failed; the reason is the switch's own refusal, which the handover command prints as one
 * `traffic-switch-error/v1` line, so its code is read from the contract and never from words. The
 * journal may take a moment to hold the line, so it is read again for up to `waitMs`.
 */
export async function handoverRefusalAfter(
  journal: TrafficSwitchJournal,
  service: string,
  mark: TrafficSwitchJournalMark | null,
  waitMs = 2_000,
): Promise<TrafficSwitchError | null> {
  if (mark === null) return null;
  const started = Date.now();
  for (;;) {
    for (const line of (await journal.after(service, mark)).reverse()) {
      const refusal = TrafficSwitchErrorSchema.safeParse(parseJsonOrNull(line));
      if (refusal.success) return refusal.data;
    }
    if (Date.now() - started >= waitMs) return null;
    // sleeps: the interval between two reads of a journal that has not written the line yet.
    await Bun.sleep(100);
  }
}

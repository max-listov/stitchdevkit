/*
 * What `journalctl --show-cursor` prints after the entries it shows: one line `-- cursor: <cursor>`
 * naming where the next read starts. The prefix is journald's fixed wording, so this is the parse
 * of a structured line, not of a message; it lives here so there is one reader of it.
 */

const JOURNAL_CURSOR_PREFIX = '-- cursor: ';
const JOURNAL_NO_FILES_LINE = 'No journal files were found.';
export const JOURNAL_NO_ENTRIES_LINE = '-- No entries --';

/** The cursor a `--show-cursor` line names, or `null` for any other line. */
export function journalCursorOf(line: string): string | null {
  return line.startsWith(JOURNAL_CURSOR_PREFIX)
    ? line.slice(JOURNAL_CURSOR_PREFIX.length)
    : null;
}

/**
 * Whether a non-zero `journalctl` result reports only an uncreated/empty journal namespace.
 *
 * On systemd 249, `journalctl --namespace=<ns> --no-pager --show-cursor --lines=0` exits with
 * code 1 and prints `No journal files were found.` (optionally with `-- No entries --`, on
 * stdout or stderr) before the namespace holds any journal files. Every non-empty line across
 * stdout and stderr must belong to that empty-namespace diagnostic so permission hints, invalid
 * arguments, or other errors stay fail-closed.
 */
export function isJournalctlEmptyNamespaceExit(result: {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): boolean {
  if (result.exitCode !== 1) return false;
  const lines = `${result.stdout}\n${result.stderr}`
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  let sawNoFiles = false;
  for (const line of lines) {
    if (line === JOURNAL_NO_FILES_LINE) {
      sawNoFiles = true;
      continue;
    }
    if (line === JOURNAL_NO_ENTRIES_LINE) continue;
    return false;
  }
  return sawNoFiles;
}

/**
 * Whether a `journalctl` that ended with 1 only says that no entry matched: a `--grep` without a hit,
 * or, before systemd 254, a cursor with no entry of the unit after it (measured on systemd 252;
 * systemd 259 ends that one with 0).
 *
 * It ends with the same code when it could not read the journal, and tells the two apart by stderr:
 * a journal it was not allowed to open, a wrong argument or a missing file is named there, and a
 * search without a hit prints nothing but the cursor `--show-cursor` asks for.
 */
export function isJournalctlNoMatchExit(result: {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}): boolean {
  if (result.exitCode !== 1 || result.stderr.trim() !== '') return false;
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .every(
      (line) =>
        line === '' || line === JOURNAL_NO_ENTRIES_LINE || journalCursorOf(line) !== null,
    );
}

/*
 * What systemd writes to a unit's journal when the unit ends. The unit's result comes first,
 * `<unit>: Deactivated successfully.` or `<unit>: Failed with result '<result>'.`, and then,
 * usually in the same instant but not always, `<unit>: Consumed <cpu> CPU time …, <size> memory
 * peak.` The size is systemd's `format_bytes`: a number with one decimal at most and a binary
 * suffix (`B`, `K`, `M`, `G`, `T`, `P`, `E`, each 1024 of the one before). The wording is
 * systemd's fixed log format, so this is the parse of a structured line, not of a message.
 */
const UNIT_RESULT_LINE =
  /^(?<unit>\S+): (?:Deactivated successfully|Failed with result '(?<result>[^']+)')\.$/u;
const UNIT_CONSUMED_LINE =
  /^(?<unit>\S+): Consumed .*?(?:, (?<size>\d+(?:\.\d+)?)(?<suffix>[BKMGTPE]) memory peak)?\.?$/u;
const BYTE_SUFFIXES = ['B', 'K', 'M', 'G', 'T', 'P', 'E'];

/** What a unit's journal says about how it ended. */
interface UnitEndRecord {
  /** The unit's result line is in the text: systemd has ended it. */
  ended: boolean;
  /** The result a `Failed with result` line names, `null` for a unit that succeeded or has not ended. */
  result: string | null;
  /** The `Consumed …` line is in the text. */
  consumed: boolean;
  /** The memory peak that line names, in bytes, or `null` when there is no such line or it names none. */
  memoryPeakBytes: number | null;
}

/** The last end of `unit` recorded in `journalctl -o cat` text. */
export function unitEndRecordOf(text: string, unit: string): UnitEndRecord {
  const record: UnitEndRecord = {
    ended: false,
    result: null,
    consumed: false,
    memoryPeakBytes: null,
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const ending = UNIT_RESULT_LINE.exec(line);
    if (ending?.groups?.unit === unit) {
      record.ended = true;
      record.result = ending.groups.result ?? null;
      continue;
    }
    const consumed = UNIT_CONSUMED_LINE.exec(line);
    if (consumed?.groups?.unit !== unit) continue;
    const { size, suffix } = consumed.groups;
    const power = suffix === undefined ? -1 : BYTE_SUFFIXES.indexOf(suffix);
    record.consumed = true;
    record.memoryPeakBytes =
      size === undefined || power < 0 ? null : Math.round(Number(size) * 1024 ** power);
  }
  return record;
}

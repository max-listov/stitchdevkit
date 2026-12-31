import { z } from 'zod';
import type { runFiniteCommand } from '../../../../src/command.ts';
import { overranCommandBound } from '../../../../src/command-error.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { isJournalctlNoMatchExit } from '../../foreign-text/journalctl.ts';
import {
  type RuntimeTargetLogSlice,
  RuntimeTargetLogSliceSchema,
} from '../owner/owner-outcomes.ts';
import { redactRuntimeText } from '../target/endpoints.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from './host-output.ts';

/**
 * A position in a journal, which is not a position in a file.
 *
 * systemd hands out its own cursor string and will seek to it, so there is nothing
 * to compute and nothing to compare: the rotation problem a file cursor solves does
 * not exist here, and inventing an offset would be inventing a fact. The token is
 * therefore a wrapper and nothing more — which is the point of keeping the outward
 * cursor opaque: one reader, several native positions, and no consumer that has to
 * know which kind it is talking to.
 */
const CursorSchema = z.strictObject({ journal: z.string().min(1).max(512) });
const CURSOR_PREFIX = 'jl1_';

function encodeCursor(journal: string): string {
  return `${CURSOR_PREFIX}${Buffer.from(
    JSON.stringify(CursorSchema.parse({ journal })),
  ).toString('base64url')}`;
}

/** Whether `token` names an entry of a journal, rather than the start of an empty one. */
export function journalCursorNamesAnEntry(token: string): boolean {
  return decodeCursor(token) !== null;
}

function decodeCursor(token: string): string | null {
  if (!token.startsWith(CURSOR_PREFIX)) return null;
  const parsed = CursorSchema.safeParse(
    parseJsonOrNull(
      Buffer.from(token.slice(CURSOR_PREFIX.length), 'base64url').toString(),
    ),
  );
  return parsed.success ? parsed.data.journal : null;
}

/**
 * One journal entry, as `journalctl -o json` writes it.
 *
 * `MESSAGE` is a string for ordinary text and an array of bytes when the line was
 * not valid UTF-8; the byte form is kept rather than dropped, because a line a
 * service really wrote is evidence even when it is not text.
 */
const EntrySchema = z.looseObject({
  __CURSOR: z.string().min(1),
  /* null is journalctl's word for a field it did not print in full. */
  MESSAGE: z
    .union([z.string(), z.array(z.number().int())])
    .nullable()
    .optional(),
  __REALTIME_TIMESTAMP: z.string().regex(/^\d+$/).optional(),
});

function messageOf(entry: z.infer<typeof EntrySchema>): string | null {
  const message = entry.MESSAGE;
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) return Buffer.from(message).toString('utf8');
  return null;
}

type SystemdJournalQuery = {
  command: typeof runFiniteCommand;
  journalctl?: string;
  /** The domain arguments this target already uses for systemctl, as they are. */
  domainArgs: readonly string[];
  unit: string;
  /** Optional systemd journal namespace (`LogNamespace=`), passed via `--namespace=...`. */
  namespace?: string;
  signal: AbortSignal;
};

async function journalEntries(
  query: SystemdJournalQuery,
  tail: readonly string[],
  fields: 'whole' | 'shortened' = 'whole',
): Promise<{
  exitCode: number | null;
  entries: z.infer<typeof EntrySchema>[];
  stderr: string;
  invalid: number;
  /** It ended without an entry and without a word: nothing matched, and nothing was refused. */
  quiet: boolean;
}> {
  const result = await query.command({
    argv: [
      query.journalctl ?? '/usr/bin/journalctl',
      ...query.domainArgs,
      ...(query.namespace ? [`--namespace=${query.namespace}`] : []),
      '--unit',
      query.unit,
      '--output',
      'json',
      /* Without it journalctl writes a field above 4096 bytes as null, and the line is lost. */
      ...(fields === 'whole' ? ['--all'] : []),
      '--no-pager',
      ...tail,
    ],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
    signal: query.signal,
  });
  const entries: z.infer<typeof EntrySchema>[] = [];
  let invalid = 0;
  for (const line of hostOutputText(result, 'stdout').split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return {
    exitCode: result.exitCode,
    entries,
    stderr: hostOutputText(result, 'stderr'),
    invalid,
    quiet: isJournalctlNoMatchExit({
      exitCode: result.exitCode,
      stdout: hostOutputText(result, 'stdout'),
      stderr: hostOutputText(result, 'stderr'),
    }),
  };
}

/** What the reader writes in place of the bytes of an entry it cannot hand back whole. */
const OVERSIZED_PAGE_ENTRY = `[devkit: a journal entry larger than the ${RUNTIME_HOST_OUTPUT_MAX_BYTES}-byte page journalctl may write is not shown]`;

/**
 * One page after the cursor, as many entries as fit in the bytes one journalctl run may write.
 *
 * Every field is printed whole (`--all`), so a page of long lines can outgrow the output budget of
 * the run; the page is then asked again with half as many entries, down to one. One entry that
 * alone outgrows the budget is read as journalctl shortens it, and its message is said to be
 * missing rather than taken for an entry that had none, so the reader always moves past it.
 */
async function journalPage(
  query: SystemdJournalQuery,
  maxLines: number,
  after: readonly string[],
  /** `+` counts from the beginning of what is asked, where the bare number counts from its end. */
  sign: '' | '+' = '',
): Promise<Awaited<ReturnType<typeof journalEntries>> & { oversized: boolean }> {
  for (let lines = maxLines; ; lines = Math.max(1, Math.floor(lines / 2))) {
    try {
      const page = await journalEntries(query, ['--lines', `${sign}${lines}`, ...after]);
      return { ...page, oversized: false };
    } catch (error) {
      if (!overranCommandBound(error, 'output-budget')) throw error;
      if (lines === 1) break;
    }
  }
  const one = await journalEntries(query, ['--lines', `${sign}1`, ...after], 'shortened');
  return { ...one, oversized: true };
}

/**
 * The line of one entry within the page's byte ceiling: an entry that alone is longer than the
 * page is cut at the ceiling and says how many of its bytes it shows, so the reader moves past it
 * instead of stopping on it for ever.
 */
function pageLine(message: string, maxBytes: number): string {
  const bytes = Buffer.from(message);
  const marker = (shown: number) => ` [devkit: ${shown} of ${bytes.length} bytes shown]`;
  let shown = Math.max(0, maxBytes - 1 - Buffer.byteLength(marker(bytes.length)));
  /* A cut inside a UTF-8 sequence would end the line with a replacement character. */
  while (shown > 0 && ((bytes[shown] ?? 0) & 0xc0) === 0x80) shown -= 1;
  return `${bytes.subarray(0, shown).toString('utf8')}${marker(shown)}`;
}

/**
 * The cursor of the oldest entry the journal still holds for the unit: `--lines +1` is the oldest
 * entry, where `--lines 1` is the newest. Before systemd 254 the sign is not read, and the journal is
 * walked from a start it is given (`--since`), so the same line answers there too. Only the cursor is read, so the
 * entry's fields are shortened and an entry of any size is one short line. A journalctl that does
 * not take `+1` answers null, and the reader starts again from the journal's tail.
 */
async function oldestJournalCursor(query: SystemdJournalQuery): Promise<string | null> {
  const first = await journalEntries(
    query,
    ['--since', '@0', '--lines', '+1'],
    'shortened',
  );
  return first.exitCode === 0 ? (first.entries[0]?.__CURSOR ?? null) : null;
}

/**
 * Read one page of a unit's journal, with the journal's own cursor inside the token.
 *
 * The journal is one merged stream with a shared clock, so a unit has one channel
 * and not two. That is not a limitation worked around: `stdout` and `stderr` arrive
 * interleaved and journald records them by priority rather than by stream, so
 * offering `out` and `err` here would mean inventing a split systemd does not make.
 */
export async function readSystemdJournalLog(input: {
  query: SystemdJournalQuery;
  after?: string | undefined;
  maxBytes: number;
  maxLines: number;
  secrets?: readonly string[];
  declaredSecretNames?: number;
  running?: boolean;
}): Promise<RuntimeTargetLogSlice> {
  const redaction = {
    declaredNames: input.declaredSecretNames ?? (input.secrets ?? []).length,
    appliedValues: (input.secrets ?? []).length,
  };
  const requested = input.after === undefined ? null : decodeCursor(input.after);
  const oldest = () => oldestJournalCursor(input.query);
  /* The position an empty journal was answered with: whatever it holds by now comes after it. */
  const fromBeginning = input.after === CURSOR_PREFIX;
  if (input.after !== undefined && requested === null && !fromBeginning) {
    const available = await oldest();
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'truncated',
      stream: 'combined',
      firstAvailableCursor: available === null ? CURSOR_PREFIX : encodeCursor(available),
      reason: 'the cursor does not belong to this reader',
    });
  }
  const page = await journalPage(
    input.query,
    input.maxLines,
    fromBeginning
      ? ['--since', '@0']
      : requested === null
        ? []
        : ['--after-cursor', requested],
    fromBeginning ? '+' : '',
  );
  const nothingNew = requested !== null && page.entries.length === 0 && page.quiet;
  if (page.exitCode !== 0 && !nothingNew) {
    /*
     * A cursor the journal will not seek to is the rotation case of this kind:
     * `vacuum` and `SystemMaxUse` discard old entries, and the position a reader
     * holds stops existing. Saying "no new lines" here would describe a quiet
     * service, and the service was not quiet — it was rotated out from under the
     * reader, which is what `truncated` exists to say.
     */
    if (requested !== null) {
      const available = await oldest();
      return RuntimeTargetLogSliceSchema.parse({
        schema: 'runtime-target-log-slice/v1',
        status: 'truncated',
        stream: 'combined',
        firstAvailableCursor:
          available === null ? CURSOR_PREFIX : encodeCursor(available),
        reason: `the journal no longer holds this cursor: ${
          page.stderr.trim().slice(0, 160) || 'journalctl refused to seek'
        }`,
      });
    }
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'unsupported',
      stream: 'combined',
      reason: `the journal could not be read: ${
        page.stderr.trim().slice(0, 160) || 'journalctl failed'
      }`,
    });
  }
  const lines: string[] = [];
  let bytes = 0;
  let cursor = requested;
  for (const entry of page.entries) {
    const read = messageOf(entry);
    /* An entry with no message has no line, and the page is past it all the same. */
    if (read === null && !page.oversized) {
      cursor = entry.__CURSOR;
      continue;
    }
    const whole =
      read === null ? OVERSIZED_PAGE_ENTRY : redactRuntimeText(read, input.secrets ?? []);
    /* The byte ceiling stops the page, and the cursor stops with it, unless the page is empty. */
    const message =
      lines.length === 0 && Buffer.byteLength(whole) + 1 > input.maxBytes
        ? pageLine(whole, input.maxBytes)
        : whole;
    const size = Buffer.byteLength(message) + 1;
    if (lines.length > 0 && bytes + size > input.maxBytes) break;
    bytes += size;
    lines.push(message);
    cursor = entry.__CURSOR;
  }
  if (cursor === null) {
    /* Nothing read and no cursor to hand back: an empty journal answers as itself. */
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: input.running === false ? 'ended' : 'live',
      stream: 'combined',
      lines: [],
      cursor: CURSOR_PREFIX,
      tailCursor: CURSOR_PREFIX,
      byteLength: 0,
      redaction,
    });
  }
  const tailCursor =
    requested === null && input.maxLines === 1 && page.entries.length === 1
      ? cursor
      : ((await journalEntries(input.query, ['--lines', '1', '--reverse'], 'shortened'))
          .entries[0]?.__CURSOR ?? cursor);
  return RuntimeTargetLogSliceSchema.parse({
    schema: 'runtime-target-log-slice/v1',
    status: input.running === false ? 'ended' : 'live',
    stream: 'combined',
    lines,
    cursor: encodeCursor(cursor),
    tailCursor: encodeCursor(tailCursor),
    byteLength: bytes,
    redaction,
  });
}

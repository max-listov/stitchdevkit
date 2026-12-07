import { z } from 'zod';
import type { runFiniteCommand } from '../../../../src/index.ts';
import { parseJsonOrNull } from '../../../../src/index.ts';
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
  MESSAGE: z.union([z.string(), z.array(z.number().int())]).optional(),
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
): Promise<{
  exitCode: number | null;
  entries: z.infer<typeof EntrySchema>[];
  stderr: string;
  invalid: number;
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
  };
}

/**
 * Read one page of a unit's journal, with the journal's own cursor inside the token.
 *
 * The journal is one merged stream with a shared clock, so a unit has one channel
 * and not two. That is not a limitation worked around: `stdout` and `stderr` arrive
 * interleaved and journald records them by priority rather than by stream, so
 * offering `out` and `err` here would mean inventing a split systemd does not make —
 * the same invention the combined channel was refused for on pm2, in the other
 * direction.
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
  const oldest = async (): Promise<string | null> => {
    const first = await journalEntries(input.query, ['--lines', '1']);
    return first.entries[0]?.__CURSOR ?? null;
  };
  if (input.after !== undefined && requested === null) {
    const available = await oldest();
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'truncated',
      stream: 'combined',
      firstAvailableCursor: available === null ? CURSOR_PREFIX : encodeCursor(available),
      reason: 'the cursor does not belong to this reader',
    });
  }
  const page = await journalEntries(input.query, [
    '--lines',
    String(input.maxLines),
    ...(requested === null ? [] : ['--after-cursor', requested]),
  ]);
  if (page.exitCode !== 0) {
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
    const message = messageOf(entry);
    if (message === null) continue;
    const size = Buffer.byteLength(message) + 1;
    /* The byte ceiling stops the page, and the cursor stops with it. */
    if (bytes + size > input.maxBytes) break;
    bytes += size;
    lines.push(redactRuntimeText(message, input.secrets ?? []));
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
  const tail = await journalEntries(input.query, ['--lines', '1', '--reverse']);
  const tailCursor = tail.entries[0]?.__CURSOR ?? cursor;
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

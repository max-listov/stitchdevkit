import { open, stat } from 'node:fs/promises';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import type { RuntimeTargetLogStream } from '../owner/owner-inputs.ts';
import {
  type RuntimeTargetLogSlice,
  RuntimeTargetLogSliceSchema,
} from '../owner/owner-outcomes.ts';
import { redactRuntimeText } from '../target/endpoints.ts';
import { pageOfFile } from './file-page.ts';

/**
 * A position in a source that may be replaced under the reader.
 *
 * The device and inode are in the token because a byte offset alone cannot tell
 * "continue where I was" from "this is a different file now". Log files rotate:
 * the name stays, the file behind it does not. A reader given only an offset sees
 * a shorter file and reports a gap, or sees a longer one and reports lines from
 * the middle of someone else's output — and either way the person looking at the
 * panel concludes something about their service rather than about the log.
 */
const CursorSchema = z.strictObject({
  device: z.number().int(),
  inode: z.number().int(),
  offset: z.number().int().nonnegative(),
});
type Cursor = z.infer<typeof CursorSchema>;

const CURSOR_PREFIX = 'tl1_';

function encodeCursor(cursor: Cursor): string {
  return `${CURSOR_PREFIX}${Buffer.from(JSON.stringify(CursorSchema.parse(cursor))).toString('base64url')}`;
}

function decodeCursor(token: string): Cursor | null {
  if (!token.startsWith(CURSOR_PREFIX)) return null;
  const parsed = CursorSchema.safeParse(
    parseJsonOrNull(
      Buffer.from(token.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8'),
    ),
  );
  return parsed.success ? parsed.data : null;
}

/**
 * Read one page of a target's own output from a file the node knows about.
 *
 * Reading stops at the byte and line ceilings on purpose: this page is what a
 * panel holds open for hours, and one talkative service must not cost the node
 * its memory or the reader its channel. Every line goes through the same
 * redaction the operation log uses, from the same list — a second list would be
 * a promise that one of them stays current.
 */
export async function readTargetFileLog(input: {
  file: string;
  stream: RuntimeTargetLogStream;
  after?: string | undefined;
  /**
   * Which end of the source a page with no cursor starts at.
   *
   * `start` is the default and stays the default: reading a log from the
   * beginning is what "read all of it" means, and changing that under existing
   * callers would be a silent change of meaning. But it is the wrong answer to
   * the question a panel asks. Measured on a live service: the file held 1030622
   * bytes, its first line was from 09:11 and its last from 23:55, and a page ceiling
   * of 262144 bytes meant four pages to reach today — so a person pressing "output"
   * read lines fifteen hours old and had to press three more times to see now. On a
   * long-lived service that is thousands of presses, and the client cannot fix it
   * without paying megabytes for twenty lines.
   */
  from?: 'start' | 'end';
  maxBytes: number;
  maxLines: number;
  secrets?: readonly string[];
  /** How many names the action declared, whether or not they resolved to values. */
  declaredSecretNames?: number;
  /** Whether the target is still expected to write; a stopped one has ended. */
  running?: boolean;
}): Promise<RuntimeTargetLogSlice> {
  const attributes = await orNullWhenAbsent(() => stat(input.file));
  if (!attributes?.isFile()) {
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'not-found',
      stream: input.stream,
      reason: 'the declared log file does not exist on this node',
    });
  }
  const identity = { device: attributes.dev, inode: attributes.ino };
  const first = encodeCursor({ ...identity, offset: 0 });
  const requested = input.after === undefined ? null : decodeCursor(input.after);
  if (input.after !== undefined && requested === null) {
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'truncated',
      stream: input.stream,
      firstAvailableCursor: first,
      reason: 'the cursor does not belong to this reader',
    });
  }
  if (
    requested !== null &&
    (requested.device !== identity.device || requested.inode !== identity.inode)
  ) {
    /*
     * The name is the same and the file is not. This is the case the status
     * exists for: saying "no new lines" here would describe a service that had
     * gone quiet, and the service had not.
     */
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'truncated',
      stream: input.stream,
      firstAvailableCursor: first,
      reason: 'the source was replaced since this cursor was issued',
    });
  }
  /*
   * A tail page starts one ceiling back from the end and then skips whatever line
   * that landed in the middle of: a page that began mid-line would read as
   * corruption. If the whole file fits under the ceiling, the tail is the file.
   */
  const tailOffset = Math.max(0, attributes.size - input.maxBytes);
  const offset =
    requested?.offset ?? (input.from === 'end' && tailOffset > 0 ? tailOffset : 0);
  if (offset > attributes.size) {
    /* The same file, shorter than it was: truncated in place rather than moved. */
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'truncated',
      stream: input.stream,
      firstAvailableCursor: first,
      reason: 'the source is shorter than this cursor',
    });
  }
  const length = Math.min(input.maxBytes, attributes.size - offset);
  const buffer = Buffer.alloc(length);
  if (length > 0) {
    const handle = await open(input.file, 'r');
    try {
      await handle.read(buffer, 0, length, offset);
    } finally {
      await handle.close();
    }
  }
  /*
   * A page ends at the last complete line. A half line is not evidence of anything yet, and handing
   * it over would make the next page begin in the middle of a word. Only a line longer than the page
   * comes in parts: it would never be complete, and the reader would stop on it for ever.
   *
   * A tail page drops the line it began inside and keeps the LAST lines under the ceiling: the point
   * of asking for the end is the end. A page from the start keeps the first, so the cursor it hands
   * back is the position after what the reader has actually seen.
   */
  const tail = requested === null && input.from === 'end';
  const page = pageOfFile({
    bytes: buffer,
    full: length === input.maxBytes,
    inside: tail && offset > 0,
    keep: tail ? 'last' : 'first',
    maxLines: input.maxLines,
    secrets: input.secrets ?? [],
  });
  return RuntimeTargetLogSliceSchema.parse({
    schema: 'runtime-target-log-slice/v1',
    status: input.running === false ? 'ended' : 'live',
    stream: input.stream,
    lines: page.lines.map((line) => redactRuntimeText(line, input.secrets ?? [])),
    cursor: encodeCursor({ ...identity, offset: offset + page.end }),
    byteLength: page.end - page.start,
    /*
     * Where the source ends right now, so a reader that wants only what happens
     * next can jump there in one call instead of paging through the history it
     * does not want.
     */
    tailCursor: encodeCursor({ ...identity, offset: attributes.size }),
    redaction: {
      declaredNames: input.declaredSecretNames ?? (input.secrets ?? []).length,
      appliedValues: (input.secrets ?? []).length,
    },
  });
}

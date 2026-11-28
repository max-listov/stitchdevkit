import { z } from 'zod';
import type { runFiniteCommand } from '../../../../src/index.ts';
import { parseJsonOrNull } from '../../../../src/index.ts';
import type { RuntimeTargetLogStream } from '../owner/owner-inputs.ts';
import {
  type RuntimeTargetLogSlice,
  RuntimeTargetLogSliceSchema,
} from '../owner/owner-outcomes.ts';
import { redactRuntimeText } from '../target/endpoints.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from './host-output.ts';

/**
 * A position in a container's log, which is a time and an identity together.
 *
 * `docker logs` offers `--since`/`--until` by time and `--tail` by count, and
 * neither is an offset — but the `json-file` driver stamps every record with a
 * nanosecond time, and those stamps are unique: measured across 5 869 629 records
 * of one container, zero collisions, one record per stamp. A position therefore
 * exists on this driver; it is written as a time rather than as a number.
 *
 * The identity has to travel with it because a time alone survives a recreation.
 * A container that is removed and started again is a new history under a new id,
 * exactly as a rotated file is a new inode, and a cursor that only carried the
 * time would silently resume in somebody else's log. Both halves are therefore in
 * the token, and the token stays opaque so no consumer learns which kind it holds.
 *
 * `at: null` means "before the first line". That is a real position — a reader
 * that has seen an empty log still holds the container it was reading — and it is
 * why this cursor has no bare-prefix sentinel: the sentinel would have thrown away
 * the identity precisely on the page where nothing else was learned.
 */
const CursorSchema = z.strictObject({
  container: z.string().min(1).max(128),
  at: z.string().min(1).max(64).nullable(),
});
type ContainerCursor = z.infer<typeof CursorSchema>;
const CURSOR_PREFIX = 'cl1_';

function encodeCursor(cursor: ContainerCursor): string {
  return `${CURSOR_PREFIX}${Buffer.from(
    JSON.stringify(CursorSchema.parse(cursor)),
  ).toString('base64url')}`;
}

function decodeCursor(token: string): ContainerCursor | null {
  if (!token.startsWith(CURSOR_PREFIX)) return null;
  const parsed = CursorSchema.safeParse(
    parseJsonOrNull(
      Buffer.from(token.slice(CURSOR_PREFIX.length), 'base64url').toString(),
    ),
  );
  return parsed.success ? parsed.data : null;
}

/**
 * The engine's stamp, padded so that two of them can be compared as text.
 *
 * `docker logs --timestamps` prints RFC3339 with a nanosecond fraction, and the
 * fraction is written without its trailing zeros — the same instant appears as
 * `…:24.61962076Z` in the engine's own file and `…:24.619620760Z` on the command's
 * output. Compared as plain strings those two order wrongly against their
 * neighbours, and the comparison is what decides whether a line is old or new.
 * Padding to nine digits makes the text order the time order; it is not arithmetic
 * on the stamp, and deliberately so — see the filter below.
 */
function comparable(stamp: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(stamp);
  if (!match?.[1]) return null;
  return `${match[1]}.${(match[2] ?? '').padEnd(9, '0')}Z`;
}

type StampedLine = { at: string; key: string; text: string };

function parseStamped(output: string): StampedLine[] {
  const lines: StampedLine[] = [];
  for (const line of output.split('\n')) {
    if (line.length === 0) continue;
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const at = line.slice(0, space);
    const key = comparable(at);
    /*
     * A line the engine did not stamp cannot be placed, and placing it anyway is
     * the invention this reader exists to avoid. It is dropped rather than given
     * a neighbour's time, because a line at the wrong position reads as an event
     * that did not happen there.
     */
    if (key === null) continue;
    lines.push({ at, key, text: line.slice(space + 1) });
  }
  return lines;
}

type ContainerLogQuery = {
  command: typeof runFiniteCommand;
  /** The engine binary and the scope arguments this target already uses. */
  engineCommand: string;
  scopeArgs: readonly string[];
  containerRef: string;
  signal: AbortSignal;
};

async function inspectContainer(
  query: ContainerLogQuery,
): Promise<{ id: string; driver: string } | { failure: string }> {
  const result = await query.command({
    argv: [
      query.engineCommand,
      ...query.scopeArgs,
      'inspect',
      '--format',
      '{{.Id}} {{.HostConfig.LogConfig.Type}}',
      query.containerRef,
    ],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
    signal: query.signal,
  });
  if (result.exitCode !== 0)
    return {
      failure:
        hostOutputText(result, 'stderr').trim().slice(0, 120) ||
        'the engine refused inspect',
    };
  const [id, driver] = hostOutputText(result, 'stdout').trim().split(/\s+/, 2);
  if (!id || !driver) return { failure: 'the engine did not name a log driver' };
  return { id, driver };
}

/**
 * Which channels a container has, and why all three of them are real here.
 *
 * The `json-file` driver keeps both streams in ONE file, tagged per record and
 * stamped from one clock; read directly, 40 records of two interleaved streams are
 * unique and strictly increasing in file order. `combined` is therefore a channel
 * this source already has, not a merge invented on top of two sources — which is
 * what separates it from pm2 and launchd, whose two files rotate apart with no
 * shared clock. One rule, coming out the other way on a different source.
 *
 * The command splits them back apart for us: `docker logs` writes the container's
 * stdout to its own stdout and stderr to its own stderr, so `out` and `err` are the
 * two captures and `combined` is the two merged on the stamp they already share.
 */
const AVAILABLE_STREAMS: readonly RuntimeTargetLogStream[] = ['out', 'err', 'combined'];

async function fetchPage(
  query: ContainerLogQuery,
  stream: RuntimeTargetLogStream,
  tail: readonly string[],
): Promise<{ exitCode: number | null; stderr: string; lines: StampedLine[] }> {
  const result = await query.command({
    argv: [
      query.engineCommand,
      ...query.scopeArgs,
      'logs',
      '--timestamps',
      ...tail,
      query.containerRef,
    ],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
    signal: query.signal,
  });
  const out = stream === 'err' ? [] : parseStamped(hostOutputText(result, 'stdout'));
  const error = stream === 'out' ? [] : parseStamped(hostOutputText(result, 'stderr'));
  const lines = [...out, ...error].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  /*
   * The engine writes its own complaints to the same stderr the container's `err`
   * channel arrives on, so an exit code is the only thing that separates "the
   * service said this" from "the engine refused". An unstamped line is already
   * dropped above, which is what a complaint looks like.
   */
  return { exitCode: result.exitCode, stderr: hostOutputText(result, 'stderr'), lines };
}

/**
 * Read one page of a container's log, positioned by the engine's own stamp.
 *
 * The continuation asks `--since <stamp>` and then DISCARDS every line whose stamp
 * is less than or equal to the one the cursor holds. The discard is a filter and
 * not arithmetic, and that is the whole decision in this function: `--since` was
 * measured to be INCLUSIVE — asking from the 25th line's stamp returns the 25th
 * line — so a cursor used naively repeats its last line on every follow. A repeat
 * is worse than a gap, because a gap is visible as a gap while a repeated line
 * reads as a new event that never occurred. The obvious alternative, adding one
 * nanosecond to the stamp before asking, moves the decision into arithmetic on a
 * format whose precision is the engine's business and nothing outside can check —
 * that is exactly where an off-by-one lives. Asking for one line too many and
 * dropping it is checkable, and the negative control that reddens on a repeat is
 * the test that keeps it so.
 */
export async function readContainerLog(input: {
  query: ContainerLogQuery;
  stream: RuntimeTargetLogStream;
  after?: string | undefined;
  maxBytes: number;
  maxLines: number;
  secrets?: readonly string[];
  declaredSecretNames?: number;
  running?: boolean;
}): Promise<RuntimeTargetLogSlice> {
  const { stream } = input;
  const redaction = {
    declaredNames: input.declaredSecretNames ?? (input.secrets ?? []).length,
    appliedValues: (input.secrets ?? []).length,
  };
  const inspected = await inspectContainer(input.query);
  if ('failure' in inspected)
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'not-found',
      stream,
      reason: `this container could not be inspected: ${inspected.failure}`,
    });
  /*
   * Declared by DRIVER, not by engine. Three facts hold this reader up — the stamp
   * is unique, it increases, and `--since` includes it — and all three are measured
   * on `json-file` alone. `journald`, `local`, `syslog` and the remote drivers store
   * elsewhere, so the measurement does not reach them and neither does the page.
   * They are refused by name, which is the difference between an unknown and a
   * failure.
   */
  if (inspected.driver !== 'json-file')
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'unsupported',
      stream,
      reason: `the ${inspected.driver} log driver has no measured position; only json-file does`,
    });

  const truncated = (reason: string): RuntimeTargetLogSlice =>
    RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'truncated',
      stream,
      firstAvailableCursor: encodeCursor({ container: inspected.id, at: null }),
      reason,
    });

  const requested = input.after === undefined ? null : decodeCursor(input.after);
  if (input.after !== undefined && requested === null)
    return truncated('the cursor does not belong to this reader');
  /*
   * A recreated container is a new history under a new id, and answering it with an
   * empty page would say the service went quiet. It did not: its log was replaced,
   * which is what `truncated` means on every other kind here too.
   */
  if (requested !== null && requested.container !== inspected.id)
    return truncated(
      'this container was recreated; the previous log is no longer readable',
    );

  const page = await fetchPage(
    input.query,
    stream,
    /*
     * `--tail` counts the file's records and not one channel's, so a first page of
     * a single channel may come back shorter than asked while the other channel
     * fills the count. That costs a page, never a position: what is read is exact
     * and the cursor after it is exact, so the next call continues from the line
     * that was actually delivered.
     */
    requested?.at ? ['--since', requested.at] : ['--tail', String(input.maxLines)],
  );
  if (page.exitCode !== 0)
    return RuntimeTargetLogSliceSchema.parse({
      schema: 'runtime-target-log-slice/v1',
      status: 'unsupported',
      stream,
      reason: `the container log could not be read: ${
        page.stderr.trim().slice(0, 140) || 'the engine refused logs'
      }`,
      availableStreams: [...AVAILABLE_STREAMS],
    });

  const floor = requested?.at ? comparable(requested.at) : null;
  const lines: string[] = [];
  let bytes = 0;
  let cursor = requested?.at ?? null;
  for (const line of page.lines) {
    /* The inclusive border, closed by comparison rather than by adding a nanosecond. */
    if (floor !== null && line.key <= floor) continue;
    if (lines.length >= input.maxLines) break;
    const size = Buffer.byteLength(line.text) + 1;
    /* The byte ceiling stops the page, and the cursor stops with it. */
    if (bytes + size > input.maxBytes) break;
    bytes += size;
    lines.push(redactRuntimeText(line.text, input.secrets ?? []));
    cursor = line.at;
  }

  /*
   * The end of the source, asked on the combined view whichever channel was read.
   * The engine keeps one file and `--tail` counts its records, not one stream's, so
   * asking `--tail 1` for `out` returns nothing at all whenever the last record
   * happened to be an `err` one — and a tail cursor that disappears because the
   * service wrote to the other channel is a position that lies about the source.
   * The stamp is shared, so the end of the file is the end of every channel in it.
   */
  const tail = await fetchPage(input.query, 'combined', ['--tail', '1']);
  const tailCursor = tail.lines.at(-1)?.at ?? cursor;
  return RuntimeTargetLogSliceSchema.parse({
    schema: 'runtime-target-log-slice/v1',
    status: input.running === false ? 'ended' : 'live',
    stream,
    lines,
    cursor: encodeCursor({ container: inspected.id, at: cursor }),
    tailCursor: encodeCursor({ container: inspected.id, at: tailCursor }),
    byteLength: bytes,
    redaction,
  });
}

import { signalExitStatus } from '../../../src/command.ts';
import {
  formatBunTestFailureTail,
  type ParsedBunTestSummary,
} from '../foreign-text/bun-test.ts';

/* What the shards of one `bun test` run report, and the one exit code they add up to. */

const [STDERR_HEAD, STDERR_TAIL] = [4_096, 65_536];
const NEWLINE_BYTE = 0x0a;
/** Bound a single unterminated line held for one shard before forwarding it directly. */
const MAX_SHARD_LINE_BUFFER_BYTES = 1024 * 1024;

export interface ShardLineBuffer {
  push(bytes: Uint8Array): void;
  flush(): void;
}

/**
 * Buffer raw pipe chunks from one shard up to newline boundaries so concurrent shards never splice
 * lines together (for example, `bun test` emits its banner and trailing newline in separate writes).
 * Any unterminated run reaching `maxBytes` is emitted immediately to keep memory bounded.
 */
export function createShardLineBuffer(
  write: (bytes: Uint8Array) => void,
  maxBytes: number = MAX_SHARD_LINE_BUFFER_BYTES,
): ShardLineBuffer {
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  const emitPending = (extra?: Uint8Array) => {
    const total = pendingBytes + (extra?.byteLength ?? 0);
    if (total === 0) return;
    if (pending.length === 0 && extra !== undefined) {
      write(extra);
      return;
    }
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const part of pending) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    if (extra !== undefined) joined.set(extra, offset);
    pending = [];
    pendingBytes = 0;
    write(joined);
  };
  return {
    push(bytes) {
      if (bytes.byteLength === 0) return;
      const lastNewline = bytes.lastIndexOf(NEWLINE_BYTE);
      if (lastNewline >= 0) {
        emitPending(bytes.subarray(0, lastNewline + 1));
        if (lastNewline + 1 < bytes.byteLength) {
          const rest = Uint8Array.from(bytes.subarray(lastNewline + 1));
          pending.push(rest);
          pendingBytes = rest.byteLength;
          if (pendingBytes >= maxBytes) emitPending();
        }
        return;
      }
      const copy = Uint8Array.from(bytes);
      pending.push(copy);
      pendingBytes += copy.byteLength;
      if (pendingBytes >= maxBytes) emitPending();
    },
    flush() {
      emitPending();
    },
  };
}

export interface ShardResult {
  /** `shard 2/4`, or what else ran as a process of its own. */
  readonly name: string;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timingsFile: string | null;
  readonly summary: ParsedBunTestSummary;
  readonly captured: string;
}

export function createStderrTail() {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let [head, tail, truncated] = ['', '', false];
  const append = (chunk: string) => {
    if (head.length < STDERR_HEAD) head += chunk.slice(0, STDERR_HEAD - head.length);
    tail += chunk;
    if (tail.length > STDERR_TAIL) {
      tail = tail.slice(-STDERR_TAIL);
      truncated = true;
    }
  };
  return {
    push: (bytes: Uint8Array) => append(decoder.decode(bytes, { stream: true })),
    finish: () => {
      const rest = decoder.decode();
      if (rest.length > 0) append(rest);
      return truncated ? `${head}\n${tail}` : tail;
    },
  };
}

const isSummaryValid = (s: ParsedBunTestSummary, allowEmpty: boolean): boolean =>
  s.hasSummary || (allowEmpty && s.noTestsFound && s.totalFiles === null);

/**
 * The whole run in the words of `bun test`: the shards each printed a summary of their own, and
 * whoever reads the last one of the output would take one shard for the suite.
 */
function bunSummaryOf(
  total: Omit<ParsedBunTestSummary, 'hasSummary' | 'noTestsFound' | 'totalFiles'>,
  wallMs: number,
): string {
  const { pass, skip, todo, fail, errors, assertions } = total;
  const files = total.filesRan ?? 0;
  const tests = pass + skip + todo + fail;
  return [
    '',
    ` ${pass} pass`,
    ...(skip > 0 ? [` ${skip} skip`] : []),
    ...(todo > 0 ? [` ${todo} todo`] : []),
    ` ${fail} fail`,
    ...(errors > 0 ? [` ${errors} error${errors === 1 ? '' : 's'}`] : []),
    ...(assertions > 0 ? [` ${assertions} expect() calls`] : []),
    `Ran ${tests} test${tests === 1 ? '' : 's'} across ${files} file${files === 1 ? '' : 's'}. [${(wallMs / 1000).toFixed(2)}s]`,
  ].join('\n');
}

/** Say what every process of the run did and return the exit code they add up to. */
export function summarizeShards(
  results: readonly ShardResult[],
  run: { shards: number; aloneFiles: number; wallMs: number; passWithNoTests: boolean },
  report: (line: string) => void,
): number {
  const { shards: shardCount, aloneFiles, wallMs, passWithNoTests } = run;
  let [pass, fail, skip, todo, errors, files, sumMs] = [0, 0, 0, 0, 0, 0, 0];
  let assertions = 0;
  let [sigCode, firstNonZero]: [number | null, number | null] = [null, null];
  let badSummary = false;
  for (const s of results) {
    sumMs += s.durationMs;
    pass += s.summary.pass;
    fail += s.summary.fail;
    skip += s.summary.skip;
    todo += s.summary.todo;
    errors += s.summary.errors;
    assertions += s.summary.assertions;
    if (s.summary.filesRan !== null) files += s.summary.filesRan;
    if (s.signal !== null) {
      sigCode ??= signalExitStatus(s.signal);
      if (shardCount > 1) report(`→ ${s.name} terminated by ${s.signal}`);
    } else if (s.exitCode !== 0) {
      firstNonZero ??= s.exitCode ?? 1;
      if (shardCount > 1) report(`→ ${s.name} failed (exit ${s.exitCode ?? 1})`);
    } else if (!isSummaryValid(s.summary, passWithNoTests)) {
      badSummary = true;
      report(`→ ${s.name} exited 0 without a bun test summary`);
      const tail = formatBunTestFailureTail(s.captured);
      if (tail.length > 0) report(tail);
    }
  }
  const zeroFiles =
    sigCode === null &&
    firstNonZero === null &&
    !badSummary &&
    files === 0 &&
    !passWithNoTests;
  if (zeroFiles)
    report('→ devkit run shards: matched 0 test files (pass --pass-with-no-tests)');
  if (shardCount > 1) {
    const extra = `${todo > 0 ? `, ${todo} todo` : ''}${errors > 0 ? `, ${errors} errors` : ''}`;
    report(
      `devkit run shards: ${shardCount} shards, ${files} files${aloneFiles > 0 ? ` (${aloneFiles} alone)` : ''}, ${pass} pass, ${fail} fail, ${skip} skip${extra}, wall ${(wallMs / 1000).toFixed(1)}s (sum ${(sumMs / 1000).toFixed(1)}s)`,
    );
    /* A process that ended without its counts leaves none for the whole: a sum would read as green. */
    if (results.every(({ summary }) => summary.hasSummary))
      report(
        bunSummaryOf(
          { pass, skip, todo, fail, errors, assertions, filesRan: files },
          wallMs,
        ),
      );
  }
  if (sigCode !== null) return sigCode;
  if (firstNonZero !== null) return firstNonZero;
  return badSummary || zeroFiles || fail > 0 || errors > 0 ? 1 : 0;
}

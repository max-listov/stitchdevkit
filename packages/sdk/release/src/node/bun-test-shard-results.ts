import { signalExitStatus } from '../../../src/command.ts';
import {
  formatBunTestFailureTail,
  type ParsedBunTestSummary,
} from '../foreign-text/bun-test.ts';

/* What the shards of one `bun test` run report, and the one exit code they add up to. */

const [STDERR_HEAD, STDERR_TAIL] = [4_096, 65_536];

export interface ShardResult {
  readonly index: number;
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

export function summarizeShards(
  results: readonly ShardResult[],
  shardCount: number,
  wallMs: number,
  passWithNoTests: boolean,
  report: (line: string) => void,
): number {
  let [pass, fail, skip, todo, errors, files, sumMs] = [0, 0, 0, 0, 0, 0, 0];
  let [sigCode, firstNonZero]: [number | null, number | null] = [null, null];
  let badSummary = false;
  for (const s of results) {
    sumMs += s.durationMs;
    pass += s.summary.pass;
    fail += s.summary.fail;
    skip += s.summary.skip;
    todo += s.summary.todo;
    errors += s.summary.errors;
    if (s.summary.filesRan !== null) files += s.summary.filesRan;
    if (s.signal !== null) {
      sigCode ??= signalExitStatus(s.signal);
      if (shardCount > 1)
        report(`→ shard ${s.index}/${shardCount} terminated by ${s.signal}`);
    } else if (s.exitCode !== 0) {
      firstNonZero ??= s.exitCode ?? 1;
      if (shardCount > 1)
        report(`→ shard ${s.index}/${shardCount} failed (exit ${s.exitCode ?? 1})`);
    } else if (!isSummaryValid(s.summary, passWithNoTests)) {
      badSummary = true;
      report(`→ shard ${s.index}/${shardCount} exited 0 without a bun test summary`);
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
    report('→ devkit-run shards: matched 0 test files (pass --pass-with-no-tests)');
  if (shardCount > 1) {
    const extra = `${todo > 0 ? `, ${todo} todo` : ''}${errors > 0 ? `, ${errors} errors` : ''}`;
    report(
      `devkit-run shards: ${shardCount} shards, ${files} files, ${pass} pass, ${fail} fail, ${skip} skip${extra}, wall ${(wallMs / 1000).toFixed(1)}s (sum ${(sumMs / 1000).toFixed(1)}s)`,
    );
  }
  if (sigCode !== null) return sigCode;
  if (firstNonZero !== null) return firstNonZero;
  return badSummary || zeroFiles || fail > 0 || errors > 0 ? 1 : 0;
}

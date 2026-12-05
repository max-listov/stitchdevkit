import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cgroupMemoryLimitMb } from '../../../src/cgroup-memory-limit.ts';
import {
  ambientEnvironmentWithoutInspector,
  type CommandEnvironment,
  declaredEnvironment,
  runFiniteCommand,
  signalExitStatus,
} from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import { runScratchRoot, takeRunScratchRoot } from '../../../src/run-scratch-root.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { WAVE_CONCURRENCY_ENV } from '../../../src/wave-runner.ts';
import {
  formatBunTestFailureTail,
  type ParsedBunTestSummary,
  parseBunTestSummary,
} from '../foreign-text/bun-test.ts';
import {
  mergeBunTestTimingsCache,
  readValidBunTestTimings,
  resolveBunTestTimingsCachePath,
} from './bun-test-timings.ts';
import type { HeldNodeRun } from './held-run.ts';
import {
  NodeRunInterruptedError,
  runPlaceEnvironment,
  withNodeRunPlace,
} from './run-place.ts';
import {
  formatShardReentryArgs,
  hasPassWithNoTestsFlag,
  type RunArguments,
  type ShardCountSpec,
} from './run-place-args.ts';
import { runNodeRunCommand } from './run-place-command.ts';
import { readNodeRunQueuePolicy } from './run-queue-policy.ts';
import { buildScopeReentryArgv } from './run-scope-reentry.ts';

const [SHARD_MEMORY_MB, AUTO_SHARD_CAP, STOP_GRACE_MS, DRAIN_MS] = [384, 8, 5_000, 5_000];
const [STDERR_HEAD, STDERR_TAIL] = [4_096, 65_536];
const SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const SHARD_SCRATCH_PREFIX = 's';
const SHORT_SCRATCH_ROOT_PREFIX = 'dk';
const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const MIN_SHARD_SOCKET_HEADROOM_BYTES = 60;
const MAX_SHARD_TMPDIR_BYTES =
  MAX_UNIX_SOCKET_PATH_BYTES - MIN_SHARD_SOCKET_HEADROOM_BYTES;
/** Worst-case suffix under the scratch base: `/s-XXXXXX/32` (12 bytes). */
const SHARD_TMP_SUFFIX_BYTES = '/s-XXXXXX/32'.length;

async function realpathOrResolve(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch {
    // tolerates: non-existent temporary base falls back to lexical resolution for length check.
    return path.resolve(directory);
  }
}

/**
 * Resolve the scratch root for sharded `bun test` runs so each shard's `realpath(TMPDIR)`
 * leaves at least 60 bytes below the 103-byte portable Unix `sun_path` limit.
 *
 * When the caller's temporary directory is already short (typical Linux `/tmp`), keeps the
 * standard `<tmp>/stitchdevkit-<uid>` root. When it is long (for example macOS
 * `/private/var/folders/.../T`), switches to a short `0700` account-owned root under
 * `<shortTemporary>/dk-<uid>`.
 */
export async function resolveShardScratchBase(
  input: {
    environment?: Readonly<Record<string, string | undefined>>;
    platform?: NodeJS.Platform;
    shortTemporary?: string;
  } = {},
): Promise<string> {
  const env = input.environment ?? Bun.env;
  const platform = input.platform ?? process.platform;
  const envTmp = env.TMPDIR?.trim();
  const preferredTemporary = envTmp && envTmp.length > 0 ? envTmp : os.tmpdir();
  const resolvedPreferred = await realpathOrResolve(preferredTemporary);
  const projectedDefaultBytes =
    Buffer.byteLength(runScratchRoot(resolvedPreferred)) + SHARD_TMP_SUFFIX_BYTES;
  if (platform === 'win32' || projectedDefaultBytes <= MAX_SHARD_TMPDIR_BYTES) {
    return await takeRunScratchRoot({ temporary: preferredTemporary });
  }
  const projectedShortInPreferredBytes =
    Buffer.byteLength(
      runScratchRoot(resolvedPreferred, undefined, SHORT_SCRATCH_ROOT_PREFIX),
    ) + SHARD_TMP_SUFFIX_BYTES;
  if (projectedShortInPreferredBytes <= MAX_SHARD_TMPDIR_BYTES) {
    return await takeRunScratchRoot({
      temporary: preferredTemporary,
      prefix: SHORT_SCRATCH_ROOT_PREFIX,
    });
  }
  const shortTemporary = input.shortTemporary ?? `${path.sep}tmp`;
  return await takeRunScratchRoot({
    temporary: shortTemporary,
    prefix: SHORT_SCRATCH_ROOT_PREFIX,
  });
}

export interface AutoShardBudgetInput {
  readonly cpuPercent: number | null;
  readonly memoryLimitMb: number | null;
  readonly availableParallelism: number;
  readonly concurrentRuns: number;
  readonly waveConcurrency: number;
}

interface ShardResult {
  readonly index: number;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timingsFile: string | null;
  readonly summary: ParsedBunTestSummary;
  readonly captured: string;
}

/** Pure shard-count decision for `--shards auto`, bounded by CPU, cgroup memory and concurrency. */
export function computeAutoShardCount(input: AutoShardBudgetInput): number {
  const wave = Math.max(1, Math.floor(input.waveConcurrency));
  const runs = Math.max(1, Math.floor(input.concurrentRuns));
  const halfCores = Math.max(1, Math.floor(input.availableParallelism * 0.5));
  const base =
    input.memoryLimitMb !== null || input.cpuPercent !== null
      ? Math.max(
          1,
          Math.min(
            input.cpuPercent !== null
              ? Math.max(1, Math.floor(input.cpuPercent / 100))
              : halfCores,
            input.memoryLimitMb !== null
              ? Math.max(1, Math.floor(input.memoryLimitMb / SHARD_MEMORY_MB))
              : AUTO_SHARD_CAP,
          ),
        )
      : Math.max(1, Math.floor(Math.min(halfCores, AUTO_SHARD_CAP) / runs));
  return Math.min(AUTO_SHARD_CAP, Math.max(1, Math.floor(base / wave)));
}

/** Resolve `--shards auto` from cgroup limits, held scope budget, queue policy and wave concurrency. */
export async function resolveAutoShardCount(input: {
  held?: HeldNodeRun | null;
  requestedMemoryMb?: number;
  grantedMemoryMb?: number | null;
  environment?: Readonly<Record<string, string | undefined>>;
  profileFile?: string;
  availableParallelism?: number;
  readCgroupMemoryLimitMb?: () => Promise<number | null>;
  readQueuePolicy?: typeof readNodeRunQueuePolicy;
}): Promise<number> {
  const env = input.environment ?? Bun.env;
  const cgroupMb = await (input.readCgroupMemoryLimitMb ?? cgroupMemoryLimitMb)();
  const limits = [input.requestedMemoryMb, input.grantedMemoryMb, cgroupMb].filter(
    (v): v is number => v !== null && v !== undefined && Number.isFinite(v) && v > 0,
  );
  const memoryLimitMb = limits.length > 0 ? Math.min(...limits) : null;
  const cpuPercent = input.held?.cpuPercent ?? null;
  // tolerates: absent or unreadable queue policy falls back to single-run shard sizing.
  const queue =
    memoryLimitMb === null && cpuPercent === null
      ? await (input.readQueuePolicy ?? readNodeRunQueuePolicy)({
          profileFile: input.profileFile,
          environment: env,
        }).catch(() => null)
      : null;
  const rawWave = env[WAVE_CONCURRENCY_ENV]?.trim() ?? '';
  return computeAutoShardCount({
    cpuPercent,
    memoryLimitMb,
    availableParallelism: input.availableParallelism ?? os.availableParallelism(),
    concurrentRuns: queue?.concurrentRuns ?? 1,
    waveConcurrency: /^[1-9]\d*$/u.test(rawWave) ? Number(rawWave) : 1,
  });
}

function createStderrTail() {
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

function summarizeShards(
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

/** Run `bun test` across `N` concurrent isolated shards inside one scratch root and signal group. */
export async function runShardedBunTest(input: {
  argv: readonly [string, ...string[]];
  shards: ShardCountSpec;
  cwd?: string;
  environment: CommandEnvironment;
  held?: HeldNodeRun | null;
  requestedMemoryMb?: number;
  grantedMemoryMb?: number | null;
  profileFile?: string;
  signal?: AbortSignal;
  onStart?: () => void;
  report?: (line: string) => void;
  writeStdout?: (bytes: Uint8Array) => void;
  writeStderr?: (bytes: Uint8Array) => void;
}): Promise<number> {
  const cwd = input.cwd ?? process.cwd();
  const report = input.report ?? ((line: string) => console.error(line));
  const writeOut = input.writeStdout ?? ((b: Uint8Array) => void process.stdout.write(b));
  const writeErr = input.writeStderr ?? ((b: Uint8Array) => void process.stderr.write(b));
  const envRec = input.environment === 'ambient' ? Bun.env : input.environment.declared;
  const shardCount =
    typeof input.shards === 'number'
      ? input.shards
      : await resolveAutoShardCount({ ...input, environment: envRec });
  const ending = new AbortController();
  let receivedSignal: NodeJS.Signals | null = null;
  const onSignal = (s: NodeJS.Signals) => {
    receivedSignal = s;
    if (!ending.signal.aborted) ending.abort(new TerminalCommandSignal(s));
  };
  for (const s of SIGNALS) process.on(s, onSignal);
  const sig = input.signal
    ? AbortSignal.any([input.signal, ending.signal])
    : ending.signal;
  let scratch: Awaited<ReturnType<typeof acquireRunScratch>> | null = null;
  try {
    const scratchBase = await resolveShardScratchBase({ environment: envRec });
    scratch = await acquireRunScratch({
      base: scratchBase,
      prefix: SHARD_SCRATCH_PREFIX,
      handleSignals: false,
      signal: sig,
    });
    const root = scratch.root;
    const passWithNoTests = hasPassWithNoTestsFlag(input.argv);
    const cachePath =
      shardCount > 1
        ? await resolveBunTestTimingsCachePath({ cwd, environment: envRec, report })
        : null;
    const validCache =
      cachePath && (await readValidBunTestTimings(cachePath, { report }))
        ? cachePath
        : null;
    const shardTemps: string[] = [];
    for (let i = 0; i < shardCount; i += 1) {
      const shardTmp = path.join(root, String(i + 1));
      await mkdirExactMode(shardTmp, { mode: 0o700, recursive: true });
      shardTemps.push(shardTmp);
    }
    input.onStart?.();
    const wallStart = performance.now();
    const settled = await Promise.allSettled(
      Array.from({ length: shardCount }, async (_, i): Promise<ShardResult> => {
        const index = i + 1;
        const shardTmp = shardTemps[i] ?? path.join(root, String(index));
        const timingsFile =
          shardCount > 1 && cachePath !== null
            ? path.join(root, `t-${index}.json`)
            : null;
        const argv: [string, ...string[]] =
          shardCount === 1
            ? [...input.argv]
            : [
                input.argv[0],
                input.argv[1] ?? 'test',
                `--shard=${index}/${shardCount}`,
                ...(timingsFile ? [`--timings=${timingsFile}`] : []),
                ...(validCache ? [`--timings=${validCache}`] : []),
                ...(timingsFile ? ['--update-timings'] : []),
                ...input.argv.slice(2),
              ];
        const tmp = { TMPDIR: shardTmp, TEMP: shardTmp, TMP: shardTmp };
        const environment =
          input.environment === 'ambient'
            ? ambientEnvironmentWithoutInspector(tmp)
            : declaredEnvironment({ ...input.environment.declared, ...tmp });
        const tail = createStderrTail();
        const startedAt = performance.now();
        const outcome = await runFiniteCommand({
          argv,
          cwd,
          environment,
          group: 'own',
          descendants: 'terminate-after-leader',
          stop: { target: 'group', graceMs: STOP_GRACE_MS },
          drainTimeoutMs: DRAIN_MS,
          signal: sig,
          output: {
            stream: (bytes, ch) => {
              if (ch === 'stdout') writeOut(bytes);
              else {
                tail.push(bytes);
                writeErr(bytes);
              }
            },
          },
        });
        const captured = tail.finish();
        return {
          index,
          durationMs: performance.now() - startedAt,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          timingsFile,
          summary: parseBunTestSummary(captured),
          captured,
        };
      }),
    );
    if (receivedSignal !== null) throw new TerminalCommandSignal(receivedSignal);
    if (input.signal?.aborted) {
      const r = input.signal.reason;
      if (r instanceof NodeRunInterruptedError) throw new TerminalCommandSignal('SIGINT');
      if (r instanceof TerminalCommandSignal) throw r;
      throw r instanceof Error ? r : new Error('bun-test-shards-aborted', { cause: r });
    }
    const results = settled.map((e) => {
      if (e.status === 'rejected') throw e.reason;
      return e.value;
    });
    if (cachePath !== null) {
      const okFiles = results.flatMap((s) =>
        s.exitCode === 0 &&
        s.signal === null &&
        s.summary.hasSummary &&
        s.summary.fail === 0 &&
        s.summary.errors === 0 &&
        s.timingsFile
          ? [s.timingsFile]
          : [],
      );
      if (okFiles.length > 0)
        await mergeBunTestTimingsCache({ cachePath, shardTimingsFiles: okFiles, report });
    }
    return summarizeShards(
      results,
      shardCount,
      performance.now() - wallStart,
      passWithNoTests,
      report,
    );
  } finally {
    try {
      await scratch?.release();
    } finally {
      for (const s of SIGNALS) process.off(s, onSignal);
    }
  }
}

/** Run sharded `bun test` inside one shared node run place (with single-scope re-entry). */
export async function runShardedBunTestInNodePlace(
  input: Omit<
    RunArguments,
    'attempts' | 'planPath' | 'observeOnly' | 'shards' | 'argv'
  > & {
    shards: ShardCountSpec;
    argv: readonly [string, ...string[]];
    runtimeMaxSeconds: number;
    cwd?: string;
    onStart?: () => void;
    report: (line: string) => void;
    wrapExecution?: (action: () => Promise<number>) => Promise<number>;
    deps?: Parameters<typeof withNodeRunPlace>[0]['deps'] & {
      execute?: typeof runNodeRunCommand;
    };
  },
): Promise<{ status: 'refused'; message: string } | { status: 'ran'; exitCode: number }> {
  const wrap = input.wrapExecution ?? ((action: () => Promise<number>) => action());
  const execute = input.deps?.execute ?? runNodeRunCommand;
  const runShards = (
    env: CommandEnvironment,
    held: HeldNodeRun | null,
    mem: number | null,
    sig?: AbortSignal,
  ) =>
    wrap(() =>
      runShardedBunTest({
        argv: input.argv,
        shards: input.shards,
        cwd: input.cwd,
        environment: env,
        held,
        requestedMemoryMb: input.memoryMb,
        grantedMemoryMb: mem,
        profileFile: input.deps?.profileFile,
        signal: sig,
        ...(input.onStart === undefined ? {} : { onStart: input.onStart }),
        report: input.report,
      }),
    );
  const outcome = await withNodeRunPlace({
    label: input.label,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    kind: input.kind,
    ...(input.task === undefined ? {} : { task: input.task }),
    ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
    runtimeMaxSeconds: input.runtimeMaxSeconds,
    ...(input.wait ? { wait: input.wait } : {}),
    report: input.report,
    ...(input.deps ? { deps: input.deps } : {}),
    inside: (held) =>
      runShards(
        runPlaceEnvironment(held, {}, input.deps?.ambientEnvironment),
        held,
        null,
      ),
    unmanaged: ({ environment }) => {
      input.report(
        '→ this node declares no run envelope: resource limits are not applied',
      );
      return runShards(environment, null, null);
    },
    granted: (run) => {
      if (run.wrapper.length === 0)
        return runShards(run.environment, run.held, run.memoryMb, run.signal);
      return wrap(() => {
        input.onStart?.();
        return execute(
          buildScopeReentryArgv(run.wrapper, formatShardReentryArgs(input)),
          run.environment,
          run.signal,
          input.cwd,
        );
      });
    },
  });
  return outcome.status === 'refused'
    ? outcome
    : { status: 'ran', exitCode: outcome.value };
}

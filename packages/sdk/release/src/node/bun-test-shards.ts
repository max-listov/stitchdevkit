import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  type CommandEnvironment,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import { runScratchRoot, takeRunScratchRoot } from '../../../src/run-scratch-root.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { parseBunTestSummary } from '../foreign-text/bun-test.ts';
import { countBunTestFiles } from './bun-test-files.ts';
import {
  boundRequestedShards,
  describeAutoShardDecision,
  resolveAutoShardCount,
  shardMemoryNeed,
} from './bun-test-shard-count.ts';
import {
  readShardMemoryProfile,
  sampleShardMemory,
  shardMemoryProfilePath,
} from './bun-test-shard-memory.ts';
import {
  createShardLineBuffer,
  createStderrTail,
  type ShardLineBuffer,
  type ShardResult,
  summarizeShards,
} from './bun-test-shard-results.ts';
import {
  mergeBunTestTimingsCache,
  readValidBunTestTimings,
  resolveBunTestTimingsCachePath,
} from './bun-test-timings.ts';
import type { HeldNodeRun } from './held-run.ts';
import { withRunCompilerPlaces } from './run-compiler-places.ts';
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
import { buildScopeReentryArgv } from './run-scope-reentry.ts';

const [STOP_GRACE_MS, DRAIN_MS] = [5_000, 5_000];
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

/** What a sharded `bun test` run is given. */
interface ShardedBunTestInput {
  argv: readonly [string, ...string[]];
  shards: ShardCountSpec;
  cwd?: string;
  environment: CommandEnvironment;
  held?: HeldNodeRun | null;
  requestedMemoryMb?: number;
  grantedMemoryMb?: number | null;
  /** What one shard weighs, declared, for `--shards auto`. */
  shardMemoryMb?: number;
  profileFile?: string;
  signal?: AbortSignal;
  onStart?: () => void;
  report?: (line: string) => void;
  writeStdout?: (bytes: Uint8Array) => void;
  writeStderr?: (bytes: Uint8Array) => void;
  /** What one compiler place weighs, declared; measured by the last run otherwise. */
  compilerMemoryMb?: number;
}

/** Run `bun test` across `N` concurrent isolated shards inside one scratch root and signal group. */
export async function runShardedBunTest(input: ShardedBunTestInput): Promise<number> {
  const memory = [input.requestedMemoryMb, input.grantedMemoryMb].filter(
    (mb): mb is number => mb !== undefined && mb !== null,
  );
  return withRunCompilerPlaces(
    {
      environment: input.environment === 'ambient' ? Bun.env : input.environment.declared,
      cwd: input.cwd ?? process.cwd(),
      argv: input.argv,
      memoryMb: memory.length > 0 ? Math.min(...memory) : null,
      declaredMb: input.compilerMemoryMb,
      report: input.report ?? ((line: string) => console.error(line)),
    },
    /* The shards share the run's compiler places, as the gate's workers share the gate's. */
    (compilerPlaces) => runShards({ ...input, compilerPlaces }),
  );
}

async function runShards(
  input: ShardedBunTestInput & { compilerPlaces: Record<string, string> },
): Promise<number> {
  const cwd = input.cwd ?? process.cwd();
  const report = input.report ?? ((line: string) => console.error(line));
  const writeOut = input.writeStdout ?? ((b: Uint8Array) => void process.stdout.write(b));
  const writeErr = input.writeStderr ?? ((b: Uint8Array) => void process.stderr.write(b));
  const envRec = input.environment === 'ambient' ? Bun.env : input.environment.declared;
  /* An explicit count of one asks for no timings, so a cache that cannot be used is not said. */
  const timingsCache = await resolveBunTestTimingsCachePath({
    cwd,
    environment: envRec,
    ...(input.shards === 1 ? {} : { report }),
  });
  const memoryProfile =
    timingsCache === null ? null : shardMemoryProfilePath(timingsCache, input.argv);
  const testFiles =
    input.shards === 1 ? null : await countBunTestFiles({ argv: input.argv, cwd });
  let shardCount: number;
  if (typeof input.shards === 'number') {
    const bounded = boundRequestedShards(input.shards, testFiles);
    if (bounded !== null) report(bounded.line);
    shardCount = bounded?.shards ?? input.shards;
  } else {
    const profile =
      memoryProfile === null ? null : await readShardMemoryProfile(memoryProfile, report);
    const decision = await resolveAutoShardCount({
      ...input,
      environment: envRec,
      shardMemory: shardMemoryNeed({ declaredMb: input.shardMemoryMb, profile }),
      testFiles,
    });
    report(describeAutoShardDecision(decision));
    shardCount = decision.shards;
  }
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
  let sampler: ReturnType<typeof sampleShardMemory> | null = null;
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
    const cachePath = shardCount > 1 ? timingsCache : null;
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
    const places = input.compilerPlaces;
    input.onStart?.();
    sampler = sampleShardMemory({ shards: shardCount, file: memoryProfile, report });
    const memory = sampler;
    const wallStart = performance.now();
    const lineBuffers: ShardLineBuffer[] = [];
    let settled: PromiseSettledResult<ShardResult>[];
    try {
      settled = await Promise.allSettled(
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
          const tmp = { TMPDIR: shardTmp, TEMP: shardTmp, TMP: shardTmp, ...places };
          const environment =
            input.environment === 'ambient'
              ? ambientEnvironmentWithoutInspector(tmp)
              : declaredEnvironment({ ...input.environment.declared, ...tmp });
          const tail = createStderrTail();
          /* Buffer concurrent shards to newline boundaries; a single shard streams directly. */
          const outBuffer = shardCount > 1 ? createShardLineBuffer(writeOut) : null;
          const errBuffer = shardCount > 1 ? createShardLineBuffer(writeErr) : null;
          if (outBuffer !== null) lineBuffers.push(outBuffer);
          if (errBuffer !== null) lineBuffers.push(errBuffer);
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
            onLeaderStarted: ({ pid }) => memory.track(index, pid),
            output: {
              stream: (bytes, ch) => {
                if (ch === 'stdout') {
                  if (outBuffer !== null) outBuffer.push(bytes);
                  else writeOut(bytes);
                } else {
                  tail.push(bytes);
                  if (errBuffer !== null) errBuffer.push(bytes);
                  else writeErr(bytes);
                }
              },
            },
          });
          memory.untrack(index);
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
    } finally {
      /* Flush unterminated shard tails after all shards settle so no peer line glues onto them. */
      for (const buffer of lineBuffers) buffer.flush();
    }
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
    await sampler.finish(true);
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
      /* A run that did not reach its results leaves its peaks marked unfinished. */
      await sampler?.finish(false);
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
        ...(input.shardMemoryMb === undefined
          ? {}
          : { shardMemoryMb: input.shardMemoryMb }),
        ...(input.compilerMemoryMb === undefined
          ? {}
          : { compilerMemoryMb: input.compilerMemoryMb }),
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
    failed: isFailedExit,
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

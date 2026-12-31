import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CommandEnvironment } from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import type { RunWorkKind } from '../../../src/run-progress-contract.ts';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import { runScratchRoot, takeRunScratchRoot } from '../../../src/run-scratch-root.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { aloneLine, type BunTestDeal, dealBunTestFiles } from './bun-test-alone.ts';
import { testProcessRunner } from './bun-test-process.ts';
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
  type ShardLineBuffer,
  type ShardResult,
  summarizeShards,
} from './bun-test-shard-results.ts';
import {
  mergeBunTestTimingsCache,
  readValidBunTestTimings,
  resolveBunTestTimingsCachePath,
} from './bun-test-timings.ts';
import type { CommandRest } from './command-rest.ts';
import type { HeldNodeRun } from './held-run.ts';
import { withPlacesNamed, withRunCompilerPlaces } from './run-compiler-places.ts';
import { RUN_LAUNCHER_ENVIRONMENT, withRunLauncher } from './run-launcher.ts';
import {
  NodeRunInterruptedError,
  runPlaceEnvironment,
  withNodeRunPlace,
} from './run-place.ts';
import type { RunArguments, ShardCountSpec } from './run-place-args.ts';
import { runNodeRunCommand } from './run-place-command.ts';
import { buildScopeReentryArgv } from './run-scope-reentry.ts';
import {
  formatShardReentryArgs,
  hasPassWithNoTestsFlag,
  type ShardOptions,
  shardOptionsOf,
} from './run-shard-args.ts';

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
interface ShardedBunTestInput extends ShardOptions {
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
  /* One process runs its files one after another, so there every file is alone already. */
  const deal: BunTestDeal =
    input.shards === 1
      ? { argv: input.argv, testFiles: null, alone: null }
      : await dealBunTestFiles({ argv: input.argv, cwd, alone: input.alone });
  let shardCount: number;
  if (typeof input.shards === 'number') {
    const bounded = boundRequestedShards(input.shards, deal.testFiles);
    if (bounded !== null) report(bounded.line);
    shardCount = bounded?.shards ?? input.shards;
  } else {
    const profile =
      memoryProfile === null ? null : await readShardMemoryProfile(memoryProfile, report);
    const decision = await resolveAutoShardCount({
      ...input,
      environment: envRec,
      shardMemory: shardMemoryNeed({ declaredMb: input.shardMemoryMb, profile }),
      testFiles: deal.testFiles,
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
    const runTestProcess = testProcessRunner({
      cwd,
      environment: input.environment,
      places: input.compilerPlaces,
      signal: sig,
      writeOut,
      writeErr,
    });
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
          const timingsFile =
            shardCount > 1 && cachePath !== null
              ? path.join(root, `t-${index}.json`)
              : null;
          return await runTestProcess({
            name: `shard ${index}/${shardCount}`,
            argv:
              shardCount === 1
                ? input.argv
                : [
                    deal.argv[0],
                    deal.argv[1] ?? 'test',
                    `--shard=${index}/${shardCount}`,
                    ...(timingsFile ? [`--timings=${timingsFile}`] : []),
                    ...(validCache ? [`--timings=${validCache}`] : []),
                    ...(timingsFile ? ['--update-timings'] : []),
                    ...deal.argv.slice(2),
                  ],
            temporary: shardTemps[i] ?? path.join(root, String(index)),
            timingsFile,
            /* Buffer concurrent shards to newline boundaries; a single shard streams directly. */
            lineBuffers: shardCount > 1 ? lineBuffers : null,
            onStarted: (pid) => memory.track(index, pid),
            onEnded: () => memory.untrack(index),
          });
        }),
      );
    } finally {
      /* Flush unterminated shard tails after all shards settle so no peer line glues onto them. */
      for (const buffer of lineBuffers) buffer.flush();
    }
    const throwIfStopped = () => {
      if (receivedSignal !== null) throw new TerminalCommandSignal(receivedSignal);
      if (!input.signal?.aborted) return;
      const r = input.signal.reason;
      if (r instanceof NodeRunInterruptedError) throw new TerminalCommandSignal('SIGINT');
      if (r instanceof TerminalCommandSignal) throw r;
      throw r instanceof Error ? r : new Error('bun-test-shards-aborted', { cause: r });
    };
    throwIfStopped();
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
    /* Red shards do not keep them out: one run says everything that is red. */
    const alone = shardCount > 1 ? deal.alone : null;
    if (alone !== null) {
      report(aloneLine(alone.files));
      const temporary = path.join(root, 'a');
      await mkdirExactMode(temporary, { mode: 0o700, recursive: true });
      results.push(
        await runTestProcess({ name: 'the files alone', argv: alone.argv, temporary }),
      );
      throwIfStopped();
    }
    return summarizeShards(
      results,
      {
        shards: shardCount,
        aloneFiles: alone?.files ?? 0,
        wallMs: performance.now() - wallStart,
        passWithNoTests: hasPassWithNoTestsFlag(input.argv),
      },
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
    | 'kind'
    | 'attempts'
    | 'planPath'
    | 'observeOnly'
    | 'deadlineSeconds'
    | 'shards'
    | 'argv'
  > & {
    kind: RunWorkKind;
    shards: ShardCountSpec;
    argv: readonly [string, ...string[]];
    runtimeMaxSeconds: number;
    cwd?: string;
    onStart?: () => void;
    report: (line: string) => void;
    wrapExecution?: (action: () => Promise<number>) => Promise<number>;
    /** The sleep of the command this process was started for, while it waits (`command-rest.ts`). */
    rest?: CommandRest;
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
        ...shardOptionsOf(input),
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
    ...(input.heavy ? { heavy: true } : {}),
    ...(input.task === undefined ? {} : { task: input.task }),
    ...(input.facts === undefined ? {} : { facts: input.facts }),
    ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
    runtimeMaxSeconds: input.runtimeMaxSeconds,
    ...(input.wait ? { wait: input.wait } : {}),
    ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
    ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
    /* The shards are its steps, and it alone knows them. */
    steps: { names: [], fixed: true },
    report: input.report,
    ...(input.rest ? { rest: input.rest } : {}),
    ...(input.deps ? { deps: input.deps } : {}),
    failed: isFailedExit,
    inside: (held) =>
      withRunLauncher(input.deps?.ambientEnvironment ?? Bun.env, (launcherLost) =>
        runShards(
          /* A DevKit that a test starts has another launcher, or none. */
          runPlaceEnvironment(
            held,
            { [RUN_LAUNCHER_ENVIRONMENT]: undefined },
            input.deps?.ambientEnvironment,
          ),
          held,
          null,
          launcherLost,
        ),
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
          withPlacesNamed(run.environment, {
            [RUN_LAUNCHER_ENVIRONMENT]: String(process.pid),
          }),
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

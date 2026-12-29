import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  describeRunScopeStop,
  type HeldNodeRun,
  heldNodeRun,
  type RunEnvelopeManager,
  stopRunEnvelopeScope,
} from 'stitchdevkit/release';
import {
  COMPILER_PLACE_CACHE_DIR_ENVIRONMENT,
  COMPILER_PROFILE_CWD_ENVIRONMENT,
} from '../packages/sdk/release/src/node/run-compiler-places.ts';
import { NAMED_RUN_ENVIRONMENT } from '../packages/sdk/release/src/run/named-run.ts';
import {
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  declaredEnvironment,
} from '../packages/sdk/src/command.ts';
import {
  COMPILER_SLOT_LOG_ENVIRONMENT,
  COMPILER_SLOTS_ENVIRONMENT,
  summarizeCompilerSlotLog,
} from '../packages/sdk/src/compiler-admission.ts';
import { COMPILER_THREADS_ENVIRONMENT } from '../packages/sdk/src/compiler-threads.ts';
import { LIBRARY_BUILD_CACHE_ENVIRONMENT } from '../packages/sdk/src/package-library-emit-cache.ts';
import {
  RUN_PROGRESS_ACTOR_ENVIRONMENT,
  RUN_PROGRESS_ENVIRONMENT,
} from '../packages/sdk/src/run-progress-contract.ts';
import type { RunScratch } from '../packages/sdk/src/run-scratch.ts';
import { runTerminalCommand } from '../packages/sdk/src/terminal-command.ts';
import { timedFixture } from '../test/fixtures/fixture-timing.ts';
import { failedTestDiagnostics } from './coverage-failures.ts';
import {
  coverageResultsFile,
  mergedCoverageReports,
  readCoveragePhase,
} from './coverage-test-report.ts';
import { fixtureCoverage } from './fixture-coverage.ts';
import { GATE_SCRATCH_ENVIRONMENT } from './gate-scratch-environment.ts';
import { GATE_SELECTION_FILE_ENVIRONMENT } from './gate-selection.ts';
import { describeSuiteTiming } from './junit-summary.ts';

/** Workers of a run outside any node's budget: a host that declares none gets this many. */
export const DEFAULT_TEST_WORKERS = 8;
/** What an operator exports to give one command another worker count. */
export const TEST_WORKERS_ENVIRONMENT = 'DEVKIT_TEST_WORKERS';
/**
 * Where a run writes the time each file took, as `test/test-timings.json` holds it: Bun schedules
 * the longest files first from that file, and it goes stale as files are added. The path is outside
 * the checkout — a file written into it changes the tree the run proves, and inside the gates the
 * stages run in a snapshot — and refreshing the schedule is copying it over `test/test-timings.json`
 * after the run.
 */
export const TEST_TIMINGS_OUT_ENVIRONMENT = 'DEVKIT_TEST_TIMINGS_OUT';

/** The timings file of a run: milliseconds per repository-relative test file, longest first. */
export function suiteTimingsFile(
  files: readonly { file: string; seconds: number }[],
): string {
  const entries = [...files]
    .sort(
      (left, right) =>
        right.seconds - left.seconds || left.file.localeCompare(right.file),
    )
    .map((entry): [string, number] => [entry.file, Math.round(entry.seconds * 1000)]);
  return `${JSON.stringify({ version: 1, files: Object.fromEntries(entries) }, null, 2)}\n`;
}

export const TEST_TIMEOUT_MS = 300_000;
const MAXIMUM_TEST_WORKERS = 32;

/**
 * The part of the CPU budget the workers take: one worker per core (12 workers on 12 cores).
 * Oversubscribing past the core budget (7/6, 14 workers on 12 cores) regressed the suite by
 * queuing workers behind compiler slots and contending for CPU.
 */
const WORKER_SHARE_OF_CPU_BUDGET = 1;

/**
 * The workers a run has: the share of the cores its node lets it use that `WORKER_SHARE_OF_CPU_BUDGET`
 * names, so the budget the node declares is the budget the run spends and the same worker count
 * follows when the node's number changes. A run outside a node's budget (CI, a developer's shell)
 * has the default; an operator who names a count for one command has that count.
 */
export function testWorkers(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  held: HeldNodeRun | null = heldNodeRun(environment),
): number {
  const requested = environment[TEST_WORKERS_ENVIRONMENT];
  if (requested === undefined || requested === '')
    return held === null
      ? DEFAULT_TEST_WORKERS
      : Math.min(
          MAXIMUM_TEST_WORKERS,
          Math.max(1, Math.floor((held.cpuPercent / 100) * WORKER_SHARE_OF_CPU_BUDGET)),
        );
  const workers = Number(requested);
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > MAXIMUM_TEST_WORKERS)
    throw new Error(
      `test-workers-invalid: ${TEST_WORKERS_ENVIRONMENT} is "${requested}"; it is a whole number from 1 to ${MAXIMUM_TEST_WORKERS}`,
    );
  return workers;
}

/**
 * The lanes' workers for each core the node lets the run use: one worker per core (12 total on 12
 * cores) so the native and installed lanes fill the core budget without oversubscribing ext4 and
 * systemd while both lanes overlap.
 */
const LANE_WORKERS_PER_CORE = 1;
/**
 * The native lane's part of the lanes' workers: 2/3 (8 native and 4 installed on 12 cores),
 * balancing the native and installed lanes without triggering the 9-worker PID 1 contention cliff
 * (measured on 12 cores: 9n+3i bloated native file-time from 1,072 s to 1,338 s and slowed wall
 * time while 7n+5i left 5 installed workers idle for 97 s).
 */
const NATIVE_SHARE_OF_LANE_WORKERS = 2 / 3;

/**
 * The workers of the native and the installed lane, which run side by side in one admitted run and
 * so split one count: `LANE_WORKERS_PER_CORE` for each core the node lets the run use, or the
 * default worker count outside a node's budget, where no lane was measured. The split follows the
 * lanes' file time rather than their inventories (31 native files, 79 installed). Before, a worker
 * per core split five to seven ran the native lane in 110-113 s and the installed one in
 * 127-130 s over five whole runs, where four and six took the installed lane to 185 s. A count an
 * operator names for the command lowers a lane's share and never raises it.
 */
export function laneWorkers(
  lane: 'native' | 'installed',
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  held: HeldNodeRun | null = heldNodeRun(environment),
): number {
  const workers =
    held === null
      ? DEFAULT_TEST_WORKERS
      : Math.max(
          1,
          Math.round(Math.floor(held.cpuPercent / 100) * LANE_WORKERS_PER_CORE),
        );
  const native = Math.max(1, Math.round(workers * NATIVE_SHARE_OF_LANE_WORKERS));
  const share = lane === 'native' ? native : Math.max(1, workers - native);
  const requested = environment[TEST_WORKERS_ENVIRONMENT];
  if (requested === undefined || requested === '') return share;
  return Math.min(share, testWorkers(environment, held));
}

export function coverageTestCommand(
  directory: string,
  workers = testWorkers(),
): [string, ...string[]] {
  return [
    'bun',
    'test',
    '--isolate',
    `--parallel=${workers}`,
    '--timeout',
    String(TEST_TIMEOUT_MS),
    '--coverage',
    '--coverage-reporter=lcov',
    `--coverage-dir=${directory}`,
    '--reporter=junit',
    `--reporter-outfile=${coverageResultsFile(directory)}`,
    // Bun owns discovery and scheduling; timings are hints, never cached verdicts.
    `--timings=${path.join(directory, 'timings.json')}`,
    `--timings=${path.resolve(import.meta.dir, '../test/test-timings.json')}`,
    '--update-timings',
  ];
}

/** Default Bun discovery stays intact, with exact exclusions delegated to its own runner. */
interface CoveragePhase {
  directory: string;
  file: string | null;
  argv: [string, ...string[]];
}

export function coveragePhases(
  directory: string,
  separate: readonly string[] = [],
  /** The exact files the run owes, when it does not owe all that discovery finds. */
  only: readonly string[] | null = null,
): CoveragePhase[] {
  if (only !== null && (only.length === 0 || separate.length > 0))
    throw new Error(
      'A selective test run names at least one file and has no separate phases',
    );
  if (
    new Set(separate).size !== separate.length ||
    separate.some(
      (file) =>
        path.isAbsolute(file) ||
        path.normalize(file) !== file ||
        file.startsWith('../') ||
        /[[\]{}*?]/.test(file),
    )
  )
    throw new Error('Separate test files must be unique exact repository-relative paths');
  const remaining = path.join(directory, 'remaining');
  return [
    {
      directory: remaining,
      file: null,
      argv: [
        ...coverageTestCommand(remaining),
        ...separate.map((file) => `--path-ignore-patterns=${file}`),
        ...(only ?? []).map((file) => `./${file}`),
      ],
    },
    ...separate.map((file, index): CoveragePhase => {
      const own = path.join(directory, `separate-${index}`);
      return { directory: own, file, argv: [...coverageTestCommand(own), `./${file}`] };
    }),
  ];
}

/**
 * The engine of a test run is set for processes that live a second: the tests start thousands of
 * `bun` programs, and the optimizing compiler and the parallel collector of each cost more than
 * they return. Measured with eight workers, runs of each kind taken in turn: 273 release and
 * quality tests took 230 s of CPU against 250 s and 38.5 s of wall against 41.7 s, and 782 tests
 * that read the source tree took the same time either way. Compiling on the thread that needs the code
 * instead of beside it saves 4 to 5 % more of both kinds. The Go heap is the TypeScript compiler's: it
 * grows to the limit an emit already has instead of being collected on the way there, 10.4 s of CPU for
 * a typecheck against 12.0 s and 1.62 GB against 1.49 GB. None of these changes what a program
 * does, and a program a test starts with an environment of its own keeps the defaults.
 */
const SHORT_LIVED_ENGINE: Readonly<Record<string, string>> = {
  BUN_JSC_useFTLJIT: 'false',
  BUN_JSC_numberOfGCMarkers: '1',
  BUN_JSC_useConcurrentJIT: 'false',
  GOGC: 'off',
  GOMEMLIMIT: '2200MiB',
};

/** Transpiler, package cache, temporary roots and supervisors belong to the one run. */
export function isolatedTestEnvironment(
  base: Record<string, string | undefined>,
  scratchRoot?: string,
): Record<string, string | undefined> {
  return {
    // The run's default: with eight workers sharing the CPU budget a compiler that fans out
    // across it does twice the work. A value the operator exports for the whole command is kept.
    ...(scratchRoot
      ? { [COMPILER_THREADS_ENVIRONMENT]: 'one', ...SHORT_LIVED_ENGINE }
      : {}),
    ...base,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: scratchRoot
      ? path.join(scratchRoot, 'transpiler-cache')
      : '0',
    ...(scratchRoot
      ? {
          TMPDIR: scratchRoot,
          BUN_INSTALL_CACHE_DIR: path.join(scratchRoot, 'bun-install-cache'),
          DEVKIT_TEST_SCRATCH_OWNED: '1',
          PM2_HOME: path.join(scratchRoot, 'pm2-home'),
          XDG_STATE_HOME: path.join(scratchRoot, 'xdg-state'),
          DEVKIT_NODE_ROOT: path.join(scratchRoot, 'node-root'),
          DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
          STITCHKIT_DISABLE_HOST_LSREGISTER: '1',
          /*
           * One compilation per library input and one preparation per library tree for the whole
           * run; named by content, dies with it. Inside the gates the run is the gate run:
           * `prepare:sdk` has already prepared the library every qualified pack of the same source
           * prepares, and a stage's own empty cache made each of those compile it again (measured:
           * a pack took 13 s cold and 5.4 s warm, and 0.7 s once the preparation was kept too).
           */
          [LIBRARY_BUILD_CACHE_ENVIRONMENT]: path.join(
            base[GATE_SCRATCH_ENVIRONMENT] || scratchRoot,
            'library-build-cache',
          ),
          /*
           * Keep the compiler places named by the enclosing run (such as `withRunCompilerPlaces`,
           * which also separates privileged and unprivileged lanes by UID), falling back to a
           * run-owned directory when none was declared.
           */
          [COMPILER_SLOTS_ENVIRONMENT]:
            base[COMPILER_SLOTS_ENVIRONMENT] ||
            path.join(base[GATE_SCRATCH_ENVIRONMENT] || scratchRoot, 'compiler-slots'),
          [COMPILER_SLOT_LOG_ENVIRONMENT]: path.join(
            scratchRoot,
            'compiler-slot-log.jsonl',
          ),
        }
      : {}),
    /*
     * Parallel `bun test --parallel=N` on a TTY injects `FORCE_COLOR=1` into worker processes
     * unless `NO_COLOR` is present, which wraps numbers and stderr of spawned CLI and release-runner
     * subprocesses in ANSI sequences. Pin `NO_COLOR=1` and clear ambient color/inspector overrides
     * so TTY and non-TTY gate runs execute in one deterministic environment.
     */
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
    COLORTERM: undefined,
    ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
    /*
     * Where this run writes its file timings is an instruction to this run, not to the tests in
     * it: a test that runs the runner on its own fixture files would overwrite the run's timings.
     */
    [TEST_TIMINGS_OUT_ENVIRONMENT]: undefined,
    /*
     * What this run owes is an instruction to its stages too, not to the tests in them: a test
     * that runs the runner on its own fixture project would be told to run this repository's
     * files there, and three such tests waited out their timeouts on exactly that.
     */
    [GATE_SELECTION_FILE_ENVIRONMENT]: undefined,
    // The gate allocates workers to its stages. Nested fixture runs have their own budgets.
    ...(base[GATE_SELECTION_FILE_ENVIRONMENT]
      ? { [TEST_WORKERS_ENVIRONMENT]: undefined }
      : {}),
    /*
     * The enclosing gate run's progress stream and unmanaged named-run parent belong to that gate,
     * not to fixture releases or quality checks executed by tests inside it; inheriting them lets
     * a fixture overwrite the host's live run-progress record or reject an isolated named-run dir.
     */
    [RUN_PROGRESS_ENVIRONMENT]: undefined,
    [RUN_PROGRESS_ACTOR_ENVIRONMENT]: undefined,
    [NAMED_RUN_ENVIRONMENT]: undefined,
    /*
     * The enclosing gate run's compiler profile coordinates belong to the gate stages themselves,
     * not to nested fixture tests executing `withRunCompilerPlaces` inside isolated test scratch.
     */
    [COMPILER_PROFILE_CWD_ENVIRONMENT]: undefined,
    [COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]: undefined,
    /*
     * Ambient agent/session identifiers belong to the operator running the gates, not to isolated
     * fixture tests; stripping them avoids host session-store lookups inside tests.
     */
    STITCHMUX_SESSION: undefined,
    STITCHMUX_ADDRESS: undefined,
    CODEX_THREAD_ID: undefined,
    ANTIGRAVITY_CONVERSATION_ID: undefined,
    CLAUDECODE: undefined,
  };
}

export async function stopEntireRun(
  killLeader: AbortController,
  envelope: { unit: string; manager: RunEnvelopeManager } | null,
): Promise<string> {
  if (!envelope) {
    killLeader.abort();
    return '';
  }
  const stop = await stopRunEnvelopeScope(envelope);
  if (stop.status !== 'unstoppable') return '';
  killLeader.abort();
  return `\n${describeRunScopeStop(stop)}`;
}

/** One watchdog and admission surround all phases; settlement precedes the next spawn. */
export async function runTestsWithCoverage(
  directory: string,
  scratch: RunScratch,
  envelope: { unit: string; manager: RunEnvelopeManager } | null,
  options: {
    separateFiles?: readonly string[];
    /** The exact files a selective gate run owes; absent, the run is everything discovery finds. */
    onlyFiles?: readonly string[];
    cwd?: string;
    execute?: typeof runTerminalCommand;
    signal?: AbortSignal;
    environment?: Record<string, string>;
    prepare?: (input: {
      signal: AbortSignal;
      environment: Record<string, string | undefined>;
    }) => Promise<Record<string, string>>;
    log?: (line: string) => void;
  } = {},
): Promise<void> {
  const separate = options.separateFiles ?? [];
  const phases = coveragePhases(directory, separate, options.onlyFiles ?? null);
  const cwd = options.cwd ?? process.cwd();
  for (const file of separate) {
    const metadata = await lstat(path.join(cwd, file));
    if (!metadata.isFile() || metadata.isSymbolicLink())
      throw new Error(`Separate test file is not a regular file: ${file}`);
  }
  const execute = options.execute ?? runTerminalCommand;
  const log = options.log ?? console.log;
  const killLeader = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([killLeader.signal, options.signal])
    : killLeader.signal;
  let overrun: string | null = null;
  const checkStopped = () => {
    if (overrun !== null) throw new Error(overrun);
    signal.throwIfAborted();
  };
  const stopWatching = scratch.watchCeiling({
    onExceeded: async (reason) => {
      overrun = reason;
      console.error(reason);
      overrun += await stopEntireRun(killLeader, envelope);
    },
  });
  const started = performance.now();
  const reports: Awaited<ReturnType<typeof readCoveragePhase>>[] = [];
  try {
    checkStopped();
    await scratch.assertWithinCeiling();
    const environment = isolatedTestEnvironment(Bun.env, scratch.root);
    const prepare = options.prepare;
    const prepared = prepare
      ? await timedFixture('gate-prepare', () => prepare({ signal, environment }))
      : undefined;
    checkStopped();
    await scratch.assertWithinCeiling();
    for (const phase of phases) {
      checkStopped();
      await scratch.assertWithinCeiling();
      await mkdir(phase.directory);
      checkStopped();
      log(`→ coverage phase: ${phase.file ?? 'remaining files'}`);
      const phaseStarted = performance.now();
      const exitCode = await execute({
        argv: phase.argv,
        cwd,
        environment: declaredEnvironment({
          ...environment,
          ...options.environment,
          ...prepared,
          DEVKIT_TEST_COVERAGE_DIR: phase.directory,
        }),
        stop: { target: 'leader', graceMs: 5_000, killOn: signal },
      }).catch((error: unknown) => {
        if (overrun === null) throw error;
        return null;
      });
      checkStopped();
      if (exitCode !== 0) {
        // tolerates: an unavailable failure report; the real nonzero process outcome still refuses this run.
        const report = await readFile(coverageResultsFile(phase.directory), 'utf8').catch(
          () => null,
        );
        console.error(
          report === null
            ? 'JUnit report unavailable; test process failed before publishing it'
            : failedTestDiagnostics(report),
        );
        throw new Error(
          'Test phase failed with exit code ' +
            exitCode +
            ': ' +
            (phase.file ?? 'remaining files'),
        );
      }
      const report = await readCoveragePhase(phase.directory);
      const children = await fixtureCoverage(phase.directory, cwd);
      if (children) report.lcov += `\n${children}`;
      const files = report.files.map((entry) => entry.file);
      if (
        phase.file === null
          ? files.some((file) => separate.includes(file))
          : files.length !== 1 || files[0] !== phase.file
      )
        throw new Error(
          `Test phase ran an unexpected file: ${phase.file ?? 'remaining files'}`,
        );
      reports.push(report);
      log(
        '→ ' +
          describeSuiteTiming({
            files: report.files,
            wallSeconds: (performance.now() - phaseStarted) / 1000,
            workers: testWorkers(),
          }),
      );
      await scratch.assertWithinCeiling();
      checkStopped();
    }
    const wallSeconds = (performance.now() - started) / 1000;
    const merged = mergedCoverageReports(reports, wallSeconds);
    checkStopped();
    await writeFile(path.join(directory, 'lcov.info'), merged.lcov);
    await writeFile(coverageResultsFile(directory), merged.junit);
    checkStopped();
    log(
      '→ coverage complete: ' +
        merged.tests +
        ' tests across ' +
        merged.files.length +
        ' files; ' +
        phases.length +
        ' phases',
    );
    log(
      '→ ' +
        describeSuiteTiming({ files: merged.files, wallSeconds, workers: testWorkers() }),
    );
    const slotLog = environment[COMPILER_SLOT_LOG_ENVIRONMENT];
    const slotSummary = slotLog ? await summarizeCompilerSlotLog(slotLog) : null;
    if (slotSummary)
      log(
        `→ compiler slots: ${slotSummary.calls} calls, ${slotSummary.waitedSeconds.toFixed(1)}s waited (max ${slotSummary.maxWaitSeconds.toFixed(1)}s), ${slotSummary.heldSeconds.toFixed(1)}s held`,
      );
    const timingsOut = Bun.env[TEST_TIMINGS_OUT_ENVIRONMENT];
    if (timingsOut) {
      await writeFile(timingsOut, suiteTimingsFile(merged.files));
      log(`→ file timings of this run written to ${timingsOut}`);
    }
  } finally {
    stopWatching();
  }
}

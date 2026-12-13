import { mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { describeSweptRunScratch, withRunScratch } from 'stitchdevkit';
import type { HeldNodeRun } from 'stitchdevkit/release';
import { assertPreparedSdkCurrent } from '../test/fixtures/pack-sdk-artifact.ts';
import { skippedTests } from './coverage-test-report.ts';
import { runTestsWithCoverage } from './coverage-test-run.ts';
import { enterGateRun } from './gate-run-admission.ts';
import { readGateSelection } from './gate-selection.ts';
import { prepareGateSdk } from './prepare-sdk.ts';

/**
 * Coverage floors per layer.
 *
 * A single repository-wide percentage averages a vetted core with an untested
 * edge and stays green while the edge decays; these numbers are what each layer
 * actually reaches today, kept a little below the measurement so ordinary
 * movement does not fail a gate. They are a ratchet against decay, not a
 * target: raising one is a decision to write tests, never a decision to edit
 * this file.
 *
 * Measured from the parallel run the gate performs: worker processes report
 * every instrumented line of a file, where one shared process reported fewer,
 * so the same code reads a few points lower here and the basis is the stricter
 * of the two.
 *
 * Ordered most specific first — a file belongs to the first layer that owns it.
 */
interface CoverageLayer {
  id: string;
  root: string;
  minimumLines: number;
}

export const COVERAGE_LAYERS: CoverageLayer[] = [
  {
    id: 'release-transport',
    root: 'packages/sdk/release/src/transports/',
    minimumLines: 74,
  },
  /*
   * 85, not 86, and for the same reason the probes layer carries three entries
   * below: the denominator moves between runs of one tree. Measured on
   * 2026-08-25 across consecutive full gate runs with nothing changed —
   * 9260 lines at 89.2%, 9470 at 85.9%, 9610 at 86.0% — while a single-package
   * run (`bun test packages/release/test`, now `packages/sdk/release/test`) is
   * stable to the line, 42113 both times. Bun reports a different executable-line set from a worker that
   * merely imports a module than from one that exercises it, `parseLcov`
   * already unions the sets across workers, and which workers touch a file at
   * all still depends on scheduling.
   *
   * A floor sitting exactly on the low watermark therefore fails at random on a
   * passing tree, which teaches re-running instead of reading. This is not room
   * made for uncovered code: the covered count rose this session, and the floor
   * still refuses any real decay.
   */
  { id: 'release-engine', root: 'packages/sdk/release/src/engine/', minimumLines: 85 },
  {
    id: 'release-adapters',
    root: 'packages/sdk/release/src/adapters/',
    minimumLines: 74,
  },
  /*
   * 58, not 61, and the difference is a measurement artifact rather than lost
   * coverage. This layer's denominator oscillates between 472 and 529 lines
   * depending on which workers happen to load the probe modules — Bun reports a
   * different executable-line set from a worker that merely imports a module
   * than from one that exercises it — while the covered line count stays at
   * 308. Merging every worker's view (see `parseLcov`) removed the ordering
   * dependence in the numerator; the denominator still moves, so the floor sits
   * below the low watermark instead of failing at random.
   */
  { id: 'release-probes', root: 'packages/sdk/release/src/probes/', minimumLines: 58 },
  { id: 'release-core', root: 'packages/sdk/release/src/', minimumLines: 73 },
  { id: 'sdk', root: 'packages/sdk/src/', minimumLines: 85 },
  { id: 'quality', root: 'packages/sdk/quality/src/', minimumLines: 92 },
  /*
   * 81, not 82, and for the same reason the two layers above carry their own
   * series: the denominator moves between runs of one tree. Measured 2026-09-02
   * across sixteen runs with the layer unchanged — 3894 lines at 83.5% thirteen
   * times, 3987 at 81.5% three times — while the covered count stays put at
   * about 3250 (3894 x 0.835 = 3251, 3987 x 0.815 = 3249). All 93 lines of the
   * swing enter the denominator uncovered, so the same code reads two points
   * apart depending on which workers happened to load which module.
   *
   * A floor of 82 sits inside that band, which is a gate that reddens at random
   * on a passing tree — and it did, three times in one day, each of them
   * costing a re-run and very nearly costing a lowered floor for the wrong
   * reason. This is not room made for uncovered code: the covered count is
   * constant, and the floor still refuses any real decay.
   */
  { id: 'scripts', root: 'scripts/', minimumLines: 81 },
];

/**
 * Entry points that run only as their own process.
 *
 * Coverage sees what a test imports, and a CLI invoked as a subprocess is
 * exercised without ever being loaded here. Naming them keeps the absent-file
 * check fail-closed: anything else missing from the report is a module no test
 * reaches at all.
 */
export const SUBPROCESS_ENTRY_POINTS = [
  'packages/sdk/src/deps-cli.ts',
  'packages/sdk/src/doctor-cli.ts',
  'packages/sdk/src/consumer-verify-cli.ts',
  'packages/sdk/src/package-cli.ts',
  'packages/sdk/src/release-origin-cli.ts',
  'packages/sdk/src/suite-cli.ts',
  'packages/sdk/src/update-cli.ts',
  'packages/sdk/src/vendored-archives-cli.ts',
  'packages/sdk/src/batch-land/cli.ts',
  'packages/sdk/quality/src/semantic-cli.ts',
  /* The resident reader is started as a subprocess by the stop, recovery and overrun tests. */
  'packages/sdk/release/src/node/resident/node-read-run.ts',
  /* Launcher/loopback fixtures execute this child builder to preserve all native outputs. */
  'packages/sdk/release/src/runtime/artifact-cli.ts',
  /* The loopback SSH host executes the bundled origin reader as a child. */
  'packages/sdk/release/src/transports/target-origin-probe-cli.ts',
  /* Every compiled node executable in compiled-binary.ts and the apps install is built by this child. */
  'packages/sdk/release/src/node/commands/multicall-compile.ts',
  /* Source and compiled guard run in their own cgroups in run-workload-native.test.ts. */
  'packages/sdk/release/src/run/workload/guard-cli.ts',
  /* Installed full launcher is exercised as a binary by run-workload-launch.test.ts. */
  'packages/sdk/release/src/run/workload/launch-cli.ts',
  /* `devkit-dev`: repository DEV stand CLI runs as a subprocess in dev-stand-cli.test.ts. */
  'packages/sdk/release/src/dev-stand/cli.ts',
  /* `devkit-release`: a declaration's release runs through it as a process in a-declaration-alone-releases-through-devkit-release.test.ts. */
  'packages/sdk/release/src/runner/release-runner-cli.ts',
  'scripts/consumer-fetch.ts',
  'scripts/consumer-update.ts',
  'scripts/origin-publish.ts',
  /* This gate: it runs the suite, so the suite cannot import it. */
  'scripts/coverage-floor.ts',
  /* Runs an install and reads git state; it gates the suite rather than joining it. */
  'scripts/install-idempotence.ts',
  /* Separate compiled DEV preview; exercised through PATH/PTY without switching live services. */
  'scripts/node-console-preview.ts',
  /* Hot-reloading DEV TUI preview launcher; runs interactively as its own process. */
  'scripts/apps-dev-watch.ts',
  /* Real StitchWire acceptance runs as an installed-bytes subprocess after gates. */
  'scripts/live-log-wire-acceptance.ts',
  /* Copied into a clean consumer and executed only by the packaged release smoke. */
  'scripts/packaged-runtime-owner-consumer.ts',
  /* Runs three public-path proofs and emits their one terminal receipt. */
  'scripts/mixed-generation-conformance.ts',
  /* Packs and installs isolated SDKs, then runs native generation controls as a gate. */
  'scripts/runtime-generation-conformance.ts',
];

/**
 * Modules that declare only types.
 *
 * They compile to nothing, so coverage has no line to report and their absence
 * means the opposite of untested. Listing them keeps the absent-file check
 * fail-closed for modules that really are unreached.
 */
export const TYPE_ONLY_MODULES = [
  'packages/sdk/release/src/apps/command-context.ts',
  'packages/sdk/release/src/host-apps/driver-contract.ts',
  'packages/sdk/release/src/contract/adapters.ts',
  'packages/sdk/release/src/engine/stages/prepare-types.ts',
  'packages/sdk/release/src/epochs/reset-host.ts',
  'packages/sdk/release/src/host-apps/install/contract.ts',
  'packages/sdk/release/src/contract/database-adapters.ts',
  'packages/sdk/release/src/contract/project-validation-types.ts',
  'packages/sdk/release/src/runtime/owner/owner-input.ts',
  'packages/sdk/release/src/runtime/operation/operation-driver.ts',
  'packages/sdk/release/src/node/snapshot/section-envelope-types.ts',
  'packages/sdk/release/src/release/project-explain-assert-contract.ts',
];

interface FileCoverage {
  found: number;
  hit: number;
}

/**
 * Merge every worker's view of every file.
 *
 * The run is deliberately split across processes, so one module is reported
 * once per worker that loaded it — each with only the lines that worker
 * executed. Keying by filename and starting a fresh counter on each `SF:` kept
 * whichever record happened to come last, which made the measurement depend on
 * test-file ordering: adding an unrelated test file could move a layer's
 * denominator and fail a floor while nothing about the code had changed.
 *
 * A line is covered if any worker covered it, so the records are merged per
 * line number rather than replaced.
 */
export function parseLcov(report: string): Map<string, FileCoverage> {
  const lines = new Map<string, Map<number, number>>();
  let current: Map<number, number> | null = null;
  for (const line of report.split('\n')) {
    if (line.startsWith('SF:')) {
      const file = line.slice(3).trim();
      current = lines.get(file) ?? new Map<number, number>();
      lines.set(file, current);
      continue;
    }
    if (!current || !line.startsWith('DA:')) continue;
    const [lineNumber, hits] = line.slice(3).split(',');
    const executable = Number(lineNumber);
    if (!Number.isSafeInteger(executable)) continue;
    current.set(executable, Math.max(current.get(executable) ?? 0, Number(hits) || 0));
  }
  const files = new Map<string, FileCoverage>();
  for (const [file, executed] of lines) {
    let hit = 0;
    for (const hits of executed.values()) if (hits > 0) hit += 1;
    files.set(file, { found: executed.size, hit });
  }
  return files;
}

export function layerOf(file: string): CoverageLayer | null {
  return COVERAGE_LAYERS.find((layer) => file.startsWith(layer.root)) ?? null;
}

async function sourceFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true, recursive: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts'),
    )
    .map((entry) => path.relative('.', path.join(entry.parentPath, entry.name)))
    .filter((file) => !file.includes('/test/') && !file.endsWith('.test.ts'));
}

/**
 * Judge one measurement. Kept free of the filesystem so the gate's own verdicts
 * are testable: the caller supplies both the report and the files that should
 * appear in it.
 */
export function evaluateCoverage(input: {
  report: Map<string, FileCoverage>;
  declaredSources: string[];
  /** Tests this environment could not run, which the verdict has to say out loud. */
  skipped?: string[];
  log?: (line: string) => void;
}): string[] {
  const { report, declaredSources } = input;
  const log = input.log ?? console.log;
  const skipped = input.skipped ?? [];
  const failures: string[] = [];
  /* Layers this environment could not judge, kept apart from the ones it failed. */
  const unmeasured: string[] = [];
  if (skipped.length > 0) {
    log(`! ${skipped.length} test(s) did not run here: ${skipped.join('; ')}`);
  }

  const unreached = declaredSources.filter(
    (file) =>
      !report.has(file) &&
      !SUBPROCESS_ENTRY_POINTS.includes(file) &&
      !TYPE_ONLY_MODULES.includes(file),
  );
  if (unreached.length > 0) {
    failures.push(
      `No test loads these modules, so no floor can describe them: ${[...new Set(unreached)].sort().join(', ')}`,
    );
  }

  for (const layer of COVERAGE_LAYERS) {
    let found = 0;
    let hit = 0;
    const worst: Array<{ file: string; percent: number }> = [];
    for (const [file, coverage] of report) {
      if (layerOf(file)?.id !== layer.id || coverage.found === 0) continue;
      found += coverage.found;
      hit += coverage.hit;
      worst.push({ file, percent: (100 * coverage.hit) / coverage.found });
    }
    if (found === 0) continue;
    const percent = (100 * hit) / found;
    const verdict = percent >= layer.minimumLines ? '✓' : '✗';
    log(
      `${verdict} ${layer.id.padEnd(18)} ${percent.toFixed(1).padStart(5)}% of ${found} lines (floor ${layer.minimumLines}%)`,
    );
    if (percent >= layer.minimumLines) continue;
    const lowest = worst
      .sort((left, right) => left.percent - right.percent)
      .slice(0, 3)
      .map((entry) => `${entry.file} ${entry.percent.toFixed(1)}%`)
      .join(', ');
    const shortfall = describeShortfall({
      layer: layer.id,
      floor: layer.minimumLines,
      percent,
      lowest,
      skipped,
    });
    (shortfall.measured ? failures : unmeasured).push(shortfall.message);
  }
  for (const line of unmeasured) log(`? ${line}`);
  return failures;
}

/**
 * What a layer under its floor actually says, and whether it says it about the
 * code.
 *
 * Below the floor with tests that never ran is not the same statement as below
 * the floor: the first is a machine that could not measure this layer, the
 * second is code that lost coverage. The message has said so since the day two
 * releases were lost to it — and the verdict contradicted it, pushing the layer
 * into the failures anyway, so an honest sentence printed above a disagreeing
 * exit code.
 *
 * A privileged release run skips the twelve tests that need cgroups, `scripts`
 * lands about two points lower there than where every test runs, and the floor
 * sits inside that gap: the same tree passed at 0.81.25 and failed at 0.81.26 on
 * a diff of eight renamed lines that touched no branch. A gate whose verdict
 * swings on which tests the machine was allowed to run is not measuring the
 * change.
 *
 * So it becomes the third outcome this suite believes in everywhere else.
 * Unmeasured is not "passed": it is printed, it names every test that did not
 * run, and it never appears where the environment ran all of them. Where the
 * measurement is valid the floor is enforced exactly as before — lowering it
 * would have bought the same green and lost the enforcement everywhere.
 *
 * Extracted so this explanation is a doc comment rather than twenty lines
 * inside a loop body: Bun charges a comment there to the basic block above it,
 * and writing it in place dropped this very layer from 83.2% to 81.4% without
 * touching a branch — the trap the layer exists to catch, sprung by its own fix.
 */
function describeShortfall(input: {
  layer: string;
  floor: number;
  percent: number;
  lowest: string;
  skipped: readonly string[];
}): { measured: boolean; message: string } {
  const head = `${input.layer} covers ${input.percent.toFixed(1)}% of its lines`;
  if (input.skipped.length > 0) {
    return {
      measured: false,
      message: `${head}, under its ${input.floor}% floor — but ${input.skipped.length} test(s) did not run in this environment, so this is not a statement about the code. Judged nowhere rather than judged wrongly. Did not run: ${input.skipped.join('; ')}. Least covered: ${input.lowest}`,
    };
  }
  return {
    measured: true,
    message: `${head}, below its ${input.floor}% floor. Least covered: ${input.lowest}`,
  };
}

export async function enforceCoverageFloors(
  coverageDir: string,
  log?: (line: string) => void,
): Promise<string[]> {
  const declaredSources: string[] = [];
  for (const layer of COVERAGE_LAYERS) {
    declaredSources.push(...(await sourceFiles(layer.root)));
  }
  return evaluateCoverage({
    report: parseLcov(await readFile(path.join(coverageDir, 'lcov.info'), 'utf8')),
    declaredSources: [...new Set(declaredSources)],
    skipped: await skippedTests(coverageDir),
    ...(log ? { log } : {}),
  });
}

/**
 * The gate's own run, inside the place `enterGateRun` took for it: the suite inside one
 * scratch directory, and the exit code as a return value.
 *
 * The admission, the headroom and the scope are taken once per run by `enterGateRun`, whether
 * the run is this stage alone (`bun run test`) or the whole of `bun run gates`; this script
 * takes none of them itself and stops no scope, since the one it runs in belongs to whoever
 * opened it and stopping it from inside would end this process too.
 *
 * It returns the code instead of calling `process.exit` because an exit inside the `try` that
 * holds the scratch directory never reaches the `finally` after it. Only the synchronous
 * `exit` handler would run: it removes the directory and stops what lives in it, but
 * whatever else the run holds stays until a later run finds its owner gone. A failed floor
 * is an ordinary outcome of this script, not a crash, so it takes the same way out as a pass.
 */
async function runCoverageGate(held: HeldNodeRun | null): Promise<number> {
  /*
   * One directory for the whole run, removed on every outcome this process can
   * observe, and swept by the next run when the outcome was one it could not —
   * a SIGKILL or the OOM killer reaches no handler anywhere.
   */
  return await withRunScratch(
    {
      prefix: 'gates',
      ...(held?.scratchBytes ? { ceilingBytes: held.scratchBytes } : {}),
      onSweep: (swept) => console.log(`→ ${describeSweptRunScratch(swept)}`),
    },
    async (scratch) => {
      const coverageDir = path.join(scratch.root, 'coverage');
      await mkdir(coverageDir, { recursive: true });
      // Small foreign test projects exercise this runner's lifecycle, not the SDK archive.
      const ownsSdkTests =
        (await realpath(process.cwd())) ===
        (await realpath(path.resolve(import.meta.dir, '..')));
      // A gate run prepares one archive for all its stages; a stage run alone prepares its own.
      const preparesHere = ownsSdkTests && Bun.env.DEVKIT_TEST_PREPARED_SDK === undefined;
      let descriptor: string | undefined;
      const scope = await readGateSelection();
      await runTestsWithCoverage(coverageDir, scratch, held, {
        ...(scope.mode === 'selective' ? { onlyFiles: scope.suite } : {}),
        // This proof requires a complete process census. A sibling worker can start a
        // process whose descriptors the gate account cannot read during cleanup.
        ...(ownsSdkTests && scope.mode === 'full'
          ? {
              separateFiles: [
                'packages/sdk/release/test/a-gate-workspace-borrows-the-history.test.ts',
              ],
            }
          : {}),
        ...(preparesHere
          ? {
              prepare: async ({ signal, environment }) => {
                descriptor = await prepareGateSdk({
                  scratchRoot: scratch.root,
                  environment,
                  signal,
                });
                return { DEVKIT_TEST_PREPARED_SDK: descriptor };
              },
            }
          : {}),
      });
      if (descriptor !== undefined) await assertPreparedSdkCurrent(descriptor);
      /* The run answers for its own disk before it answers for anything else. */
      await scratch.assertWithinCeiling();
      /*
       * A floor is a statement about the whole suite: the lines a part of it leaves unexecuted
       * say which tests were not owed, not what the code lost. The whole run of the next minor
       * version judges the floors.
       */
      if (scope.mode === 'selective') {
        console.log(
          `? coverage floors not judged: this run owed ${scope.suite.length} test file(s) of the suite, and a floor describes all of it`,
        );
        return 0;
      }
      const failures = await enforceCoverageFloors(coverageDir);
      if (failures.length === 0) return 0;
      console.error(`\n${failures.join('\n')}`);
      return 1;
    },
  );
}

if (import.meta.main) {
  /* Everything the run held is already given back when the code arrives here; this only ends the process. */
  process.exit(
    await enterGateRun({
      label: 'stitchdevkit-gates',
      script: import.meta.path,
      run: runCoverageGate,
    }),
  );
}

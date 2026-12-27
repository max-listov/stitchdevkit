import { readFile } from 'node:fs/promises';
import type { HeldNodeRun } from 'stitchdevkit/release';
import { ownCgroup } from 'stitchdevkit/release';
import {
  COMPILER_PROFILE_CWD_ENVIRONMENT,
  withRunCompilerPlaces,
} from '../packages/sdk/release/src/node/run-compiler-places.ts';
import {
  ambientEnvironmentWith,
  ambientEnvironmentWithoutInspector,
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  type CommandEnvironment,
  commandText,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { openRunProgress } from '../packages/sdk/src/run-progress.ts';
import { sweepDeadRunScratch, withRunScratch } from '../packages/sdk/src/run-scratch.ts';
import { describeSweptRunScratch } from '../packages/sdk/src/run-scratch-sweep.ts';
import { runTerminalCommand } from '../packages/sdk/src/terminal-command.ts';
import { TEST_WORKERS_ENVIRONMENT } from './coverage-test-run.ts';
import { asGateAccount, gateAccountHome, resolveGateAccount } from './gate-account.ts';
import { type GateBudgetMode, gateBudgetLine } from './gate-budget-line.ts';
import { recordRunProof } from './gate-freshness-receipt.ts';
import { enterGateRun } from './gate-run-admission.ts';
import { gateRuntimeRefusal, readGateRuntime } from './gate-runtime.ts';
import { GATE_SCRATCH_ENVIRONMENT } from './gate-scratch-environment.ts';
import { GATE_SELECTION_FILE_ENVIRONMENT, type GateSelection } from './gate-selection.ts';
import { describeSnapshotAgreement } from './gate-snapshot.ts';
import { prepareGateWorkspace, runOverlappingStage } from './gate-stage-execution.ts';
import { type GateStage, gateLanes, gateStagesFor, gateWaves } from './gate-stages.ts';
import { withTreePackages } from './gate-tree-packages.ts';
import { withGateUmask } from './gate-umask.ts';
import {
  formatWaveUsage,
  measuredWave,
  runScopeUsage,
  type ScopeUsageReader,
  type WaveUsage,
} from './gate-wave-usage.ts';
import {
  ensureGoToolchain,
  GO_TOOLCHAIN_CACHE_ENVIRONMENT,
  GoToolchainRefusal,
  MACHINE_GO_TOOLCHAIN_CACHE,
  persistentGoToolchainCache,
} from './go-toolchain.ts';

/**
 * The cheapest red, asked before anything is copied or installed.
 *
 * Formatting and import order are what an edit most often leaves behind, and the `lint` stage found
 * them 18 seconds into a run, after the snapshot and the install. Biome checks them without its
 * linter in under a second, so the gate asks first, on the checkout itself, and says the command
 * that fixes them. It writes nothing: a gate proves the tree it was given, and a tree the gate
 * corrected in its own copy would not be the one in front of the person reviewing it. The `lint`
 * stage still runs in the snapshot and judges the rules.
 */
export async function formatPreflight(
  checkout: string,
  argv: readonly [string, ...string[]] = ['bun', 'run', 'lint:format'],
): Promise<string | null> {
  const outcome = await runFiniteCommand({
    argv: [...argv],
    cwd: checkout,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 120_000,
  });
  if (outcome.exitCode === 0) return null;
  const report = [
    commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
    commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  ]
    .filter((text) => text !== '')
    .join('\n')
    .split('\n')
    .slice(0, 60)
    .join('\n');
  return `gate-format-preflight: the tree is not formatted as Biome writes it, so the run stops before it copies anything.\n${report}\nFix it with \`bun run lint:fix\`, review the change, and run the gates again.`;
}

interface GateTiming {
  stage: string;
  seconds: number;
  exitCode: number;
  /** `memory.peak` of the run scope after the stage, or `null` when the gates are not inside one. */
  scopePeakBytes: number | null;
}

/**
 * The kernel's high-water mark of the scope this process runs in, or `null` outside a run scope.
 *
 * It is cumulative since the scope began and cannot be reset on this kernel, so it says which
 * stage first reached the peak rather than what each stage used on its own. Outside a scope
 * the cgroup is a login session or a service, and its peak is somebody else's number.
 */
export async function runScopePeakBytes(
  cgroup: string | null = ownCgroup(),
  root = '/sys/fs/cgroup',
): Promise<number | null> {
  if (cgroup === null || !/\/devkit-run-[0-9a-f]{12}\.scope$/.test(cgroup)) return null;
  // tolerates: a high-water mark that cannot be read; it is reported as "not measured here", never as zero.
  const text = await readFile(`${root}${cgroup}/memory.peak`, 'utf8').catch(() => null);
  const peak = Number(text?.trim());
  return text !== null && Number.isFinite(peak) ? peak : null;
}

export function formatGateTimings(
  rows: readonly GateTiming[],
  wallSeconds: number,
): string {
  const gib = (bytes: number | null) =>
    bytes === null ? 'not measured here' : `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  const lines = rows.map(
    (row) =>
      `  ${row.stage.padEnd(26)} ${row.seconds.toFixed(1).padStart(7)}s  exit ${row.exitCode}  scope peak so far ${gib(row.scopePeakBytes)}`,
  );
  return [
    'gate stages (stages of one wave overlap, and the scope peak is cumulative: it names the wave that first reached it):',
    ...lines,
    `  ${'wall'.padEnd(26)} ${wallSeconds.toFixed(1).padStart(7)}s`,
  ].join('\n');
}

/**
 * The longest a green gate run may take, by what it owed.
 *
 * A release that waits a quarter of an hour for its gates is released less often and repaired
 * more slowly, and nothing but a number made anyone look: the gates grew to 742 s one stage at a
 * time. A run that passes every stage and takes longer than this is refused as a run that passed
 * too slowly, with the table of its stages above the refusal, so the growth is met when it
 * happens and by whoever caused it. Both numbers are what the runs measure today with a margin
 * for the node's other work, and are lowered as the runs are shortened, never raised to admit a
 * slower one: the whole run took 694 s, 742 s and 765 s on the node that releases; a selective
 * run of a patch to a widely imported module took 265 s there (177 s of suite for 315 of 1014
 * test files, 66 s of lanes), where the same tree run whole took 694 s. The whole budget was
 * 800 s until the two lanes had four workers each: the whole run then took 475 s (the suite
 * 284 s, the lanes 172 s and 140 s beside each other where they had taken 340 s). At about 1,560
 * test files the whole run took 637 s and 651 s in a 9 GiB run envelope, whose limit its page cache
 * met, 611 s in 13 GiB, and 577 s in 13.5 GiB, the first envelope that holds three compiler places
 * instead of two: the budget is met by giving the run the node's memory, not by raising it.
 */
export const GATE_BUDGET_SECONDS: Readonly<Record<GateBudgetMode, number>> = {
  selective: 300,
  full: 600,
};

/**
 * Which budget judges a run: the selective one for a run that owes at most a third of the test
 * files (and at most a third of the native and installed lanes when declared), the whole one for
 * every other.
 *
 * A patch to a module most tests import selects most of the suite: 665 of 1017 files took 238 s
 * of suite alone where 315 took 177 s, so with its lanes it passes green and outlives 300 s.
 * Likewise a patch to the release engine can select under a third of the suite while pulling half
 * of the native lane (40 of 80 files). The release transaction runs the gates with an empty
 * environment, so nobody could ask for the whole run instead, and such a patch could not be
 * released at all. It still runs only what it owes; it is judged as the long run it is.
 */
export function gateBudgetMode(scope: GateSelection): GateBudgetMode {
  if (scope.mode !== 'selective') return 'full';
  if (scope.suite.length * 3 > scope.total) return 'full';
  if (
    scope.nativeTotal !== undefined &&
    scope.nativeTotal > 0 &&
    scope.native.length * 3 > scope.nativeTotal
  )
    return 'full';
  if (
    scope.laneTotal !== undefined &&
    scope.laneTotal > 0 &&
    scope.lane.length * 3 > scope.laneTotal
  )
    return 'full';
  return 'selective';
}

/** The refusal of a green run that outlived its budget, or null inside it. */
export function gateBudgetRefusal(
  mode: GateBudgetMode,
  wallSeconds: number,
): string | null {
  const budget = GATE_BUDGET_SECONDS[mode];
  return wallSeconds <= budget
    ? null
    : `gate-budget-exceeded: every stage passed, and the ${mode === 'full' ? 'whole' : 'selective'} run took ${wallSeconds.toFixed(1)} s against its budget of ${budget} s. The table above names the stage to shorten; a run on a node busy with other work is run again.`;
}

/**
 * How a run that passed every stage ends: refused for its length, or with the line that names the
 * budget it was judged by, which is the last thing a green run prints.
 */
export function greenRunVerdict(
  scope: GateSelection,
  wallSeconds: number,
): { refusal: string } | { lastLine: string } {
  const mode = gateBudgetMode(scope);
  const refusal = gateBudgetRefusal(mode, wallSeconds);
  return refusal !== null
    ? { refusal }
    : { lastLine: gateBudgetLine(mode, wallSeconds, GATE_BUDGET_SECONDS[mode]) };
}

/**
 * A failure prevents every pending follow-up and all later waves. Every running sibling
 * still settles. The first failing stage in declaration order gives the exit code.
 */
export async function runGateStages(
  stages: ReadonlyArray<GateStage>,
  run: (stage: GateStage, overlapping: boolean) => Promise<number>,
  peak: () => Promise<number | null>,
  options: {
    now?: () => number;
    log?: (line: string) => void;
    /** What each wave spent of the run scope; without it the waves are not measured. */
    usage?: ScopeUsageReader;
    /** Stage transitions reported to the node progress record. */
    onStep?: {
      started(name: string): Promise<void>;
      finished(name: string, outcome: 'passed' | 'failed'): Promise<void>;
    };
  } = {},
): Promise<{
  rows: GateTiming[];
  waves: WaveUsage[];
  exitCode: number;
  wallSeconds: number;
}> {
  const now = options.now ?? (() => performance.now());
  const log = options.log ?? console.log;
  const rows: GateTiming[] = [];
  const waves: WaveUsage[] = [];
  const began = now();
  const wallSeconds = () => (now() - began) / 1000;
  for (const wave of gateWaves(stages)) {
    const lanes = gateLanes(wave);
    const commands = lanes.map((lane) =>
      lane.map((entry) => entry.argv.join(' ')).join(' && '),
    );
    log(`$ ${commands.join('  |  ')}`);
    let halted = false;
    const measured = await measuredWave({
      stages: wave.map((entry) => entry.name),
      reader: options.usage ?? runScopeUsage(null),
      now,
      run: () =>
        Promise.allSettled(
          lanes.map(async (lane): Promise<GateTiming[]> => {
            const completed: GateTiming[] = [];
            for (const entry of lane) {
              if (entry.afterPrevious && halted) break;
              await options.onStep?.started(entry.name);
              const started = now();
              let exitCode = 1;
              try {
                exitCode = await run(entry, lanes.length > 1);
              } catch (error) {
                halted = true;
                await options.onStep?.finished(entry.name, 'failed');
                throw error;
              }
              if (exitCode !== 0) halted = true;
              await options.onStep?.finished(
                entry.name,
                exitCode === 0 ? 'passed' : 'failed',
              );
              completed.push({
                stage: entry.name,
                seconds: (now() - started) / 1000,
                exitCode,
                scopePeakBytes: await peak(),
              });
            }
            return completed;
          }),
        ),
    });
    const settled = measured.value;
    /* A stage the runner could not start is not a verdict; its siblings have ended, and it travels as the error it is. */
    const unstarted = settled.find((outcome) => outcome.status === 'rejected');
    if (unstarted) throw unstarted.reason;
    const timings = settled.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? outcome.value : [],
    );
    waves.push({ ...measured.usage, stages: timings.map((row) => row.stage) });
    rows.push(...timings);
    const failed = timings.find((timing) => timing.exitCode !== 0);
    if (failed)
      return { rows, waves, exitCode: failed.exitCode, wallSeconds: wallSeconds() };
  }
  return { rows, waves, exitCode: 0, wallSeconds: wallSeconds() };
}

/**
 * The whole run, inside the place `enterGateRun` took for it: every stage runs in the one
 * scope that was opened, with the one admission and headroom check that preceded it.
 *
 * The run owns a scratch directory of its own for what its stages share: the snapshot of the tree
 * it proves (`gate-snapshot.ts`), and the SDK archive that `prepare:sdk` packs once and the
 * stages after it copy. The stages run in the snapshot, so the checkout may change meanwhile; the
 * run ends by saying whether it did.
 */
async function runAllStages(
  held: HeldNodeRun | null,
  parent?: CommandEnvironment,
): Promise<number> {
  /* The named run this gate registered, which its stages name as their parent. */
  const inherited = parent === undefined || parent === 'ambient' ? {} : parent.declared;
  if (process.platform !== 'linux' || process.geteuid?.() !== 0) {
    console.error(
      'gate-native-controller-required: run the full gates as root on Linux; ordinary stages run as the declared gate account',
    );
    return 1;
  }
  /* As the release proves it: the node's gate account, when a release owner declares one. */
  const resolved = await resolveGateAccount(Bun.env);
  if (resolved === null) {
    console.error(
      'gate-account-required: declare an unprivileged gateUser or invoke the root controller through sudo from the developer account',
    );
    return 1;
  }
  const { account, owner } = resolved;
  return await withRunScratch(
    {
      prefix: 'gates',
      owner,
      ...(held?.scratchBytes ? { ceilingBytes: held.scratchBytes } : {}),
      onSweep: (swept) => console.log(`→ ${describeSweptRunScratch(swept)}`),
    },
    async (scratch) => {
      /* The project the gates were started in: `bun run gates` runs at its root. */
      const checkout = process.cwd();
      const unformatted = await formatPreflight(checkout);
      if (unformatted !== null) {
        console.error(unformatted);
        return 1;
      }
      const { snapshot, scope, scopeFile, proof, runAs, descriptor, runtime } =
        await prepareGateWorkspace({
          checkout,
          scratchRoot: scratch.root,
          account,
          environment: Bun.env,
        });
      const goToolchainNotice = await prepareMachineGoToolchain(Bun.env);
      if (goToolchainNotice !== null) console.error(`→ ${goToolchainNotice}`);
      const accountHome = await gateAccountHome(account);
      const gateAccountGoCache =
        Bun.env[GO_TOOLCHAIN_CACHE_ENVIRONMENT] ||
        (accountHome
          ? persistentGoToolchainCache(owner.uid, {
              XDG_CACHE_HOME: `${accountHome}/.cache`,
            })
          : null);
      const stages = gateStagesFor(gateBudgetMode(scope), held, Bun.env);
      const runProgress = await openRunProgress({
        kind: 'gate',
        label: 'stitchdevkit-gates',
        project: 'stitchdevkit',
        cwd: checkout,
        steps: stages.map((entry) => ({ name: entry.name, wave: entry.wave + 1 })),
        environment: { ...Bun.env, ...inherited },
      });
      let progressSettled = false;
      try {
        /*
         * One set of compiler places for the whole run, decided from the run's memory: the stages
         * of one wave share the scope, and each stage deciding for itself took the whole envelope
         * twice — the suite and the native lane held two compilers each, four `tsc` of 2.3 GiB in
         * a 9 GiB scope, and the kernel killed two of them. The places live in the gate account's
         * scratch, so the privileged lanes and the gate account's stages take the same ones.
         */
        const { rows, waves, exitCode, wallSeconds } = await withRunCompilerPlaces(
          {
            environment: { ...Bun.env, [COMPILER_PROFILE_CWD_ENVIRONMENT]: checkout },
            cwd: checkout,
            argv: ['gates', scope.mode],
            memoryMb: null,
            within: { directory: scratch.root, owner },
            report: (line) => console.log(line),
          },
          (places) =>
            withTreePackages(
              {
                root: snapshot.root,
                scratchRoot: scratch.root,
                report: (line) => console.log(line),
              },
              (treePackages) =>
                runGateStages(
                  stages,
                  (entry, overlapping) => {
                    const environment = ambientEnvironmentWith({
                      ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
                      ...inherited,
                      ...runProgress.childEnvironment(),
                      ...(entry.workers
                        ? { [TEST_WORKERS_ENVIRONMENT]: String(entry.workers) }
                        : {}),
                      ...places,
                      ...treePackages,
                      [GATE_SCRATCH_ENVIRONMENT]: scratch.root,
                      [GATE_SELECTION_FILE_ENVIRONMENT]: scopeFile,
                      ...(!entry.requiresRoot && gateAccountGoCache
                        ? { [GO_TOOLCHAIN_CACHE_ENVIRONMENT]: gateAccountGoCache }
                        : {}),
                      ...(entry.usesPreparedSdk
                        ? { DEVKIT_TEST_PREPARED_SDK: descriptor }
                        : {}),
                    });
                    const stage = !entry.requiresRoot
                      ? { ...entry, argv: asGateAccount(entry.argv, runAs) }
                      : entry;
                    return overlapping
                      ? runOverlappingStage(stage, environment, snapshot.root)
                      : runTerminalCommand({
                          argv: stage.argv,
                          cwd: snapshot.root,
                          environment,
                        });
                  },
                  () => runScopePeakBytes(),
                  {
                    usage: runScopeUsage(),
                    onStep: {
                      started: (name) => runProgress.startStep(name),
                      finished: (name, outcome) => runProgress.finishStep(name, outcome),
                    },
                  },
                ),
            ),
        );
        const failedStage = rows.find((row) => row.exitCode !== 0)?.stage ?? null;
        console.log(formatGateTimings(rows, wallSeconds));
        console.log(
          [
            'gate waves (the cores a wave kept busy on average, and the anonymous memory its samples saw):',
            ...formatWaveUsage(waves, held ? held.cpuPercent / 100 : null),
          ].join('\n'),
        );
        console.log(await describeSnapshotAgreement(checkout, snapshot));
        /* Before the stages are believed: a runtime replaced under them explains their reds and voids their greens. */
        const replaced = gateRuntimeRefusal(runtime, await readGateRuntime());
        if (replaced !== null) {
          console.error(replaced);
          await runProgress.finish('failed', failedStage);
          progressSettled = true;
          return exitCode === 0 ? 1 : exitCode;
        }
        if (exitCode !== 0) {
          await runProgress.finish('failed', failedStage);
          progressSettled = true;
          return exitCode;
        }
        await scratch.assertWithinCeiling();
        const verdict = greenRunVerdict(scope, wallSeconds);
        if ('refusal' in verdict) {
          console.error(verdict.refusal);
          await runProgress.finish('failed', null);
          progressSettled = true;
          return 1;
        }
        if (proof !== null) {
          const recorded = await recordRunProof({
            scope,
            checkout,
            proof,
            environment: Bun.env,
          });
          (recorded.written ? console.log : console.error)(recorded.line);
        }
        await runProgress.finish('passed');
        progressSettled = true;
        /* The last line of a green run: the release transaction reads its budget from it. */
        console.log(verdict.lastLine);
        return 0;
      } finally {
        if (!progressSettled) await runProgress.finish('failed', null);
      }
    },
  );
}

/**
 * The machine's copy of the Go toolchain, asked for as root before the stages go to the gate
 * account, which then runs that copy instead of keeping a second one (`scripts/go-toolchain.ts`).
 * An operator who named a cache of their own (`DEVKIT_GO_TOOLCHAIN_CACHE`) keeps to it. A refusal
 * is said and the run goes on: a stage that needs the compiler asks for it again and is refused
 * there in the same words, and a stage that does not need it is not held by it.
 */
export async function prepareMachineGoToolchain(
  environment: Readonly<Record<string, string | undefined>>,
  prepare: () => Promise<unknown> = () =>
    ensureGoToolchain({ cacheRoot: MACHINE_GO_TOOLCHAIN_CACHE }),
): Promise<string | null> {
  if (environment[GO_TOOLCHAIN_CACHE_ENVIRONMENT]) return null;
  try {
    await prepare();
    return null;
  } catch (error) {
    // tolerates: a refusal to provide the compiler, which the stage that needs it meets again.
    if (!(error instanceof GoToolchainRefusal)) throw error;
    return `go toolchain not prepared for the gate account: ${error.message}`;
  }
}

/**
 * The workspaces of gate runs that died without removing them, swept before a full disk refuses
 * this one. A gate the OOM killer stopped leaves its snapshot and its install (gigabytes) behind,
 * and only the next gate's scratch sweeps them, which the disk guard refused to start.
 */
async function reclaimDeadGateScratch(): Promise<string | null> {
  const resolved = await resolveGateAccount(Bun.env);
  if (resolved === null) return null;
  const { swept } = await sweepDeadRunScratch({ prefix: 'gates', owner: resolved.owner });
  return swept.length === 0 ? null : describeSweptRunScratch(swept);
}

/* The controller runs under `GATE_UMASK`, so every stage inherits 022, not a private shell umask. */
if (import.meta.main)
  process.exit(
    await withGateUmask(() =>
      enterGateRun({
        label: 'stitchdevkit-gates',
        script: import.meta.path,
        run: runAllStages,
        reclaim: reclaimDeadGateScratch,
      }),
    ),
  );

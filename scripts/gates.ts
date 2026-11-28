import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWith,
  type CommandEnvironment,
  commandText,
  describeSweptRunScratch,
  runFiniteCommand,
  runTerminalCommand,
  signalExitStatus,
  withRunScratch,
} from 'stitchdevkit';
import type { HeldNodeRun } from 'stitchdevkit/release';
import { ownCgroup } from 'stitchdevkit/release';
import { openRunProgress } from '../packages/sdk/src/run-progress.ts';
import { GATE_SCRATCH_ENVIRONMENT } from './coverage-test-run.ts';
import {
  asGateAccount,
  copyLooseObjects,
  declaredGateAccount,
  gateAccountIds,
  handToGateAccount,
} from './gate-account.ts';
import { type GateBudgetMode, gateBudgetLine } from './gate-budget-line.ts';
import { captureWholeRunProof, recordWholeRunProof } from './gate-freshness-receipt.ts';
import { enterGateRun } from './gate-run-admission.ts';
import { gateRuntimeRefusal, readGateRuntime } from './gate-runtime.ts';
import {
  describeGateSelection,
  GATE_SELECTION_FILE_ENVIRONMENT,
  type GateSelection,
  resolveGateSelection,
} from './gate-selection.ts';
import { REPOSITORY_GATE_SELECTION_RULES } from './gate-selection-rules.ts';
import { describeSnapshotAgreement, takeGateSnapshot } from './gate-snapshot.ts';
import { stageLineWriter } from './gate-stage-output.ts';
import {
  formatWaveUsage,
  measuredWave,
  runScopeUsage,
  type ScopeUsageReader,
  type WaveUsage,
} from './gate-wave-usage.ts';

/**
 * One stage of `bun run gates`: a package script, so one command is still defined once.
 *
 * The stages of a wave run together and a wave starts when the one before it has ended, so a stage
 * that needs what another produces stands in a later wave than it, and a stage that waits on
 * nothing shares the wave of the longest one. A stage that fails ends the run after its wave, as
 * the chain of `&&` this replaces did.
 */
export interface GateStage {
  name: string;
  argv: [string, ...string[]];
  wave: number;
  /** The stage installs or copies the SDK archive the run prepared, instead of packing its own. */
  usesPreparedSdk: boolean;
  requiresRoot?: boolean;
}

const stage = (name: string, wave: number, usesPreparedSdk = false): GateStage => ({
  name,
  wave,
  argv: ['bun', 'run', name],
  usesPreparedSdk,
});

export const GATE_STAGES: ReadonlyArray<GateStage> = [
  // Alone: it asks whether an install changes a tracked file, and nothing else may write then.
  stage('install:idempotent', 0),
  // The quick stages and the one the suite waits for, together: nothing here needs another.
  stage('quality:policy', 1),
  stage('docs:check', 1),
  stage('release:readiness', 1),
  // The registry's latest Biome against the one the presets are proved on.
  stage('biome:latest', 1),
  stage('prepare:sdk', 1),
  stage('check', 1),
  stage('lint', 1),
  // The suite needs the prepared archive, which is why it is not in the wave that makes it. It
  // has the run's cores and memory to itself: a lane beside it took the same cores and no less
  // time, and its workers' memory came on top of the suite's, on a host whose memory is the limit.
  stage('test', 2, true),
  // Each lane owns its consumer/scratch and reads the same immutable prepared archive.
  stage('test:conformance', 3, true),
  { ...stage('test:runtime-generations', 3, true), requiresRoot: true },
  // The controller stays privileged; every ordinary stage still runs as the gate account.
  { ...stage('test:native', 3, true), requiresRoot: true },
  // The archive was packed from the tree as it was; the run ends by proving the tree still is.
  stage('verify:sdk', 4, true),
];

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
    environment: 'ambient',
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

export interface GateTiming {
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
 * 284 s, the lanes 172 s and 140 s beside each other where they had taken 340 s).
 */
export const GATE_BUDGET_SECONDS: Readonly<Record<GateBudgetMode, number>> = {
  selective: 300,
  full: 600,
};

/**
 * Which budget judges a run: the selective one for a run that owes at most a third of the test
 * files, the whole one for every other.
 *
 * A patch to a module most tests import selects most of the suite: 665 of 1017 files took 238 s
 * of suite alone where 315 took 177 s, so with its lanes it passes green and outlives 300 s. The
 * release transaction runs the gates with an empty environment, so nobody could ask for the whole
 * run instead, and such a patch could not be released at all. It still runs only what it owes; it
 * is judged as the long run it is.
 */
export function gateBudgetMode(scope: GateSelection): GateBudgetMode {
  return scope.mode === 'selective' && scope.suite.length * 3 <= scope.total
    ? 'selective'
    : 'full';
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

/** Run the stages in order and stop at the first that fails; the table is printed either way. */
/** The stages of each wave, in the order the waves run and the stages are declared. */
export function gateWaves(stages: ReadonlyArray<GateStage>): GateStage[][] {
  const waves = new Map<number, GateStage[]>();
  for (const entry of stages)
    waves.set(entry.wave, [...(waves.get(entry.wave) ?? []), entry]);
  return [...waves.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, wave]) => wave);
}

/**
 * The run: each wave to its end before the next begins, the stages of a wave together.
 *
 * A wave in which a stage failed is still run to its end, so one run names every failure the
 * wave had instead of the first one it reached, and then the run stops: a later wave builds on
 * what this one proved. The run's code is the first failing stage's, in declaration order.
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
    log(`$ ${wave.map((entry) => entry.argv.join(' ')).join('  |  ')}`);
    const measured = await measuredWave({
      stages: wave.map((entry) => entry.name),
      reader: options.usage ?? runScopeUsage(null),
      now,
      run: () =>
        Promise.allSettled(
          wave.map(async (entry): Promise<GateTiming> => {
            await options.onStep?.started(entry.name);
            const started = now();
            let exitCode = 1;
            try {
              exitCode = await run(entry, wave.length > 1);
            } catch (error) {
              await options.onStep?.finished(entry.name, 'failed');
              throw error;
            }
            await options.onStep?.finished(
              entry.name,
              exitCode === 0 ? 'passed' : 'failed',
            );
            return {
              stage: entry.name,
              seconds: (now() - started) / 1000,
              exitCode,
              scopePeakBytes: await peak(),
            };
          }),
        ),
    });
    const settled = measured.value;
    waves.push(measured.usage);
    /* A stage the runner could not start is not a verdict; its siblings have ended, and it travels as the error it is. */
    const unstarted = settled.find((outcome) => outcome.status === 'rejected');
    if (unstarted) throw unstarted.reason;
    const timings = settled.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : [],
    );
    rows.push(...timings);
    const failed = timings.find((timing) => timing.exitCode !== 0);
    if (failed)
      return { rows, waves, exitCode: failed.exitCode, wallSeconds: wallSeconds() };
  }
  return { rows, waves, exitCode: 0, wallSeconds: wallSeconds() };
}

/**
 * A stage that runs beside others writes its output marked by line; a stage alone uses the
 * terminal itself. It runs in a group of its own, so that its end is the end of everything it
 * started, and the operator's Ctrl-C, which the terminal gives to the gate alone, stops it here.
 */
async function runOverlapping(
  entry: GateStage,
  environment: ReturnType<typeof ambientEnvironmentWith>,
  cwd: string,
): Promise<number> {
  const out = stageLineWriter(entry.name, (line) => process.stdout.write(line));
  const err = stageLineWriter(entry.name, (line) => process.stderr.write(line));
  const ending = new AbortController();
  const end = () => ending.abort(new Error('gate-stage-caller-terminated'));
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, end);
  try {
    const outcome = await runFiniteCommand({
      argv: entry.argv,
      cwd,
      environment,
      descendants: 'terminate-after-leader',
      output: {
        stream: (bytes, channel) => (channel === 'stdout' ? out : err).write(bytes),
      },
      signal: ending.signal,
    });
    return outcome.exitCode ?? signalExitStatus(outcome.signal);
  } finally {
    out.end();
    err.end();
    for (const signal of signals) process.off(signal, end);
  }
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
  const sudoAccount = Bun.env.SUDO_USER;
  const account =
    (await declaredGateAccount()) ??
    (sudoAccount && sudoAccount !== 'root' ? sudoAccount : null);
  if (account === null) {
    console.error(
      'gate-account-required: declare an unprivileged gateUser or invoke the root controller through sudo from the developer account',
    );
    return 1;
  }
  const owner = account ? await gateAccountIds(account) : null;
  return await withRunScratch(
    {
      prefix: 'gates',
      ...(owner ? { owner } : {}),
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
      const snapshot = await takeGateSnapshot({
        checkout,
        target: path.join(scratch.root, 'tree'),
      });
      console.log(`→ gate snapshot ${snapshot.fingerprint.slice(0, 12)} of ${checkout}`);
      /* Decided once, from the checkout and its release tags, and handed to every stage as a file. */
      const scope = await resolveGateSelection({
        root: checkout,
        rules: REPOSITORY_GATE_SELECTION_RULES,
      });
      const scopeFile = path.join(scratch.root, 'gate-selection.json');
      await writeFile(scopeFile, JSON.stringify(scope));
      console.log(describeGateSelection(scope));
      /* Before the snapshot changes hands: root reads it while root still owns it. */
      const proof = await captureWholeRunProof({
        scope,
        checkout,
        snapshotRoot: snapshot.root,
        environment: Bun.env,
      });
      const runAs = account
        ? await copyLooseObjects({ checkout, snapshot: snapshot.root }).then(
            async () => ({
              account,
              ...(await handToGateAccount({ scratch: scratch.root, account })),
            }),
          )
        : null;
      if (runAs) console.log(`→ stages run as the gate account ${runAs.account}`);
      const descriptor = path.join(scratch.root, 'prepared-sdk', 'prepared-sdk.json');
      const runtime = await readGateRuntime();
      const runProgress = await openRunProgress({
        kind: 'gate',
        label: 'stitchdevkit-gates',
        project: 'stitchdevkit',
        cwd: checkout,
        steps: GATE_STAGES.map((entry) => ({ name: entry.name, wave: entry.wave + 1 })),
        environment: { ...Bun.env, ...inherited },
      });
      let progressSettled = false;
      try {
        const { rows, waves, exitCode, wallSeconds } = await runGateStages(
          GATE_STAGES,
          (entry, overlapping) => {
            const environment = ambientEnvironmentWith({
              ...inherited,
              ...runProgress.childEnvironment(),
              [GATE_SCRATCH_ENVIRONMENT]: scratch.root,
              [GATE_SELECTION_FILE_ENVIRONMENT]: scopeFile,
              ...(entry.usesPreparedSdk ? { DEVKIT_TEST_PREPARED_SDK: descriptor } : {}),
            });
            const stage =
              runAs && !entry.requiresRoot
                ? { ...entry, argv: asGateAccount(entry.argv, runAs) }
                : entry;
            return overlapping
              ? runOverlapping(stage, environment, snapshot.root)
              : runTerminalCommand({ argv: stage.argv, cwd: snapshot.root, environment });
          },
          () => runScopePeakBytes(),
          {
            usage: runScopeUsage(),
            onStep: {
              started: (name) => runProgress.startStep(name),
              finished: (name, outcome) => runProgress.finishStep(name, outcome),
            },
          },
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
          const recorded = await recordWholeRunProof({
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

if (import.meta.main) {
  process.exit(
    await enterGateRun({
      label: 'stitchdevkit-gates',
      script: import.meta.path,
      run: runAllStages,
    }),
  );
}

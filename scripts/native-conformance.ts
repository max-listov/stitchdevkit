import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HeldNodeRun } from 'stitchdevkit/release';
import { declaredEnvironment } from '../packages/sdk/src/command.ts';
import { presenceOf } from '../packages/sdk/src/fs-presence.ts';
import { withRunScratch } from '../packages/sdk/src/run-scratch.ts';
import { runTerminalCommand } from '../packages/sdk/src/terminal-command.ts';
import { nativeLaneEnvironment } from '../test/fixtures/linux-cgroup.ts';
import {
  isolatedTestEnvironment,
  laneWorkers,
  stopEntireRun,
  suiteTimingsFile,
  TEST_TIMEOUT_MS,
} from './coverage-test-run.ts';
import { enterGateRun } from './gate-run-admission.ts';
import { readGateSelection } from './gate-selection.ts';
import {
  GO_TOOLCHAIN_CACHE_ENVIRONMENT,
  persistentGoToolchainCache,
} from './go-toolchain.ts';
import { describeSuiteTiming, junitFileTimes } from './junit-summary.ts';

/**
 * The native lane's own schedule: the time each of its files took when it ran natively. The source
 * suite skips most of these files, so its schedule holds the time of a skip; the lane is the only
 * run that measures them, and it writes them here when `DEVKIT_NATIVE_TIMINGS_OUT` names a path
 * outside the checkout — refreshing the schedule is copying that file over this one.
 */
const NATIVE_TIMINGS_FILE = path.resolve(
  import.meta.dir,
  '../test/native-test-timings.json',
);
const NATIVE_TIMINGS_OUT_ENVIRONMENT = 'DEVKIT_NATIVE_TIMINGS_OUT';

/**
 * What the lane measured of itself: its parallelism, and its schedule when asked. The verdict is the
 * command's exit status; a command that wrote no report (a recipe a test runs in place of `bun
 * test`) leaves the line saying so rather than failing a lane that passed.
 */
async function reportNativeTimings(input: {
  report: string;
  wallSeconds: number;
  workers: number;
  timingsOut: string | undefined;
}): Promise<void> {
  const read = await presenceOf(() => readFile(input.report, 'utf8'));
  if (read.status === 'unavailable') throw read.cause;
  if (read.status === 'absent') {
    console.log('→ native suite timing: the command wrote no JUnit report');
    return;
  }
  const files = junitFileTimes(read.value);
  console.log(
    `→ native ${describeSuiteTiming({ files, wallSeconds: input.wallSeconds, workers: input.workers })}`,
  );
  if (!input.timingsOut) return;
  await writeFile(input.timingsOut, suiteTimingsFile(files));
  console.log(`→ native file timings written to ${input.timingsOut}`);
}

/** The native lane: every file whose fixtures need root, systemd or a real cgroup. */
export const NATIVE_LANE_FILES: readonly string[] = [
  'test/a-gate-under-sudo-leaves-its-receipt-to-the-owner.test.ts',
  'test/go-toolchain-cache-ownership.test.ts',
  'test/the-native-lane-runs-where-pm2-does-not-exist.test.ts',
  'packages/sdk/release/test/the-managed-deployment-recipe-runs-as-written.test.ts',
  'test/gate-stages-share-one-run.test.ts',
  'test/native-cgroup-fixtures.test.ts',
  'packages/sdk/release/test/systemd-before-clock.test.ts',
  'packages/sdk/release/test/traffic-switch-node-install-native.test.ts',
  'packages/sdk/release/test/traffic-switch-handover.test.ts',
  'packages/sdk/release/test/traffic-switch-handover-pause-native.test.ts',
  'packages/sdk/release/test/traffic-switch-unreadable-state.test.ts',
  'packages/sdk/release/test/traffic-switch-update-rollback.test.ts',
  'packages/sdk/release/test/a-release-under-load-moves-through-the-real-switch-native.test.ts',
  'packages/sdk/release/test/a-single-instance-and-cleanup-release-under-load-native.test.ts',
  'packages/sdk/release/test/a-journal-line-longer-than-the-page-is-cut-native.test.ts',
  'packages/sdk/release/test/a-followed-journal-is-read-when-it-changes-native.test.ts',
  'packages/sdk/release/test/systemd-units-native.test.ts',
  'packages/sdk/release/test/systemd-handshake-and-backoff-native.test.ts',
  'packages/sdk/release/test/managed-release-path-native.test.ts',
  'packages/sdk/release/test/managed-release-unit-change-restarts-only-selected-native.test.ts',
  'packages/sdk/release/test/managed-release-readers-native.test.ts',
  'packages/sdk/release/test/a-release-keeps-the-units-it-was-prepared-with-native.test.ts',
  'packages/sdk/release/test/a-release-runs-the-bun-it-was-gated-with-native.test.ts',
  'packages/sdk/release/test/systemd-scheduled-role-native.test.ts',
  'packages/sdk/release/test/systemd-scheduled-role-events-native.test.ts',
  'packages/sdk/release/test/a-declared-stop-exit-code-is-not-a-failure-native.test.ts',
  'packages/sdk/release/test/a-scheduled-run-is-read-from-its-journal-native.test.ts',
  'packages/sdk/release/test/dev-stand-conditions-native.test.ts',
  'packages/sdk/release/test/unit-isolation-profile-native.test.ts',
  'packages/sdk/release/test/a-process-is-read-after-its-exec-native.test.ts',
  'packages/sdk/release/test/systemd-reads-the-private-file-as-the-application-native.test.ts',
  'packages/sdk/release/test/database-gate-handoff-confinement-native.test.ts',
  'packages/sdk/release/test/managed-release-access-native.test.ts',
  'packages/sdk/release/test/managed-release-preset-native.test.ts',
  'packages/sdk/release/test/dev-stand-systemd-native.test.ts',
  'packages/sdk/release/test/dev-stand-from-define-app-native.test.ts',
  'packages/sdk/release/test/dev-stand-scheduled-role-native.test.ts',
  'packages/sdk/release/test/quick-run-systemd-native.test.ts',
  'packages/sdk/release/test/dev-stands-native-systemd.test.ts',
  'packages/sdk/release/test/dev-stands-checkouts.test.ts',
  'packages/sdk/release/test/node-socket-cold-start-native.test.ts',
  'packages/sdk/release/test/node-socket-warm-restart-native.test.ts',
  'packages/sdk/release/test/node-contract-systemd-native.test.ts',
  'packages/sdk/release/test/a-plan-opens-its-scope-once-native.test.ts',
  'packages/sdk/release/test/run-workload-launch.test.ts',
  'packages/sdk/release/test/run-workload-budget-native.test.ts',
  'packages/sdk/release/test/run-workload-native.test.ts',
  'packages/sdk/release/test/a-release-target-gets-no-forwarded-agent.test.ts',
  'packages/sdk/release/test/a-replaced-runtime-is-recorded-again.test.ts',
  'packages/sdk/release/test/a-self-verification-names-a-reader-that-does-not-answer.test.ts',
  'packages/sdk/release/test/a-wave-admits-its-builds-in-a-declared-order.test.ts',
  'packages/sdk/release/test/build-resource-identity.test.ts',
  'packages/sdk/release/test/build-resource-limits-native.test.ts',
  'packages/sdk/release/test/build-resources.test.ts',
  'packages/sdk/release/test/kernel-file-lock.test.ts',
  'packages/sdk/release/test/a-confined-service-follows-an-application-log-native.test.ts',
  'packages/sdk/release/test/launcher-observation-native.test.ts',
  'packages/sdk/release/test/local-check-cache-retention.test.ts',
  'packages/sdk/release/test/native-storage-boundaries.test.ts',
  'packages/sdk/release/test/node-update-authority-cancellation-native.test.ts',
  'packages/sdk/release/test/node-update-boundaries-native.test.ts',
  'packages/sdk/release/test/node-update-install-protocol.test.ts',
  'packages/sdk/release/test/node-update-install.test.ts',
  'packages/sdk/release/test/node-update-native.test.ts',
  'packages/sdk/release/test/node-update-owner-native.test.ts',
  'packages/sdk/release/test/an-update-passes-the-runs-of-the-queue.test.ts',
  'packages/sdk/release/test/node-update-previous-writers.test.ts',
  'packages/sdk/release/test/node-update-under-load-and-rollout-report.test.ts',
  'packages/sdk/release/test/run-envelope-stop-state.test.ts',
  'packages/sdk/release/test/run-envelope.test.ts',
  'packages/sdk/release/test/run-workload-install.test.ts',
  'packages/sdk/release/test/run-workload-scope-native.test.ts',
  'packages/sdk/test/directory-bytes.test.ts',
  'packages/sdk/quality/test/a-document-root-writes-stays-with-its-owner.test.ts',
  'packages/sdk/test/one-scratch-root-per-account.test.ts',
  'test/gate-scope-memory.test.ts',
  'test/run-process-policy.test.ts',
  'test/gate-scope.test.ts',
  'packages/sdk/release/test/a-run-short-of-memory-pauses-stands.test.ts',
  'packages/sdk/release/test/a-short-run-is-counted-at-what-it-needs.test.ts',
  'packages/sdk/release/test/run-scope-stop.test.ts',
  'packages/sdk/release/test/a-log-match-searches-the-whole-window-native.test.ts',
  'packages/sdk/release/test/an-installed-node-binary-guards-a-workload-as-root.test.ts',
  'packages/sdk/release/test/application-wire-native.test.ts',
  'packages/sdk/release/test/launch-diff-systemd-native.test.ts',
  'packages/sdk/release/test/devkit-dev-packed-systemd-native.test.ts',
  'packages/sdk/release/test/devkit-apps-install-packed-authority-native.test.ts',
];

/**
 * The documented consumer recipe must execute, never disappear among unprivileged skips.
 * Files named on the command line replace the lane's list and run in the same admitted run: the
 * bounded way to run one native file (`bun run test:native <file>`), since a native fixture
 * refuses to start outside an admitted run.
 */
export async function runNativeConformance(
  held: HeldNodeRun | null = null,
  files: readonly string[] = [],
): Promise<number> {
  const missing = nativeConformanceMissing();
  if (missing.length > 0) {
    console.error(`native-conformance-required: missing ${missing.join(', ')}`);
    return 1;
  }
  if (files.length > 0) return runNativeRecipe(held, runTerminalCommand, Bun.env, files);
  /* Inside a selective gate run the lane owes the files the change can reach, and may owe none. */
  const scope = await readGateSelection();
  if (scope.mode === 'full')
    return runNativeRecipe(held, runTerminalCommand, Bun.env, []);
  if (scope.native.length === 0) {
    console.log(
      `→ native lane: no file of it is reached by the changes since ${scope.base}`,
    );
    return 0;
  }
  return runNativeRecipe(held, runTerminalCommand, Bun.env, scope.native);
}

/** Shared prerequisite boundary for both source and installed native qualification. */
export function nativeConformanceMissing(): string[] {
  return [
    process.platform === 'linux' ? null : 'linux',
    process.geteuid?.() === 0 ? null : 'root',
    existsSync('/run/systemd/system') ? null : 'systemd',
    Bun.which('python3') ? null : 'python3',
  ].filter((item) => item !== null);
}

/** One bounded command; prerequisite admission belongs to the controller above. */
export async function runNativeRecipe(
  held: HeldNodeRun | null,
  execute: typeof runTerminalCommand = runTerminalCommand,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  files: readonly string[] = [],
): Promise<number> {
  return withRunScratch(
    {
      prefix: 'native-conformance',
      ...(held?.scratchBytes ? { ceilingBytes: held.scratchBytes } : {}),
    },
    async (scratch) => {
      const controller = new AbortController();
      let overrun: string | null = null;
      const stopWatching = scratch.watchCeiling({
        onExceeded: async (reason) => {
          overrun = reason;
          console.error(reason);
          overrun += await stopEntireRun(controller, held);
        },
      });
      try {
        await scratch.assertWithinCeiling();
        const workers = laneWorkers('native', environment, held);
        const report = path.join(scratch.root, 'native-tests.xml');
        const startedAt = performance.now();
        const code = await execute({
          argv: [
            'bun',
            'test',
            '--isolate',
            // The gate's per-test bound; Bun reads it only from the command line (5 s otherwise).
            '--timeout',
            String(TEST_TIMEOUT_MS),
            // Native files own distinct unit names and scratch roots.
            `--parallel=${workers}`,
            // The long native files start first, from what this lane itself measured.
            `--timings=${NATIVE_TIMINGS_FILE}`,
            '--reporter=junit',
            `--reporter-outfile=${report}`,
            ...(files.length > 0 ? files : NATIVE_LANE_FILES),
          ],
          environment: declaredEnvironment({
            ...isolatedTestEnvironment(environment, scratch.root),
            ...nativeLaneEnvironment(scratch.root),
            /*
             * The lane runs as root and builds the switch. Its compiler comes from root's own
             * persistent cache, the one an operator's build as root uses, not from the gate's
             * scratch, which belongs to the gate account and is refused for root, nor from the
             * lane's scratch, which would download the archive again on every run, nor from the
             * system temporary directory, which ages files out.
             */
            [GO_TOOLCHAIN_CACHE_ENVIRONMENT]: persistentGoToolchainCache(0),
            /* Root runs the native lane inside a snapshot owned by the gate user; allow git reads only on that snapshot. */
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'safe.directory',
            GIT_CONFIG_VALUE_0: process.cwd(),
            /* Where the lane writes its schedule is an instruction to the lane, not to its tests. */
            [NATIVE_TIMINGS_OUT_ENVIRONMENT]: undefined,
          }),
          signal: controller.signal,
        });
        await scratch.assertWithinCeiling();
        if (overrun !== null) throw new Error(overrun);
        if (code === 0)
          await reportNativeTimings({
            report,
            wallSeconds: (performance.now() - startedAt) / 1000,
            workers,
            timingsOut: environment[NATIVE_TIMINGS_OUT_ENVIRONMENT],
          });
        return code;
      } finally {
        stopWatching();
      }
    },
  );
}

if (import.meta.main)
  process.exit(
    await enterGateRun({
      label: 'stitchdevkit-native-conformance',
      script: import.meta.path,
      args: Bun.argv.slice(2),
      run: (held) => runNativeConformance(held, Bun.argv.slice(2)),
    }),
  );

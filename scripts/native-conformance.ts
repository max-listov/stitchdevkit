import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  declaredEnvironment,
  presenceOf,
  runTerminalCommand,
  withRunScratch,
} from 'stitchdevkit';
import type { HeldNodeRun } from 'stitchdevkit/release';
import { nativeLaneEnvironment } from '../test/fixtures/linux-cgroup.ts';
import {
  isolatedTestEnvironment,
  laneWorkers,
  stopEntireRun,
  suiteTimingsFile,
} from './coverage-test-run.ts';
import { enterGateRun } from './gate-run-admission.ts';
import { readGateSelection } from './gate-selection.ts';
import { describeSuiteTiming, junitFileTimes } from './junit-summary.ts';

/**
 * The native lane's own schedule: the time each of its files took when it ran natively. The source
 * suite skips most of these files, so its schedule holds the time of a skip; the lane is the only
 * run that measures them, and it writes them here when `DEVKIT_NATIVE_TIMINGS_OUT` names a path
 * outside the checkout — refreshing the schedule is copying that file over this one.
 */
export const NATIVE_TIMINGS_FILE = path.resolve(
  import.meta.dir,
  '../test/native-test-timings.json',
);
export const NATIVE_TIMINGS_OUT_ENVIRONMENT = 'DEVKIT_NATIVE_TIMINGS_OUT';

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

/** The native lane: every file whose fixtures need root, systemd, PM2 or a real cgroup. */
export const NATIVE_LANE_FILES: readonly string[] = [
  'test/a-gate-under-sudo-leaves-its-receipt-to-the-owner.test.ts',
  'packages/sdk/release/test/the-managed-deployment-recipe-runs-as-written.test.ts',
  'packages/sdk/release/test/the-managed-deployment-releases-two-environments-apart.test.ts',
  'test/a-root-gate-snapshots-the-gate-users-checkout.test.ts',
  'test/gate-stages-share-one-run.test.ts',
  'test/native-cgroup-fixtures.test.ts',
  'test/a-stopped-release-stops-its-gates.test.ts',
  'packages/sdk/release/test/systemd-before-clock.test.ts',
  'packages/sdk/release/test/pm2-os-identity-native.test.ts',
  'packages/sdk/release/test/pm2-private-state-native.test.ts',
  'packages/sdk/release/test/pm2-predecessor-resources.test.ts',
  'packages/sdk/release/test/pm2-resource-cgroup-native.test.ts',
  'packages/sdk/release/test/pm2-predecessor-socket-release.test.ts',
  'packages/sdk/release/test/pm2-predecessor-maintenance.test.ts',
  'packages/sdk/release/test/pm2-predecessor-maintenance-recovery.test.ts',
  'packages/sdk/release/test/maintenance-pm2-native.test.ts',
  'packages/sdk/release/test/maintenance-pm2-native-second.test.ts',
  'packages/sdk/release/test/maintenance-pm2-native-third.test.ts',
  'packages/sdk/release/test/maintenance-pm2-native-fourth.test.ts',
  'packages/sdk/release/test/maintenance-pm2-native-fifth.test.ts',
  'packages/sdk/release/test/maintenance-pm2-native-sixth.test.ts',
  'packages/sdk/release/test/pm2-predecessor-replacement.test.ts',
  'packages/sdk/release/test/pm2-predecessor-replacement-strict.test.ts',
  'packages/sdk/release/test/pm2-predecessor-replacement-recovery.test.ts',
  'packages/sdk/release/test/pm2-predecessor-replacement-child.test.ts',
  'packages/sdk/release/test/pm2-predecessor-replacement-listener.test.ts',
  'packages/sdk/release/test/pm2-predecessor-replacement-successor.test.ts',
  'packages/sdk/release/test/pm2-wire-recovery.test.ts',
  'packages/sdk/release/test/node-socket-cold-start-native.test.ts',
  'packages/sdk/release/test/node-socket-warm-restart-native.test.ts',
  'packages/sdk/release/test/run-workload-launch.test.ts',
  'packages/sdk/release/test/run-workload-budget-native.test.ts',
  'packages/sdk/release/test/run-workload-native.test.ts',
  'packages/sdk/test/run-scratch-tmpfiles.test.ts',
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
    Bun.which('pm2') ? null : 'pm2',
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
            // Native files own distinct PM2 homes, unit names and scratch roots.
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

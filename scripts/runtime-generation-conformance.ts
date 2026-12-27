#!/usr/bin/env bun
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { presenceOf } from '../packages/sdk/src/fs-presence.ts';
import { assertInstalledSdkDependencyPins } from '../packages/sdk/src/installed-sdk-provider.ts';
import { WorkspacePackageSchema } from '../packages/sdk/src/packed-package.ts';
import { acquireRunScratch, type RunScratch } from '../packages/sdk/src/run-scratch.ts';
import { describeSweptRunScratch } from '../packages/sdk/src/run-scratch-sweep.ts';
import { SdkMetadataSchema } from '../packages/sdk/src/sdk-provider-resolution.ts';
import { nativeLaneEnvironment } from '../test/fixtures/linux-cgroup.ts';
import { packSdkArtifact } from '../test/fixtures/pack-sdk-artifact.ts';
import { failedTestDiagnostics } from './coverage-failures.ts';
import {
  isolatedTestEnvironment,
  laneWorkers,
  suiteTimingsFile,
  TEST_TIMEOUT_MS,
} from './coverage-test-run.ts';
import { enterGateRun } from './gate-run-admission.ts';
import { readGateSelection } from './gate-selection.ts';
import { describeSuiteTiming, junitFileTimes } from './junit-summary.ts';
import { nativeConformanceMissing } from './native-conformance.ts';
import { redactReleaseLog } from './release-log-redaction.ts';
import {
  INSTALLED_TIMINGS_FILE,
  INSTALLED_TIMINGS_OUT_ENVIRONMENT,
  installLaneTests,
  laneTestArguments,
  laneTestArgumentsOf,
} from './runtime-generation-lane.ts';

/**
 * Packs DevKit, installs the artifact into a consumer outside the
 * source workspace and runs the runtime-generation tests there. `--parallel=<n>`
 * lowers the worker count (`1` is the sequential run) and never raises it past the lane's share.
 */
const source = path.resolve(import.meta.dir, '..');
/* The installed lane's share of the run it shares with the native lane (`laneWorkers`). File
 * timings are printed from the run's JUnit report, so a tail is told from workers all busy. */
const laneShare = laneWorkers('installed');
const requestedWorkers = Number(
  Bun.argv.find((arg) => arg.startsWith('--parallel='))?.slice('--parallel='.length) ??
    laneShare,
);
if (!Number.isSafeInteger(requestedWorkers) || requestedWorkers < 1)
  throw new Error('--parallel takes a positive whole number');
const workers = Math.min(laneShare, requestedWorkers);
/**
 * An install and the isolated runtime-generation test run, which prints one report per
 * test file. The run is the longest command of the lane; the budgets bound a hung one.
 */
const CONFORMANCE_COMMAND_TIMEOUT_MS = 2 * 60 * 60_000;
const CONFORMANCE_OUTPUT_MAX_BYTES = 256 * 1024 * 1024;

async function run(
  scratch: RunScratch,
  args: [string, ...string[]],
  cwd: string,
  junitReport?: string,
) {
  const outcome = await runFiniteCommand({
    argv: args,
    cwd,
    environment: declaredEnvironment({
      ...isolatedTestEnvironment(Bun.env, scratch.root),
      ...nativeLaneEnvironment(scratch.root),
      /* Where the lane writes its schedule is an instruction to the lane, not to its tests. */
      [INSTALLED_TIMINGS_OUT_ENVIRONMENT]: undefined,
    }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CONFORMANCE_OUTPUT_MAX_BYTES } },
    timeoutMs: CONFORMANCE_COMMAND_TIMEOUT_MS,
  });
  const stdout = commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
  const stderr = commandText(outcome, 'stderr', { trim: false, invalid: 'replace' });
  if (outcome.exitCode !== 0) {
    const reason = outcome.exitCode ?? `terminated by ${outcome.signal}`;
    process.stderr.write(
      `${args[1]} failed (${reason}); captured stdout=${outcome.stdout.byteLength} bytes, stderr=${outcome.stderr.byteLength} bytes\n`,
    );
    process.stderr.write(`stderr tail:\n${redactReleaseLog(stderr).slice(-8_192)}\n`);
    process.stderr.write(`stdout tail:\n${redactReleaseLog(stdout).slice(-4_096)}\n`);
    if (junitReport) {
      const report = await presenceOf(() => readFile(junitReport, 'utf8'));
      const diagnostic =
        report.status === 'ok'
          ? failedTestDiagnostics(report.value) || 'JUnit report has no failure detail'
          : `JUnit report ${report.status === 'absent' ? 'was not written' : 'could not be read'}`;
      process.stderr.write(`${redactReleaseLog(diagnostic)}\n`);
    }
    throw new Error(`${args[1]} failed (${reason}); diagnostics printed above`);
  }
  return { stdout, stderr };
}
async function conformance(): Promise<number> {
  const missing = nativeConformanceMissing();
  if (missing.length) {
    console.error(
      `runtime-generation-conformance-required: missing ${missing.join(', ')}`,
    );
    return 1;
  }
  /* Inside a selective gate run the lane owes the tests the change can reach, and may owe none. */
  const scope = await readGateSelection();
  if (scope.mode === 'selective' && scope.lane.length === 0) {
    console.log(
      `→ installed lane: no test of it is reached by the changes since ${scope.base}`,
    );
    return 0;
  }
  const owed =
    scope.mode === 'selective' ? laneTestArgumentsOf(scope.lane) : laneTestArguments();
  const scratch = await acquireRunScratch({
    prefix: 'runtime-generation',
    onSweep: (swept) => console.error(describeSweptRunScratch(swept)),
  });
  try {
    const artifacts = path.join(scratch.root, 'artifacts');
    const consumer = path.join(scratch.root, 'consumer');
    await mkdir(artifacts);
    await mkdir(consumer);
    const packageRoot = path.join(source, 'packages/sdk');
    const author = WorkspacePackageSchema.parse(
      JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
    );
    const workspace = z
      .object({ devDependencies: z.record(z.string(), z.string()) })
      .parse(JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8')));
    // The archive the gate run prepared for every stage, or a pack of this stage's own.
    const packed = await packSdkArtifact(packageRoot, artifacts);
    // The copied tests use these libraries directly; they belong to the test consumer.
    const devDependencies: Record<string, string> = {};
    for (const [name, version] of [
      ['stitchkit', author.dependencies?.stitchkit],
      ['zod', author.peerDependencies?.zod],
    ]) {
      if (!name || !version)
        throw new Error(`Runtime-generation test dependency is missing: ${name}`);
      devDependencies[name] = version;
    }
    await writeFile(
      path.join(consumer, 'fixture-workspace.json'),
      JSON.stringify(workspace),
    );
    await writeFile(
      path.join(consumer, 'package.json'),
      JSON.stringify({
        private: true,
        type: 'module',
        dependencies: {
          [author.name]: `file:${packed.archivePath}`,
        },
        devDependencies,
      }),
    );
    await run(
      scratch,
      [process.execPath, 'install', '--ignore-scripts', '--prefer-offline'],
      consumer,
    );
    await writeFile(
      path.join(consumer, 'assert-package.ts'),
      `import path from 'node:path'; const entry=Bun.resolveSync('stitchdevkit/release',process.cwd()); if(!entry.startsWith(path.join(process.cwd(),'node_modules')+path.sep)) throw new Error('source workspace resolved instead of packed archive');`,
    );
    await run(scratch, [process.execPath, 'assert-package.ts'], consumer);
    const installedDevkit = path.join(consumer, 'node_modules/stitchdevkit');
    const metadata = WorkspacePackageSchema.parse(
      JSON.parse(await readFile(path.join(installedDevkit, 'package.json'), 'utf8')),
    );
    // The installed SDK resolves each import to the dependency it declares, never to a consumer's.
    await assertInstalledSdkDependencyPins(
      installedDevkit,
      SdkMetadataSchema.parse(metadata),
    );
    const updaterEntry = metadata.entrypoints?.update;
    if (!updaterEntry) throw new Error('Installed updater bin missing');
    await installLaneTests({
      source,
      layout: {
        consumer,
        installedDevkit,
        installedRelease: path.join(installedDevkit, 'release'),
        updaterEntry,
      },
    });
    const junitReport = path.join(scratch.root, 'runtime-tests.xml');
    const testsStartedAt = performance.now();
    const result = await run(
      scratch,
      [
        process.execPath,
        'test',
        '--isolate',
        `--parallel=${workers}`,
        '--timeout',
        String(TEST_TIMEOUT_MS),
        // The long native-owner proofs start first, from what this lane itself measured.
        `--timings=${INSTALLED_TIMINGS_FILE}`,
        '--reporter=junit',
        `--reporter-outfile=${junitReport}`,
        ...owed,
      ],
      consumer,
      junitReport,
    );
    const fileTimes = junitFileTimes(await readFile(junitReport, 'utf8'));
    console.log(
      `→ installed ${describeSuiteTiming({
        files: fileTimes,
        wallSeconds: (performance.now() - testsStartedAt) / 1000,
        workers,
      })}`,
    );
    const timingsOut = Bun.env[INSTALLED_TIMINGS_OUT_ENVIRONMENT];
    if (timingsOut) {
      await writeFile(timingsOut, suiteTimingsFile(fileTimes));
      console.log(`→ installed file timings written to ${timingsOut}`);
    }
    process.stderr.write(result.stderr);
    console.log(
      JSON.stringify({
        schema: 'runtime-generation-conformance/v1',
        source: 'installed-archives',
        lanes: ['systemd'],
        workers,
        status: 'passed',
      }),
    );
  } finally {
    await scratch.release();
  }
  return 0;
}

process.exit(
  await enterGateRun({
    label: 'stitchdevkit-gates',
    script: import.meta.path,
    args: Bun.argv.slice(2),
    run: conformance,
  }),
);

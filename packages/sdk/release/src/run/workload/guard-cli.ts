#!/usr/bin/env -S bun --no-env-file

import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import { createDirectoryByteMeasurement } from '../../../../src/directory-bytes.ts';
import {
  type RunWorkloadExit,
  RunWorkloadExitSchema,
  type RunWorkloadManifest,
  RunWorkloadManifestSchema,
} from './contract.ts';
import { RunWorkloadError } from './errors.ts';
import { acquireWorkloadFence } from './guard-fence.ts';
import { scratchExceeded } from './guard-limits.ts';
import { startWorkloadMonitor } from './guard-monitor.ts';
import {
  failedRunWorkloadOutcome,
  guardExitCode,
  settleRunWorkloadOutcome,
} from './guard-outcome.ts';
import { runGuardPayload } from './guard-payload.ts';

/**
 * One shipped entry serves the package CLI and the installed compiled multicall. It only
 * reads the manifest and records the outcome; the decisions live in the `run-workload-guard-*`
 * modules, which in-process tests drive without a cgroup.
 */
export async function runNodeWorkloadGuard(args: string[]): Promise<number> {
  const [manifestFile] = args;
  if (!manifestFile || args.length !== 1)
    throw new RunWorkloadError('run-workload-guard-argument-invalid');
  const manifest = RunWorkloadManifestSchema.parse(
    JSON.parse(await readFile(manifestFile, 'utf8')),
  );
  let outcome: RunWorkloadExit;
  try {
    outcome = await executeGuard(manifest);
  } catch (error) {
    outcome = failedRunWorkloadOutcome(error);
  }
  await writeFileAtomic(
    `${manifestFile}.exit`,
    JSON.stringify(RunWorkloadExitSchema.parse(outcome)),
    { mode: 0o600, durability: 'directory' },
  );
  return guardExitCode(outcome);
}

/** Budget, fence, monitor, payload: the payload starts only after the fence persisted `running`. */
async function executeGuard(manifest: RunWorkloadManifest): Promise<RunWorkloadExit> {
  const measureScratch = await createDirectoryByteMeasurement(manifest.scratchRoot, {
    mode: 'live',
  });
  const overBudget = scratchExceeded(await measureScratch(), manifest.scratchMb);
  if (overBudget) throw overBudget;
  const acquired = await acquireWorkloadFence(manifest);
  const controller = new AbortController();
  const monitor = startWorkloadMonitor({
    manifest,
    acquired,
    controller,
    measureScratch,
  });
  return settleRunWorkloadOutcome(
    () => runGuardPayload(manifest, controller.signal),
    monitor.settled,
    monitor.stop,
  );
}

if (import.meta.main) process.exitCode = await runNodeWorkloadGuard(Bun.argv.slice(2));

import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { isGitSha } from '../../../../src/wire-primitives.ts';
import type { ReleaseProject } from '../../contract/project.ts';
import { RELEASE_LOG_RETENTION_DAYS } from '../../release/log-artifact-contract.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../command.ts';
import { operatorLine } from '../command-output.ts';
import { pathExists, type ReleaseLayout } from '../layout.ts';

const STALE_STAGING_AGE_MS = 60 * 60 * 1000;
const ATTEMPT_LOG_RETENTION_MS = RELEASE_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const INVOCATION_POINTER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface RuntimeStatePruneReport {
  removedRunnerDirectories: number;
  removedStaleBuildStaging: number;
  removedAttemptLogs: number;
  removedInvocationPointers: number;
  removedSnapshotRefs: number;
}

/*
 * Engine-owned runtime state that only ever grows without this pass.
 *
 * Runner directories exist so a retained release can be rolled back from its
 * own checksummed runner; one for a release that no longer exists serves
 * nothing. Build-cache staging directories belong to a crashed save once they
 * outlive any plausible one. Attempt logs are a live feed, not a verdict —
 * the attempt files themselves stay forever, their teed output does not.
 */
export async function pruneRuntimeState(input: {
  project: ReleaseProject;
  layout: ReleaseLayout;
  keep: ReadonlySet<string>;
}): Promise<RuntimeStatePruneReport> {
  const report: RuntimeStatePruneReport = {
    removedRunnerDirectories: 0,
    removedStaleBuildStaging: 0,
    removedAttemptLogs: 0,
    removedInvocationPointers: 0,
    removedSnapshotRefs: 0,
  };
  const now = Date.now();

  /*
   * Snapshot refs pin dirty-tree release commits against garbage collection;
   * one whose release is no longer retained pins garbage.
   */
  const snapshotRefs = (
    await runStageCommand({
      command: 'git',
      args: ['for-each-ref', '--format=%(refname)', 'refs/devkit/snapshots'],
      cwd: input.layout.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  for (const ref of snapshotRefs.split('\n').filter(Boolean)) {
    const sha = ref.split('/').at(-1);
    if (!sha || input.keep.has(sha)) continue;
    await runStageCommand({
      command: 'git',
      args: ['update-ref', '-d', ref],
      cwd: input.layout.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    report.removedSnapshotRefs += 1;
  }

  const runnersRoot = path.join(input.layout.stateRoot, 'runtime', 'runners');
  if (await pathExists(runnersRoot)) {
    for (const entry of await readdir(runnersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isGitSha(entry.name)) continue;
      if (input.keep.has(entry.name)) continue;
      await rm(path.join(runnersRoot, entry.name), { recursive: true, force: true });
      report.removedRunnerDirectories += 1;
    }
  }

  for (const cache of input.project.buildCaches) {
    const cacheRoot = path.join(input.layout.stateRoot, cache.statePath);
    if (!(await pathExists(cacheRoot))) continue;
    for (const entry of await readdir(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/\.next-\d+$/.test(entry.name)) continue;
      const target = path.join(cacheRoot, entry.name);
      if (now - (await stat(target)).mtimeMs < STALE_STAGING_AGE_MS) continue;
      await rm(target, { recursive: true, force: true });
      report.removedStaleBuildStaging += 1;
    }
  }

  if (await pathExists(input.layout.attemptsRoot)) {
    for (const entry of await readdir(input.layout.attemptsRoot, {
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith('.log.jsonl')) continue;
      const target = path.join(input.layout.attemptsRoot, entry.name);
      if (now - (await stat(target)).mtimeMs < ATTEMPT_LOG_RETENTION_MS) continue;
      await rm(target, { force: true });
      report.removedAttemptLogs += 1;
    }
  }

  if (await pathExists(input.layout.invocationsRoot)) {
    for (const entry of await readdir(input.layout.invocationsRoot, {
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const target = path.join(input.layout.invocationsRoot, entry.name);
      if (now - (await stat(target)).mtimeMs < INVOCATION_POINTER_RETENTION_MS) continue;
      await rm(target, { force: true });
      report.removedInvocationPointers += 1;
    }
  }

  const total =
    report.removedRunnerDirectories +
    report.removedStaleBuildStaging +
    report.removedAttemptLogs +
    report.removedInvocationPointers +
    report.removedSnapshotRefs;
  if (total > 0) {
    operatorLine(
      `→ runtime state: pruned ${report.removedRunnerDirectories} runner directories, ${report.removedStaleBuildStaging} stale build staging directories, ${report.removedAttemptLogs} old attempt logs, ${report.removedInvocationPointers} old invocation pointers, ${report.removedSnapshotRefs} snapshot refs`,
    );
  }
  return report;
}

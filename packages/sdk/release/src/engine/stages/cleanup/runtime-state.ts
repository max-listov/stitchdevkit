import { readDirentsOrEmpty } from '../../../../../src/fs-presence.ts';
import { isGitSha } from '../../../../../src/wire-primitives.ts';
import { collectDependencyContent } from '../../dependency-content-store.ts';
import { pruneReleaseServingInventories } from '../../release-inventory-evidence.ts';
import { pruneRuntimeState } from '../prune-runtime-state.ts';
import { retireMaintenanceRecords } from './maintenance-records.ts';
import { type CleanupRun, measureInventoryClass } from './run.ts';

/** What the `runtime-state` operation removed, as the report counts it. */
export interface RuntimeStatePrune {
  removedRunnerDirectories: number;
  removedStaleBuildStaging: number;
  removedAttemptLogs: number;
  removedInvocationPointers: number;
  removedSnapshotRefs: number;
  removedReleaseInventoryIndexes: number;
  dependencyContent: Awaited<ReturnType<typeof collectDependencyContent>>;
}

/**
 * Prunes the runtime state that belongs to releases: serving-inventory indexes, the
 * dependency content store, runner directories, invocation pointers, snapshot refs and the
 * database maintenance records whose maintenance ended.
 *
 * A runner is kept while its release root is: it exists for a rollback to that root and for
 * nothing else. The release this run is about and the serving one are kept even before their
 * roots are settled. Runner directories are pruned against the releases on disk, so an
 * unreadable root must stop this and never read as no releases.
 */
export async function pruneRuntimeStateStage(
  run: CleanupRun,
): Promise<RuntimeStatePrune> {
  const { layout, options } = run;
  const removedReleaseInventoryIndexes = await pruneReleaseServingInventories({
    runtimeRoot: layout.runtimeRoot,
    releasesRoot: layout.releasesRoot,
  });
  const dependencyContent = await measureInventoryClass(
    run,
    'dependency-store',
    () =>
      collectDependencyContent({
        stateRoot: layout.stateRoot,
        releasesRoot: layout.releasesRoot,
      }),
    (content) => ({
      artifacts: content.removedObjects + content.retainedObjects,
      bytes: null,
      measuredArtifacts: content.removedObjects + content.retainedObjects,
      reusedArtifacts: 0,
    }),
  );
  const onDisk = (await readDirentsOrEmpty(layout.releasesRoot))
    .filter((entry) => entry.isDirectory() && isGitSha(entry.name))
    .map((entry) => entry.name);
  const keep = new Set([
    ...onDisk,
    options.sha,
    ...(run.activeSha ? [run.activeSha] : []),
    ...run.unresolvedReleaseShas,
  ]);
  const runnerState = await pruneRuntimeState({ project: options.project, layout, keep });
  await retireMaintenanceRecords(run, keep);
  return {
    removedRunnerDirectories: runnerState.removedRunnerDirectories,
    removedStaleBuildStaging:
      (run.removedByClass.get('build-cache') ?? 0) + runnerState.removedStaleBuildStaging,
    removedAttemptLogs:
      (run.removedByClass.get('evidence') ?? 0) + runnerState.removedAttemptLogs,
    removedInvocationPointers: runnerState.removedInvocationPointers,
    removedSnapshotRefs: runnerState.removedSnapshotRefs,
    removedReleaseInventoryIndexes,
    dependencyContent,
  };
}

import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { deployLockFile } from '../engine/layout.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  type FirstHostPrepareResult,
  prepareFirstHostNode,
} from './first-host-prepare.ts';

/**
 * Provision the node this process runs on under the deployment's lock, so that it cannot race a
 * release. A node reached over SSH holds the same lock through the shell of its serving runner, so
 * `prepareFirstHostNode` itself takes none.
 */
export async function prepareFirstHostUnderLock(input: {
  project: ReleaseProject;
  gitVersion?: () => Promise<string | null>;
}): Promise<FirstHostPrepareResult> {
  const runtimeRoot = path.resolve(releaseRuntimeRoot(input.project));
  const existing = await orNullWhenAbsent(() => lstat(runtimeRoot));
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
    throw new Error(
      `first-host-runtime-root-conflict: ${runtimeRoot} exists and is not a non-symlink directory`,
    );
  }
  return withKernelFileLock(
    deployLockFile(runtimeRoot),
    async () => {
      const prepared = await prepareFirstHostNode(input);
      return existing === null
        ? { ...prepared, runtimeRoot: { path: runtimeRoot, status: 'created' } }
        : prepared;
    },
    undefined,
    input.project.lockWaitSeconds * 1000,
  );
}

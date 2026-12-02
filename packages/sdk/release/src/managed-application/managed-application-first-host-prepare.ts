import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/index.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { deployLockFile } from '../engine/layout.ts';
import {
  type FirstHostPrepareResult,
  prepareFirstHostNode,
} from '../node/first-host-prepare.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';

/**
 * Run local first-host provisioning under the project's deployment lock so it cannot race
 * an active release. Static-site remote `prepare-first-host` holds the same lock via the
 * serving runner shell wrapper instead, so `prepareFirstHostNode` itself stays unlocked.
 */
export async function prepareManagedApplicationFirstHost(input: {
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

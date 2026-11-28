import { kernelFileLockIsAvailable } from '../system/kernel-file-lock.ts';
import { deployLockFile } from './layout.ts';

export class ReleaseGcYieldError extends Error {
  constructor() {
    super('release-gc-yielded-to-release-admission');
    this.name = 'ReleaseGcYieldError';
  }
}

export class ReleaseGcRemovalError extends Error {
  readonly evidence: {
    operation: 'drain-quarantine';
    artifactId: string;
    expectedIdentity: string;
    observedIdentity: string | null;
    cause: string;
  };

  constructor(evidence: ReleaseGcRemovalError['evidence']) {
    super(`release-gc-removal-failed: ${evidence.artifactId}: ${evidence.cause}`);
    this.name = 'ReleaseGcRemovalError';
    this.evidence = evidence;
  }
}

/** A deploy owns admission; maintenance notices it and releases its own locks. */
export async function assertReleaseAdmissionIdle(runtimeRoot: string): Promise<void> {
  if (!(await kernelFileLockIsAvailable(deployLockFile(runtimeRoot)))) {
    throw new ReleaseGcYieldError();
  }
}

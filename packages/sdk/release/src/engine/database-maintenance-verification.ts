import {
  readDatabaseMaintenanceEvidence,
  updateDatabaseMaintenanceEvidence,
} from './database-maintenance-state.ts';
import type { ReleaseOptions } from './options-schema.ts';

/** One verifier drives normal release and explicit recovery in the same order. */
export interface MaintenanceVerificationLifecycle {
  protectedVerified(): Promise<void>;
  beforePublic(): Promise<void>;
  publicVerified(
    result: { status: 'passed' } | { status: 'failed'; error: unknown },
  ): Promise<void>;
}

export function maintenanceVerificationLifecycle(
  options: ReleaseOptions,
  beforePublic?: () => Promise<void>,
): MaintenanceVerificationLifecycle {
  return {
    protectedVerified: () => recordMaintenanceProtectedVerification(options),
    async beforePublic() {
      await beforePublic?.();
      await assertMaintenancePublicVerificationReady(options);
    },
    publicVerified: (result) => recordMaintenancePublicVerification(options, result),
  };
}

/** Bind the two verification points to the exact maintenance generation. */
export async function recordMaintenanceProtectedVerification(
  options: ReleaseOptions,
): Promise<void> {
  const evidence = await readDatabaseMaintenanceEvidence(options);
  if (!evidence) return;
  if (options.processMode === 'filesystem')
    throw new Error('Database maintenance verification requires a process supervisor');
  if (!['activated', 'verified', 'exited'].includes(evidence.status))
    throw new Error(
      `Database maintenance cannot verify runtime in ${evidence.status}; explicit recovery is required`,
    );
  /*
   * The window is let go by the first protected verification of this release, and that is the
   * time the record keeps; a fresh verification of the same SHA after the exit does not move it.
   * A public verification that passed or is pending stays as it is; one that failed is asked again,
   * under the same first time.
   */
  const earlier =
    evidence.verification?.sha === options.sha ? evidence.verification : null;
  if (earlier && earlier.public.status !== 'failed') return;
  await updateDatabaseMaintenanceEvidence(options, {
    ...evidence,
    verification: {
      sha: options.sha,
      protectedAt: earlier?.protectedAt ?? new Date().toISOString(),
      public: { status: 'pending', checkedAt: null, failure: null },
    },
  });
}

async function assertMaintenancePublicVerificationReady(
  options: ReleaseOptions,
): Promise<void> {
  const evidence = await readDatabaseMaintenanceEvidence(options);
  if (!evidence) return;
  if (evidence.status !== 'exited' || evidence.verification?.sha !== options.sha)
    throw new Error(
      `Public verification requires verified maintenance exit for ${options.sha}; status=${evidence.status}`,
    );
}

async function recordMaintenancePublicVerification(
  options: ReleaseOptions,
  result: { status: 'passed' } | { status: 'failed'; error: unknown },
): Promise<void> {
  const evidence = await readDatabaseMaintenanceEvidence(options);
  if (!evidence) return;
  if (evidence.status !== 'exited' || evidence.verification?.sha !== options.sha)
    throw new Error(
      'Public verification cannot be recorded before a proven maintenance exit',
    );
  await updateDatabaseMaintenanceEvidence(options, {
    ...evidence,
    verification: {
      ...evidence.verification,
      public: {
        status: result.status,
        checkedAt: new Date().toISOString(),
        failure:
          result.status === 'failed'
            ? result.error instanceof Error
              ? result.error.message
              : String(result.error)
            : null,
      },
    },
  });
}

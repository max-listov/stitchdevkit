import { canonicalDigest } from 'stitchdevkit';
import { InternalReleaseJobRequestSchema } from '../../packages/sdk/release/src/node/job/internal-release-job.ts';
import {
  type ReleaseOwnerProfile,
  type ReleaseTransactionOutcome,
  ReleaseTransactionStateSchema,
} from './contract.ts';

type OperatorOutcome =
  | ReleaseTransactionOutcome
  | {
      status: 'refused';
      reason:
        | 'stale-profile'
        | 'already-started'
        | 'not-started'
        | 'state-identity-mismatch';
    };

/** The fixed installed profile is read again at execution; a queued job cannot follow a reseal. */
export async function runInternalReleaseOperator(
  value: unknown,
  dependencies: {
    profile: () => Promise<ReleaseOwnerProfile>;
    state: (profile: ReleaseOwnerProfile) => Promise<unknown>;
    run: (profile: ReleaseOwnerProfile) => Promise<ReleaseTransactionOutcome>;
  },
): Promise<OperatorOutcome> {
  const request = InternalReleaseJobRequestSchema.parse(value);
  const profile = await dependencies.profile();
  if (canonicalDigest(profile) !== request['profile-revision']) {
    return { status: 'refused', reason: 'stale-profile' };
  }
  const raw = await dependencies.state(profile);
  const state = raw === null ? null : ReleaseTransactionStateSchema.parse(raw);
  if (
    state &&
    (state.version !== profile.version || state.candidateSha !== profile.candidateSha)
  ) {
    return { status: 'refused', reason: 'state-identity-mismatch' };
  }
  if (request.action === 'start' && state !== null) {
    return { status: 'refused', reason: 'already-started' };
  }
  if (request.action !== 'start' && state === null) {
    return { status: 'refused', reason: 'not-started' };
  }
  // The canonical publisher owns transaction locking, gates, signatures and replay.
  return dependencies.run(profile);
}

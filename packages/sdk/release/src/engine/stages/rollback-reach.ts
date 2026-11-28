import path from 'node:path';
import {
  readSealedReleaseIdentity,
  rollbackIdentityRefusal,
} from '../../release/sealed-identity.ts';
import { pathExists, type ReleaseLayout } from '../layout.ts';

function runnerChecksums(layout: ReleaseLayout, sha: string): string {
  return path.join(layout.stateRoot, 'runtime', 'runners', sha, 'checksums.sha256');
}

/**
 * Why no rollback can reach this retained release, or `null` when one can.
 *
 * Retention keeps generations so a rollback has somewhere to go. A generation a
 * rollback refuses is kept for nothing, and on a small disk it is kept instead
 * of the headroom the next release needs: measured on one node, five trees of
 * 1.6 GB for a project that declared one rollback generation, one of them held
 * as that generation although `deploy --rollback` to it refuses by identity.
 *
 * Two refusals are knowable here, and both are the rollback's own:
 *
 * - the release was sealed under another deployment identity — the one an
 *   identity cutover left behind — so activating it would bring the old names
 *   back, and `rollbackIdentityRefusal` refuses it;
 * - the deployment keeps a runner for the release it serves, and this release
 *   has none, so the rollback transport, which runs the target's runner, stops
 *   at `rollback-target-runner-missing`. Without a runner for the serving
 *   release the deployment is not driven that way, and nothing is concluded.
 *
 * Either side unknown refuses nothing: an unreadable manifest is not evidence of
 * another identity.
 */
export async function rollbackReachRefusal(input: {
  layout: ReleaseLayout;
  sha: string;
  activeSha: string | null;
}): Promise<string | null> {
  if (!input.activeSha || input.sha === input.activeSha) return null;
  const identity = rollbackIdentityRefusal({
    targetSha: input.sha,
    target: await readSealedReleaseIdentity(
      path.join(input.layout.releasesRoot, input.sha),
    ),
    serving: await readSealedReleaseIdentity(
      path.join(input.layout.releasesRoot, input.activeSha),
    ),
  });
  if (identity) return identity;
  if (
    (await pathExists(runnerChecksums(input.layout, input.activeSha))) &&
    !(await pathExists(runnerChecksums(input.layout, input.sha)))
  ) {
    return `rollback-target-runner-missing: ${input.sha} has no persisted runner, and this deployment rolls back through one`;
  }
  return null;
}

import { canonicalDigest } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';

/** The same owner identity is available before capture and in its durable activation checkpoint. */
export function pm2ResourceClosureOwner(context: ReleaseProcessContext) {
  return canonicalDigest({
    projectId: context.project.id,
    stateRoot: context.stateRoot,
    sha: context.sha,
    activation: context.activation ?? null,
  });
}

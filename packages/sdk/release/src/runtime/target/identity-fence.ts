import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { RuntimeObservedIdentity } from '../../contract/runtime-owner.ts';

/** Observational start-time availability is not authority over a process. */
export function runtimeObservedIdentityDigest(identity: RuntimeObservedIdentity): string {
  return canonicalDigest({
    nodeId: identity.nodeId,
    bootId: identity.bootId,
    targetIdentity: identity.targetIdentity,
    startToken: identity.startToken,
    managerInvocation: identity.managerInvocation,
  });
}

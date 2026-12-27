import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import type { RetiredDeploymentHandoff } from './retired-handoff.ts';
import type { DeploymentRetirementState } from './retirement-state.ts';

export function assertHandoffMatchesExpected(
  handoff: RetiredDeploymentHandoff,
  expected: {
    readonly expectedIdentity?: ReleaseObservationIdentity;
    readonly expectedRuntimeRoot?: string;
    readonly expectedSshHost?: string;
  },
): void {
  if (
    expected.expectedIdentity &&
    canonicalJson(handoff.identity) !==
      canonicalJson(ReleaseObservationIdentitySchema.parse(expected.expectedIdentity))
  ) {
    throw new Error(
      `retired-deployment-handoff-identity-mismatch: handoff names ${handoff.identity.projectId}/${handoff.identity.deploymentId}/${handoff.identity.environment}`,
    );
  }
  if (
    expected.expectedRuntimeRoot &&
    path.resolve(handoff.runtimeRoot) !== path.resolve(expected.expectedRuntimeRoot)
  ) {
    throw new Error(
      `retired-deployment-handoff-root-mismatch: handoff names ${handoff.runtimeRoot}, expected ${expected.expectedRuntimeRoot}`,
    );
  }
  if (expected.expectedSshHost) {
    if (handoff.nodeTarget.mode !== 'ssh') {
      throw new Error(
        `retired-deployment-handoff-target-mismatch: expected ssh target ${expected.expectedSshHost}, received ${handoff.nodeTarget.mode}`,
      );
    }
    if (handoff.nodeTarget.sshHost !== expected.expectedSshHost) {
      throw new Error(
        `retired-deployment-handoff-host-mismatch: handoff names ${handoff.nodeTarget.sshHost}, expected ${expected.expectedSshHost}`,
      );
    }
  }
}

export function assertNodeStateMatchesHandoff(
  handoff: RetiredDeploymentHandoff,
  state: DeploymentRetirementState,
): void {
  if (state.status !== 'retired') {
    throw new Error(
      `retired-deployment-handoff-not-retired: node reports ${state.status} for ${handoff.identity.projectId}/${handoff.identity.deploymentId}/${handoff.identity.environment}`,
    );
  }
  if (canonicalJson(state.identity) !== canonicalJson(handoff.identity)) {
    throw new Error('retired-deployment-handoff-node-identity-mismatch');
  }
  if (
    state.runtimeRoot === null ||
    path.resolve(state.runtimeRoot) !== path.resolve(handoff.runtimeRoot)
  ) {
    throw new Error(
      `retired-deployment-handoff-node-root-mismatch: node reports ${state.runtimeRoot ?? 'none'}, handoff names ${handoff.runtimeRoot}`,
    );
  }
  if (state.retiredReleaseSha !== handoff.retiredReleaseSha) {
    throw new Error(
      `retired-deployment-handoff-node-sha-mismatch: node reports ${state.retiredReleaseSha ?? 'null'}, handoff names ${handoff.retiredReleaseSha}`,
    );
  }
  if (state.retirement.receiptDigest !== handoff.retirement.receiptDigest) {
    throw new Error(
      `retired-deployment-handoff-node-digest-mismatch: node tombstone digest ${state.retirement.receiptDigest} differs from handoff ${handoff.retirement.receiptDigest}`,
    );
  }
}

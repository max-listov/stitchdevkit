import {
  DEV_STAND_HOST_DEFAULTS_FILE,
  DevStandHostDefaultsSchema,
  describeDevStandHostDefaults,
} from '../../dev-stand/host-defaults-contract.ts';
import {
  OUTSIDE_QUEUE_POLICY_FILE,
  OutsideQueuePolicySchema,
} from '../../run/outside-queue.ts';
import {
  DEV_STAND_PARKING_FILE,
  DevStandParkingPolicySchema,
  describeDevStandParkingPolicy,
} from '../dev-stands/parking-policy.ts';
import { NODE_RUN_ENVELOPE_FILE, NodeRunEnvelopeFileSchema } from '../run-policy.ts';
import {
  NODE_RUN_PRIORITIES_FILE,
  NodeRunPrioritiesFileSchema,
} from '../run-priorities.ts';
import {
  NODE_RUN_QUEUE_POLICY_FILE,
  NodeRunQueuePolicyFileSchema,
} from '../run-queue-policy.ts';
import {
  DeploymentBindingSchema,
  deploymentBindingRelativePath,
  describeDeploymentBinding,
} from './deployment-binding-contract.ts';
import { judgeEnvelopeAgainstLayout, readHostLayout } from './layout.ts';
import {
  describeNodeProfile,
  NODE_PROFILE_FILE,
  NodeProfileSchema,
} from './node-profile-contract.ts';
import { type PolicyVerdict, parseNodePolicyDocument } from './parse-document.ts';
import {
  judgeReleaseMemoryPolicy,
  RELEASE_MEMORY_FILE,
  type ReleaseMemorySystemdProbe,
} from './release-memory-contract.ts';

export type PolicyFile =
  | typeof NODE_RUN_ENVELOPE_FILE
  | typeof NODE_RUN_QUEUE_POLICY_FILE
  | typeof OUTSIDE_QUEUE_POLICY_FILE
  | typeof RELEASE_MEMORY_FILE
  | typeof NODE_RUN_PRIORITIES_FILE
  | typeof DEV_STAND_HOST_DEFAULTS_FILE
  | typeof DEV_STAND_PARKING_FILE
  | typeof NODE_PROFILE_FILE;

export const POLICY_FILES: readonly PolicyFile[] = [
  NODE_RUN_ENVELOPE_FILE,
  NODE_RUN_QUEUE_POLICY_FILE,
  OUTSIDE_QUEUE_POLICY_FILE,
  RELEASE_MEMORY_FILE,
  NODE_RUN_PRIORITIES_FILE,
  DEV_STAND_HOST_DEFAULTS_FILE,
  DEV_STAND_PARKING_FILE,
  NODE_PROFILE_FILE,
];

export const SCHEMA_TO_POLICY_FILE: Readonly<Record<string, PolicyFile>> = {
  'node-run-envelope/v2': NODE_RUN_ENVELOPE_FILE,
  'node-run-queue/v1': NODE_RUN_QUEUE_POLICY_FILE,
  'node-outside-queue/v1': OUTSIDE_QUEUE_POLICY_FILE,
  'release-memory/v1': RELEASE_MEMORY_FILE,
  'node-run-priorities/v1': NODE_RUN_PRIORITIES_FILE,
  'dev-stand-host-defaults/v1': DEV_STAND_HOST_DEFAULTS_FILE,
  'dev-stand-parking/v1': DEV_STAND_PARKING_FILE,
  'node-profile/v1': NODE_PROFILE_FILE,
};

export async function judgeNodePolicyText(
  name: PolicyFile,
  text: string,
  layoutFile: string,
  deps: {
    systemd?: ReleaseMemorySystemdProbe | undefined;
  },
): Promise<PolicyVerdict> {
  if (name === NODE_RUN_ENVELOPE_FILE) {
    const parsed = parseNodePolicyDocument(
      text,
      NodeRunEnvelopeFileSchema,
      'run-envelope-unreadable',
      'node-run-envelope/v2',
    );
    if (!parsed.ok) return parsed.refused;
    const layout = await readHostLayout(layoutFile);
    if (layout.status === 'refused') {
      return { verdict: 'refused', said: `${layout.reason}: ${layout.detail}` };
    }
    const fit = judgeEnvelopeAgainstLayout(parsed.data.policy, layout);
    return fit.status === 'fits'
      ? { verdict: 'sound', said: `fits: ${fit.detail}` }
      : { verdict: 'refused', said: `${fit.reason}: ${fit.detail}` };
  }
  if (name === NODE_RUN_QUEUE_POLICY_FILE) {
    const parsed = parseNodePolicyDocument(
      text,
      NodeRunQueuePolicyFileSchema,
      'run-queue-policy-unreadable',
      'node-run-queue/v1',
    );
    if (!parsed.ok) return parsed.refused;
    const { concurrentRuns, stateRoot } = parsed.data;
    return {
      verdict: 'sound',
      said: `serializes runs via file lock: ${concurrentRuns} concurrent run(s)${stateRoot ? ` in ${stateRoot}` : ''}`,
    };
  }
  if (name === OUTSIDE_QUEUE_POLICY_FILE) {
    const parsed = parseNodePolicyDocument(
      text,
      OutsideQueuePolicySchema,
      'outside-queue-policy-unreadable',
      'node-outside-queue/v1',
    );
    if (!parsed.ok) return parsed.refused;
    const { cpuPercent, memoryMb, windowSeconds } = parsed.data;
    return {
      verdict: 'sound',
      said: `names work outside the queue from ${cpuPercent}% CPU over ${windowSeconds} s${memoryMb === undefined ? '' : ` or ${memoryMb} MiB`}`,
    };
  }
  if (name === NODE_RUN_PRIORITIES_FILE) {
    const parsed = parseNodePolicyDocument(
      text,
      NodeRunPrioritiesFileSchema,
      'run-priorities-unreadable',
      'node-run-priorities/v1',
    );
    if (!parsed.ok) return parsed.refused;
    const order =
      parsed.data.projects
        .map((entry) => `${entry.project} ${entry.priority}`)
        .join(', ') || 'no project first';
    return { verdict: 'sound', said: `orders the line: ${order}` };
  }
  if (name === DEV_STAND_HOST_DEFAULTS_FILE) {
    const parsed = parseNodePolicyDocument(
      text,
      DevStandHostDefaultsSchema,
      'dev-stand-defaults-unreadable',
      'dev-stand-host-defaults/v1',
    );
    if (!parsed.ok) return parsed.refused;
    return { verdict: 'sound', said: describeDevStandHostDefaults(parsed.data) };
  }
  if (name === DEV_STAND_PARKING_FILE) {
    const parsed = parseNodePolicyDocument(
      text,
      DevStandParkingPolicySchema,
      'dev-stand-parking-unreadable',
      'dev-stand-parking/v1',
    );
    if (!parsed.ok) return parsed.refused;
    return { verdict: 'sound', said: describeDevStandParkingPolicy(parsed.data) };
  }
  if (name === NODE_PROFILE_FILE) {
    const parsed = parseNodePolicyDocument(
      text,
      NodeProfileSchema,
      'node-profile-unreadable',
      'node-profile/v1',
    );
    if (!parsed.ok) return parsed.refused;
    return { verdict: 'sound', said: describeNodeProfile(parsed.data) };
  }
  return judgeReleaseMemoryPolicy(text, deps.systemd);
}

/**
 * Judge a `deployment-binding/v1` document that is to live at `relativePath` under the policy
 * directory: a binding stored under another project's or environment's path would bind the
 * wrong deployment, so the path must be the one its own fields name.
 */
export function judgeDeploymentBindingText(
  text: string,
  relativePath: string,
): PolicyVerdict {
  const parsed = parseNodePolicyDocument(
    text,
    DeploymentBindingSchema,
    'deployment-binding-unreadable',
    'deployment-binding/v1',
  );
  if (!parsed.ok) return parsed.refused;
  const expected = deploymentBindingRelativePath(parsed.data);
  if (expected !== relativePath)
    return {
      verdict: 'refused',
      said: `deployment-binding-misplaced: ${relativePath} holds the binding of ${parsed.data.project}/${parsed.data.environment}, which belongs at ${expected}`,
    };
  return { verdict: 'sound', said: describeDeploymentBinding(parsed.data) };
}

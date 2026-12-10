import path from 'node:path';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import { readDeploymentEvidence } from '../deployment/deployment-evidence.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../engine/outcome-schema.ts';
import { askNodeDeploymentEvidence, type NodeAsk } from './node-ask.ts';
import type { DeployMode } from './schemas.ts';

/**
 * One evidence document of the release's deployment, named by its place in the deployment's
 * layout (`state/runtime/receipts/<sha>.json`). On a direct release the node answers it through
 * `apps deployment-evidence`, resolving the root itself; a local release is the node and reads it
 * with the same reader.
 */
export async function readReleaseEvidence(input: {
  config: ReleaseDeployConfig;
  evidence: string;
  mode: DeployMode;
  ssh: string;
  /** An absent document is `null` rather than a refusal. */
  optional?: boolean;
}): Promise<unknown> {
  const { project } = input.config;
  const optional = input.optional === true ? { optional: true } : {};
  if (input.mode === 'local')
    return readDeploymentEvidence(releaseRuntimeRoot(project), input.evidence, optional);
  return askNodeDeploymentEvidence({
    ...deploymentNodeOf(input.config, input.evidence),
    evidence: input.evidence,
    ...optional,
    cwd: input.config.projectRoot,
    ssh: input.ssh,
  });
}

/**
 * The deployment a release machine asks its node about, and how that node is reached: the
 * project's SSH alias and agent policy, the way the release itself goes.
 */
export function deploymentNodeOf(
  config: ReleaseDeployConfig,
  question: string,
): { identity: ReleaseObservationIdentity; node: NodeAsk } {
  const { project } = config;
  const identity = resolveReleaseObservationIdentity(project);
  if (!identity)
    throw new ReleaseRefusal(
      'deployment-identity-undeclared',
      `${project.id} declares no deployment (observation or deployment), so its node cannot be asked for ${question}`,
    );
  return {
    identity,
    node: {
      mode: 'ssh',
      sshHost: project.sshHost,
      ...(project.sshAgent ? { sshAgent: project.sshAgent } : {}),
    },
  };
}

/** Where an attempt's archive lies in a deployment's layout. */
export function releaseAttemptArchiveEvidence(identity: {
  sha: string;
  attemptId: string;
}): string {
  return path.posix.join(
    'state/runtime/attempts',
    `${identity.sha}-${identity.attemptId}.json`,
  );
}

export function releaseAttemptArchivePath(
  runtimeRoot: string,
  identity: { sha: string; attemptId: string },
): string {
  return path.join(runtimeRoot, releaseAttemptArchiveEvidence(identity));
}

export async function readReleaseAttemptArchive(input: {
  config: ReleaseDeployConfig;
  sha: string;
  attemptId: string;
  invocationId: string;
  mode: DeployMode;
  ssh: string;
}) {
  const attempt = ReleaseAttemptSchema.parse(
    await readReleaseEvidence({
      ...input,
      evidence: releaseAttemptArchiveEvidence(input),
    }),
  );
  if (
    attempt.sha !== input.sha ||
    attempt.attemptId !== input.attemptId ||
    attempt.invocationId !== input.invocationId
  )
    throw new Error('terminal-result-identity-mismatch');
  return attempt;
}

/** New receipts own their fresh report; historical receipts retain the latest projection. */
export async function readOutcome(input: {
  config: ReleaseDeployConfig;
  sha: string;
  mode: DeployMode;
  ssh: string;
}) {
  const root = releaseRuntimeRoot(input.config.project);
  const receiptEvidence = path.posix.join('state/runtime/receipts', `${input.sha}.json`);
  const paths = {
    verification: path.join(root, 'state', input.config.project.verificationReportFile),
    receipt: path.join(root, receiptEvidence),
  };
  const receipt = ReleaseLifecycleReceiptSchema.parse(
    await readReleaseEvidence({ ...input, evidence: receiptEvidence }),
  );
  const verification = receipt.verificationReport;
  if (verification.sha !== input.sha || receipt.sha !== input.sha) {
    throw new Error('Production evidence does not match the requested exact SHA');
  }
  return {
    verification,
    receipt,
    paths,
  };
}

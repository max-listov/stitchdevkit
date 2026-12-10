import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';

/**
 * `deployment-evidence-read/v1`: one evidence document of a deployment, as its node answers
 * `apps deployment-evidence`. The release machine names the evidence by its place in the
 * deployment's layout; the node resolves the deployment's root itself, so no root and no file
 * path of the node travel from the release machine.
 */
export const DeploymentEvidenceReadSchema = z.strictObject({
  schema: z.literal('deployment-evidence-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  evidence: z.string().min(1),
  document: z.unknown(),
});
export type DeploymentEvidenceRead = z.infer<typeof DeploymentEvidenceReadSchema>;

/** A request the node refuses to answer, by its code. */
export class DeploymentEvidenceRefusal extends Error {
  constructor(
    readonly code:
      | 'deployment-evidence-outside-layout'
      | 'deployment-evidence-unreadable',
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DeploymentEvidenceRefusal';
  }
}

const RELEASE_METADATA = /^releases\/[0-9a-f]{40}\/\.release\.json$/;

/**
 * The evidence a node answers lies in the deployment's state or is a release's own metadata, and
 * is JSON; anything else — an absolute path, a step out of the root, the environment file — is
 * refused by name, so the command cannot be turned into a reader of the node's files.
 */
export function deploymentEvidenceFile(root: string, evidence: string): string {
  const normal = path.posix.normalize(evidence);
  const inLayout =
    normal === evidence &&
    !path.posix.isAbsolute(evidence) &&
    !evidence.split('/').includes('..') &&
    evidence.endsWith('.json') &&
    (evidence.startsWith('state/') || RELEASE_METADATA.test(evidence));
  if (!inLayout)
    throw new DeploymentEvidenceRefusal(
      'deployment-evidence-outside-layout',
      `${JSON.stringify(evidence)} is not evidence of a deployment: a relative .json path under state/ or releases/<sha>/.release.json`,
    );
  return path.join(root, evidence);
}

/** Read one evidence document under a deployment root; the one reader for the node and `--local`. */
export async function readDeploymentEvidence(
  root: string,
  evidence: string,
  options: { optional?: boolean } = {},
): Promise<unknown> {
  const file = deploymentEvidenceFile(root, evidence);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (cause) {
    if (options.optional && isMissing(cause)) return null;
    throw new DeploymentEvidenceRefusal(
      'deployment-evidence-unreadable',
      `${evidence} of this deployment cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new DeploymentEvidenceRefusal(
      'deployment-evidence-unreadable',
      `${evidence} of this deployment is not JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

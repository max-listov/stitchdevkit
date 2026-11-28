import { z } from 'zod';
import { packageArchiveName } from '../../../../src/package-artifact.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../../src/package-identity.ts';
import type { ReleaseOriginReadOutcome } from '../../../../src/release-origin-contract.ts';
import { releaseOriginKeyId } from '../../../../src/release-origin-identity.ts';
import { readReleaseOrigin } from '../../../../src/release-origin-read.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../../src/wire-primitives.ts';

/** An independently frozen owner input; a carrier never issues its own approval. */
export const NodeOwnerSourceApprovalSchema = z.strictObject({
  schema: z.literal('node-owner-source-approval/v1'),
  version: ReleaseVersionSchema,
  sourceSha: GitShaSchema,
  installerSha256: Sha256HexSchema,
  suiteDigest: Sha256HexSchema,
  releaseDigest: Sha256HexSchema,
  sourceArchiveSha256: Sha256HexSchema,
  channelStatementDigest: Sha256HexSchema,
  keyId: Sha256HexSchema,
});
export type NodeOwnerSourceApproval = z.infer<typeof NodeOwnerSourceApprovalSchema>;

/** The source and all of its objects must agree with the approval and target-held key. */
export async function approvedNodeOwnerSource(input: {
  originRoot: string;
  publicKeyPem: string;
  approval: NodeOwnerSourceApproval;
}): Promise<Extract<ReleaseOriginReadOutcome, { status: 'ok' }>> {
  const approval = NodeOwnerSourceApprovalSchema.parse(input.approval);
  if (releaseOriginKeyId(input.publicKeyPem) !== approval.keyId)
    throw new Error('owner-source-trust-key-mismatch');
  const head = await readReleaseOrigin({
    originRoot: input.originRoot,
    publicKeyPem: input.publicKeyPem,
    expectedSuiteDigest: approval.suiteDigest,
  });
  if (head.status !== 'ok') throw new Error(`owner-source-refused: ${head.status}`);
  if (
    head.channel === null ||
    head.channel.statementDigest !== approval.channelStatementDigest ||
    head.manifest.version !== approval.version ||
    head.manifest.sourceSha !== approval.sourceSha ||
    head.manifest.releaseDigest !== approval.releaseDigest ||
    head.manifest.sourceArchive.sha256 !== approval.sourceArchiveSha256
  )
    throw new Error('owner-source-approved-identity-mismatch');
  const installer = head.manifest.suiteAssets.find(
    (object) => object.name === packageArchiveName(DEVKIT_PACKAGE_NAME, approval.version),
  );
  if (
    head.manifest.suiteAssets.length !== 2 ||
    !installer ||
    installer.sha256 !== approval.installerSha256
  )
    throw new Error('owner-source-approved-installer-mismatch');
  return head;
}

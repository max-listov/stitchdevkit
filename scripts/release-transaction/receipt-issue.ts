import { type ReleaseOriginManifest, signReleaseOriginValue } from 'stitchdevkit';
import type { z } from 'zod';
import type { TransactionContext } from './context.ts';
import {
  RELEASE_TRANSACTION_STAGES,
  type ReleaseReceipt,
  ReleaseReceiptContentSchema,
  ReleaseReceiptSchema,
  type ReleaseTransactionState,
} from './contract.ts';
import { gateCommandTexts, gateEvidence } from './gate-run.ts';

export type ReleaseReceiptContent = z.infer<typeof ReleaseReceiptContentSchema>;

/**
 * What the receipt attests before the channel statement exists: the sealed identity,
 * the tag, the digests of the published release and the digest of each gate's log.
 * Its digest goes into the channel statement, so everything after the promotion
 * can be checked back to this content.
 */
export async function receiptContent(
  tx: TransactionContext,
  input: {
    state: ReleaseTransactionState;
    tagObject: string;
    manifest: ReleaseOriginManifest;
    logs: string;
  },
): Promise<ReleaseReceiptContent> {
  const { profile } = tx;
  if (!input.state.verificationAt) {
    throw new Error('Gates-passed state has no attestation timestamp');
  }
  return ReleaseReceiptContentSchema.parse({
    schemaVersion: 2,
    invocationId: input.state.invocationId,
    version: profile.version,
    candidateSha: profile.candidateSha,
    tag: `v${profile.version}`,
    tagObject: input.tagObject,
    suiteDigest: input.manifest.suiteDigest,
    releaseDigest: input.manifest.releaseDigest,
    channel: profile.channel,
    plannedStages: RELEASE_TRANSACTION_STAGES,
    gates: gateCommandTexts(),
    gateEvidence: await gateEvidence(input.logs, tx.environment.ownerUid),
    sealedAt: profile.sealedAt,
    attestationCreatedAt: input.state.verificationAt,
  });
}

/** The signed receipt: the content, the channel evidence it is bound to and the owner's signature over both. */
export function signReceipt(input: {
  content: ReleaseReceiptContent;
  receiptDigest: string;
  channelStatementDigest: string;
  channelRevision: number;
  verifiedAt: string;
  privateKeyPem: string;
}): ReleaseReceipt {
  const signed = {
    ...input.content,
    receiptDigest: input.receiptDigest,
    channelStatementDigest: input.channelStatementDigest,
    channelRevision: input.channelRevision,
    verifiedAt: input.verifiedAt,
  };
  return ReleaseReceiptSchema.parse({
    ...signed,
    signature: signReleaseOriginValue(signed, input.privateKeyPem),
  });
}

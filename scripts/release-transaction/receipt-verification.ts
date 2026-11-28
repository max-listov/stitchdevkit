import {
  canonicalDigest,
  readReleaseOrigin,
  verifyReleaseOriginValue,
} from 'stitchdevkit';
import { readBoundedRegularFile } from '../../packages/sdk/src/bounded-file.ts';
import { verifyReleaseOriginChannelStatement } from '../../packages/sdk/src/release-origin-channel-identity.ts';
import { originChannelRevisionPath } from '../../packages/sdk/src/release-origin-storage.ts';
import {
  type ReleaseOwnerProfile,
  type ReleaseReceipt,
  ReleaseReceiptContentSchema,
} from './contract.ts';
import {
  createTransactionShell,
  type HostCommand,
  runHostCommand,
} from './host-command.ts';

/** A receipt that verified, or the first check it failed: the reason is what the refusal reports. */
export type TerminalReceiptVerification =
  | { verified: true }
  | { verified: false; reason: string };

/**
 * Whether a durable receipt still describes what the machine holds: its digest and
 * signature, the sealed identity it was issued for, the tag in the repository, the
 * release in the origin and the channel statement that carries the receipt digest.
 * The first check that fails is the reason; nothing is repaired here.
 */
export async function verifyTerminalReceipt(input: {
  profile: ReleaseOwnerProfile;
  receipt: ReleaseReceipt;
  publicKeyPem: string;
  host?: HostCommand;
}): Promise<TerminalReceiptVerification> {
  const content = ReleaseReceiptContentSchema.parse(input.receipt);
  if (
    canonicalDigest(content) !== input.receipt.receiptDigest ||
    !verifyReleaseOriginValue(
      {
        ...content,
        receiptDigest: input.receipt.receiptDigest,
        channelStatementDigest: input.receipt.channelStatementDigest,
        channelRevision: input.receipt.channelRevision,
        verifiedAt: input.receipt.verifiedAt,
      },
      input.receipt.signature,
      input.publicKeyPem,
    ) ||
    content.version !== input.profile.version ||
    content.candidateSha !== input.profile.candidateSha ||
    content.sealedAt !== input.profile.sealedAt
  ) {
    return {
      verified: false,
      reason: 'the receipt digest, signature or sealed identity does not match',
    };
  }
  const shell = createTransactionShell(input.host ?? runHostCommand, input.profile);
  const repositoryRoot = input.profile.repositoryRoot;
  // tolerates: a tag that cannot be read never equals the receipt's object, so verification refuses and the reason says "unreadable".
  const tagObject = await shell
    .root(['git', 'rev-parse', '--verify', `refs/tags/${content.tag}`], repositoryRoot)
    .catch(() => null);
  // tolerates: a peeled commit that cannot be read never equals the receipt's candidate, so verification refuses and the reason says "unreadable".
  const peeled = await shell
    .root(['git', 'rev-parse', `${content.tag}^{}`], repositoryRoot)
    .catch(() => null);
  if (tagObject !== content.tagObject || peeled !== content.candidateSha)
    return {
      verified: false,
      reason: `the tag ${content.tag} does not resolve to the receipt's objects (read: ${tagObject ?? 'unreadable'}, ${peeled ?? 'unreadable'})`,
    };
  const origin = await readReleaseOrigin({
    originRoot: input.profile.originRoot,
    publicKeyPem: input.publicKeyPem,
    version: content.version,
    expectedSuiteDigest: content.suiteDigest,
  });
  if (origin.status !== 'ok' || origin.manifest.releaseDigest !== content.releaseDigest) {
    return {
      verified: false,
      reason: `the origin does not hold the receipt's release (${origin.status})`,
    };
  }
  // tolerates: a channel statement that cannot be read is no statement; the comparison below then fails and verification refuses.
  const statementRaw = await readBoundedRegularFile(
    originChannelRevisionPath(
      input.profile.originRoot,
      content.channel,
      input.receipt.channelRevision,
      input.receipt.channelStatementDigest,
    ),
  ).catch(() => null);
  const statement = statementRaw
    ? verifyReleaseOriginChannelStatement({
        raw: JSON.parse(statementRaw),
        publicKeyPem: input.publicKeyPem,
      })
    : null;
  return statement?.statementDigest === input.receipt.channelStatementDigest &&
    statement.receiptDigest === input.receipt.receiptDigest &&
    statement.version === content.version &&
    statement.releaseDigest === content.releaseDigest
    ? { verified: true }
    : {
        verified: false,
        reason:
          'the channel statement is missing, unreadable or does not match the receipt',
      };
}

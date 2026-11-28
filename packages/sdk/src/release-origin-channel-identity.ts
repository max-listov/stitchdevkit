import { canonicalDigest } from './canonical-json.ts';
import {
  type ReleaseOriginChannelStatement,
  ReleaseOriginChannelStatementContentSchema,
  ReleaseOriginChannelStatementSchema,
  signedContentOf,
} from './release-origin-contract.ts';
import {
  releaseOriginKeyId,
  verifyReleaseOriginValue,
} from './release-origin-identity.ts';

export function verifyReleaseOriginChannelStatement(input: {
  raw: unknown;
  publicKeyPem: string;
}): ReleaseOriginChannelStatement | null {
  const parsed = ReleaseOriginChannelStatementSchema.safeParse(input.raw);
  if (!parsed.success) return null;
  const statement = parsed.data;
  ReleaseOriginChannelStatementContentSchema.parse(statement);
  /* Signed as written, so a field added by a later producer is covered, not refused. */
  const content = signedContentOf(input.raw, ['statementDigest', 'signature']);
  if (
    statement.producer.keyId !== releaseOriginKeyId(input.publicKeyPem) ||
    canonicalDigest(content) !== statement.statementDigest ||
    !verifyReleaseOriginValue(
      { ...content, statementDigest: statement.statementDigest },
      statement.signature,
      input.publicKeyPem,
    )
  ) {
    return null;
  }
  return statement;
}

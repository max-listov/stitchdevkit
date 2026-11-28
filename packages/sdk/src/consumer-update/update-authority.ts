import path from 'node:path';
import { z } from 'zod';
import {
  signReleaseOriginValue,
  verifyReleaseOriginValue,
} from '../release-origin-identity.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../wire-primitives.ts';
import { AUTHORITY_VALIDITY_MAX_MS } from './budgets.ts';

export const CONSUMER_UPDATE_AUTHORITY_SCHEMA = 'consumer-update-authority/v2';

const Content = z.strictObject({
  schema: z.literal(CONSUMER_UPDATE_AUTHORITY_SCHEMA),
  consumerRoot: z.string().startsWith('/'),
  updaterDigest: Sha256HexSchema,
  protocol: z.literal('owner-file/v1'),
  issuedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
  quiescenceEvidenceRef: z.string().min(1),
});
export const ConsumerUpdateAuthoritySchema = Content.extend({
  signature: z.string().min(1),
});
type ConsumerUpdateAuthority = z.infer<typeof ConsumerUpdateAuthoritySchema>;
export type ConsumerUpdateAuthorityInput = {
  receipt: ConsumerUpdateAuthority;
  /** Independently approved origin key, never supplied by the receipt itself. */
  publicKeyPem: string;
};

/** Issuance is an owning launcher decision after measured quiescence and revision fencing. */
export function signConsumerUpdateAuthority(
  input: z.input<typeof Content>,
  privateKeyPem: string,
): ConsumerUpdateAuthority {
  const content = Content.parse(input);
  return ConsumerUpdateAuthoritySchema.parse({
    ...content,
    signature: signReleaseOriginValue(content, privateKeyPem),
  });
}

const ReceiptSchemaName = z.looseObject({ schema: z.string() });

/**
 * The receipt's issuer is the installed node release and its reader is the updater of the
 * target suite, so the two can disagree on the schema. Both names and the way out are in the
 * refusal: the node surface moves first, then consumers, and a consumer moves to an older
 * suite only from a node on that suite or older.
 */
function refuseForeignReceiptSchema(receipt: unknown): void {
  const found = ReceiptSchemaName.safeParse(receipt);
  if (!found.success || found.data.schema === CONSUMER_UPDATE_AUTHORITY_SCHEMA) return;
  throw new Error(
    `Consumer update authority schema refused: the node issued ${found.data.schema}, this updater reads ${CONSUMER_UPDATE_AUTHORITY_SCHEMA}. Update the node surface first, then consumers; a downgrade needs the node on the same or an older suite as the target.`,
  );
}

/**
 * The one check of an admission receipt: the independently approved key signed it, it is
 * inside its finite validity, and it names exactly this consumer root and updater revision.
 * The updater revision is the one fenced mutator: the receipt names it once, as `updaterDigest`.
 */
export function verifyConsumerUpdateAuthority(
  authority: ConsumerUpdateAuthorityInput,
  expected: { consumerRoot: string; updaterDigest: string },
  now = Date.now(),
): void {
  refuseForeignReceiptSchema(authority.receipt);
  const { signature, ...content } = ConsumerUpdateAuthoritySchema.parse(
    authority.receipt,
  );
  if (!verifyReleaseOriginValue(content, signature, authority.publicKeyPem))
    throw new Error('Consumer update authority signature refused');
  const issuedAt = Date.parse(content.issuedAt);
  const expiresAt = Date.parse(content.expiresAt);
  if (
    issuedAt > now ||
    expiresAt <= now ||
    expiresAt - issuedAt > AUTHORITY_VALIDITY_MAX_MS
  )
    throw new Error('Consumer update authority validity refused');
  if (
    content.consumerRoot !== path.resolve(expected.consumerRoot) ||
    content.updaterDigest !== expected.updaterDigest
  )
    throw new Error('Consumer update authority root or updater revision refused');
}

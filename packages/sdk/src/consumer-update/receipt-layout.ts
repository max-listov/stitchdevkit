import { z } from 'zod';
import { ConsumerReceiptSchema } from '../accountability/schemas.ts';
import { compareSemanticVersions } from '../semantic-version.ts';
import { consumerTooOldRefusal, MINIMUM_CONSUMER_RELEASE } from './owner-protocol.ts';

const ReceiptReleaseSchema = z.looseObject({
  release: z.looseObject({ version: z.string().min(1) }),
});

/** Whether a release is older than the updater reads. */
export function consumerReleaseTooOld(version: string): boolean {
  return compareSemanticVersions(version, MINIMUM_CONSUMER_RELEASE) < 0;
}

/** The receipt of the layout this release reads, or the refusal that names the way up. */
export function parseConsumerReceipt(value: unknown) {
  const parsed = ConsumerReceiptSchema.safeParse(value);
  if (!parsed.success) {
    const declared =
      typeof value === 'object' && value !== null
        ? Reflect.get(value, 'schemaVersion')
        : undefined;
    if (typeof declared === 'number' && declared < 6)
      throw new Error(consumerTooOldRefusal(null));
    throw parsed.error;
  }
  const version = ReceiptReleaseSchema.safeParse(parsed.data);
  if (version.success && consumerReleaseTooOld(version.data.release.version))
    throw new Error(consumerTooOldRefusal(version.data.release.version));
  return parsed.data;
}

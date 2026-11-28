import path from 'node:path';
import { readBoundedRegularFile } from '../bounded-file.ts';
import { isMissing } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import {
  CONSUMER_RECEIPT_PATH,
  type ConsumerReceipt,
  ConsumerReceiptSchema,
} from './schemas.ts';

export const MAX_CONSUMER_RECEIPT_BYTES = 1_048_576;

/** What reading the receipt file of a consumer ended in, before anything judges what it says. */
type ConsumerReceiptFile =
  | { status: 'ok'; value: unknown }
  | { status: 'absent'; cause: unknown }
  | { status: 'unreadable'; cause: unknown };

/** The receipt of a consumer as JSON: absent, unreadable, or a value that may or may not be a receipt. */
export async function readConsumerReceiptFile(
  root: string,
): Promise<ConsumerReceiptFile> {
  try {
    const text = await readBoundedRegularFile(
      path.join(root, CONSUMER_RECEIPT_PATH),
      MAX_CONSUMER_RECEIPT_BYTES,
    );
    return { status: 'ok', value: parseJsonOrNull(text) };
  } catch (cause) {
    return isMissing(cause)
      ? { status: 'absent', cause }
      : { status: 'unreadable', cause };
  }
}

type ConsumerReceiptRead =
  | { status: 'ok'; receipt: ConsumerReceipt }
  | { status: 'invalid' }
  | Exclude<ConsumerReceiptFile, { status: 'ok' }>;

/** The receipt of a consumer in the layout this release writes. */
export async function readConsumerReceipt(root: string): Promise<ConsumerReceiptRead> {
  const file = await readConsumerReceiptFile(root);
  if (file.status !== 'ok') return file;
  const parsed = ConsumerReceiptSchema.safeParse(file.value);
  return parsed.success ? { status: 'ok', receipt: parsed.data } : { status: 'invalid' };
}

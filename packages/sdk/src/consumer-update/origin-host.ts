import path from 'node:path';
import { z } from 'zod';
import { readTextOrNull } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { readOriginReplicaReceipt } from '../release-origin-replica-receipt.ts';
import {
  consumerOriginProfilePath,
  readConsumerOriginProfile,
} from './origin-profile.ts';

/**
 * The host this machine takes its releases from, as its own replica receipt labels it
 * (`<host>:<path>`), or `null` when the machine has no origin profile, no receipt, or a label
 * that names no host. It is a label the operator wrote, not a Wire node id: it tells an operator
 * which machine issues consumer updates, and the Wire node of that machine is for them to pick
 * from `stitchwire nodes`.
 */
export async function readOriginHostLabel(
  input: Parameters<typeof readConsumerOriginProfile>[0] = {},
): Promise<string | null> {
  const profile = await readConsumerOriginProfile(input);
  if (profile.status !== 'installed') return null;
  const receipt = await readOriginReplicaReceipt(profile.profile.originRoot);
  if (receipt.status !== 'ok') return null;
  const separator = receipt.receipt.source.indexOf(':');
  return separator > 0 ? receipt.receipt.source.slice(0, separator) : null;
}

/**
 * The Wire node that issues consumer updates for this machine's origin, as the operator wrote it once in
 * `consumer-origin-issuer.json` beside the origin profile, or `null` when there is no such file: the
 * issuer is then the machine's own node. The origin's host is a label and the fleet has no mapping from a
 * host to a Wire node, so the operator states the node. It is a file of its own, not a field of the origin
 * profile, because every updater reads that profile strictly and one that does not know a field cannot
 * read it at all, including the updater that has to fetch the one that does.
 */
const ConsumerOriginIssuerSchema = z.strictObject({
  schema: z.literal('consumer-origin-issuer/v1'),
  issuerNode: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
});

export const CONSUMER_ORIGIN_ISSUER_FILE = 'consumer-origin-issuer.json';

export async function readOriginIssuerNode(
  input: Parameters<typeof consumerOriginProfilePath>[0] = {},
): Promise<string | null> {
  const file = path.join(
    path.dirname(consumerOriginProfilePath(input)),
    CONSUMER_ORIGIN_ISSUER_FILE,
  );
  const text = await readTextOrNull(file);
  if (text === null) return null;
  const parsed = ConsumerOriginIssuerSchema.safeParse(parseJsonOrNull(text));
  if (!parsed.success)
    throw new Error(
      `consumer-origin-issuer-unreadable: ${file} holds {"schema": "consumer-origin-issuer/v1", "issuerNode": "<wire node id>"}`,
    );
  return parsed.data.issuerNode;
}

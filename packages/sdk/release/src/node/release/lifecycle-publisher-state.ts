import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';

const StateSchema = z.strictObject({
  schema: z.literal('release-lifecycle-publisher/v1'),
  topic: z.string().min(1).max(200),
  bootId: z.uuid(),
  nextSeq: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
  updatedAt: UtcInstantSchema,
});
const STATE_FILE = 'release-lifecycle-publisher.json';
const MAX_STATE_BYTES = 4096;

/** Reserve before dispatch: an unknown delivery is never replayed under the same sequence. */
export async function reserveLifecycleSequence(stateRoot: string, topic: string) {
  const target = path.join(stateRoot, STATE_FILE);
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (isMissing(error)) return null;
    throw error;
  });
  let state = StateSchema.parse({
    schema: 'release-lifecycle-publisher/v1',
    topic,
    bootId: randomUUID(),
    nextSeq: 0,
    updatedAt: new Date().toISOString(),
  });
  if (handle) {
    try {
      if (!(await handle.stat()).isFile())
        throw new Error('Publisher state is not a file');
      const bytes = Buffer.alloc(MAX_STATE_BYTES + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > MAX_STATE_BYTES)
        throw new Error('Publisher state exceeds byte bound');
      const stored = StateSchema.parse(
        JSON.parse(bytes.subarray(0, bytesRead).toString()),
      );
      if (stored.topic === topic) state = stored;
    } finally {
      await handle.close();
    }
  }
  const next = StateSchema.parse({
    ...state,
    nextSeq: state.nextSeq + 1,
    updatedAt: new Date().toISOString(),
  });
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(next)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
  return { bootId: state.bootId, seq: state.nextSeq };
}

const DeliverySchema = z.strictObject({
  schema: z.literal('release-lifecycle-delivery/v1'),
  topic: z.string().min(1).max(200),
  status: z.enum(['delivered', 'refused', 'not-sent', 'unknown']),
  failure: z.string().min(1).max(64).nullable(),
  refusal: z.string().min(1).max(64).nullable(),
  detail: z.string().max(512).nullable(),
  at: UtcInstantSchema,
});
type LifecycleDelivery = z.infer<typeof DeliverySchema>;
const DELIVERY_FILE = 'release-lifecycle-delivery.json';

/**
 * What happened to the last wake-up this node tried to send.
 *
 * The node learns at publish time that the broker will not take its topic, and
 * that answer used to end in one thrown error nobody kept. Meanwhile the plane
 * manifest kept advertising the same topic as episodic delivery, because the
 * only thing it checked was that the adapter's socket existed — so a consumer
 * read the manifest, subscribed, and was denied, while releases on that node
 * were reachable by polling alone. Measured: a renamed node whose publisher
 * sequence had not moved for a day while three releases went out.
 */
export async function recordLifecycleDelivery(
  stateRoot: string,
  delivery: Omit<LifecycleDelivery, 'schema' | 'at'> & { at?: string },
): Promise<void> {
  const value = DeliverySchema.parse({
    schema: 'release-lifecycle-delivery/v1',
    ...delivery,
    at: delivery.at ?? new Date().toISOString(),
  });
  const target = path.join(stateRoot, DELIVERY_FILE);
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value)}\n`, { mode: 0o640 });
}

/** The record, or `null` when this node has not tried to deliver anything yet. */
export async function readLifecycleDelivery(
  stateRoot: string,
): Promise<LifecycleDelivery | null> {
  // tolerates: a delivery record that cannot be opened; it is no refusal evidence, and the transport status is a display that falls back to the socket's own state.
  const handle = await open(
    path.join(stateRoot, DELIVERY_FILE),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    if (!(await handle.stat()).isFile()) return null;
    const bytes = Buffer.alloc(MAX_STATE_BYTES + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_STATE_BYTES) return null;
    const parsed = DeliverySchema.safeParse(
      parseJsonOrNull(bytes.subarray(0, bytesRead).toString()),
    );
    return parsed.success ? parsed.data : null;
  } finally {
    await handle.close();
  }
}

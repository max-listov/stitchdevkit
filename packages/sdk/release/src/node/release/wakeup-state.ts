import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import { opaque } from '../observation/release-identity.ts';
import { recordCursor } from '../observation/release-records.ts';
import { readState } from '../observation/release-state.ts';
import { assertIndexEncodingBounds, boundedIndexBytes } from './index-budget.ts';
import { canonicalIndexRecords } from './index-codec.ts';

const AckSchema = z.strictObject({
  schema: z.literal('node-release-wakeup-ack/v1'),
  topic: z.string().min(1).max(200),
  revision: Sha256HexSchema,
  sequence: z.number().int().nonnegative(),
});
type Ack = z.infer<typeof AckSchema>;
const ACK_FILE = 'wakeup-ack.json';

/** The journal itself is the durable pending slot; no append/queue dual-write window. */
export async function readReleaseWakeupHead(stateRoot: string) {
  const { state } = await readState(stateRoot);
  if (state.sequence === 0) return null;
  const last = state.records.at(-1);
  await assertIndexEncodingBounds({ sequence: state.sequence, records: state.records });
  return {
    // Include retained records: recovery can replace a control without moving its cursor.
    revision: sha256Hex(
      boundedIndexBytes(
        `{"records":${await canonicalIndexRecords(state.records)},"sequence":${state.sequence}}`,
      ),
    ),
    cursor: last ? recordCursor(last) : opaque('nro1', { sequence: 0, empty: true }),
    sequence: state.sequence,
  };
}

export async function readReleaseWakeupAck(stateRoot: string): Promise<Ack | null> {
  const handle = await open(
    path.join(stateRoot, ACK_FILE),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    if (!(await handle.stat()).isFile())
      throw new Error('Release wakeup ack is not a file');
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) throw new Error('Release wakeup ack exceeds byte bound');
    return AckSchema.parse(JSON.parse(bytes.subarray(0, bytesRead).toString()));
  } finally {
    await handle.close();
  }
}

/** Persist only the head acknowledged by the broker, never a subsequently appended head. */
export async function acknowledgeReleaseWakeup(
  stateRoot: string,
  input: Omit<Ack, 'schema'>,
): Promise<void> {
  const ack = AckSchema.parse({ schema: 'node-release-wakeup-ack/v1', ...input });
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  await writeFileAtomic(path.join(stateRoot, ACK_FILE), `${JSON.stringify(ack)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

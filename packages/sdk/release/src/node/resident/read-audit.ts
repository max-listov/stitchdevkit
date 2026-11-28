import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { ResidentNodeReadAuditRecordSchema } from './node-read-contract.ts';

export const ResidentAuditLookupInputSchema = z.strictObject({ requestId: z.uuid() });
export const ResidentAuditLookupSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('found'),
    record: ResidentNodeReadAuditRecordSchema,
  }),
  z.strictObject({
    status: z.enum(['not-found', 'forbidden', 'unavailable', 'too-large']),
  }),
]);
const MAX_FILE_BYTES = 17 * 1_048_576;

/** Local owner-only access; never registered as a Wire operation. Two bounded generations. */
export async function readResidentAudit(input: {
  requestId: string;
  auditFile?: string;
  uid?: number;
}): Promise<z.infer<typeof ResidentAuditLookupSchema>> {
  z.uuid().parse(input.requestId);
  const auditFile =
    input.auditFile ??
    path.join((await readHostAppsProfile({})).stateRoot, 'resident-read', 'audit.jsonl');
  const uid = input.uid ?? process.getuid?.();
  if (uid === undefined) return { status: 'forbidden' };
  for (const file of [auditFile, `${auditFile}.1`]) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
      (error: unknown) => {
        if (isMissing(error)) return null;
        return 'unavailable';
      },
    );
    if (handle === 'unavailable') return { status: 'unavailable' };
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (uid !== 0 && uid !== stat.uid) return { status: 'forbidden' };
      if (!stat.isFile()) return { status: 'unavailable' };
      if (stat.size > MAX_FILE_BYTES) return { status: 'too-large' };
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      for (const line of buffer
        .subarray(0, bytesRead)
        .toString('utf8')
        .split('\n')
        .toReversed()) {
        if (!line) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const parsed = ResidentNodeReadAuditRecordSchema.safeParse(raw);
        if (
          parsed.success &&
          parsed.data.requestId === input.requestId &&
          parsed.data.status !== 'replayed'
        ) {
          return { status: 'found', record: parsed.data };
        }
      }
    } finally {
      await handle.close();
    }
  }
  return { status: 'not-found' };
}

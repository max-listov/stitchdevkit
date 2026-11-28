import { z } from 'zod';
import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from './node-read-limits.ts';

export const ResponseBaseSchema = z.object({
  schema: z.literal('resident-node-read-response/v1'),
  requestId: z.uuid(),
});

export const HostAppsSnapshotResponseBaseSchema = ResponseBaseSchema.extend({
  status: z.literal('ok'),
  operation: z.literal('host-apps-snapshot'),
}).strict();

const GzipSnapshotSchema = z.literal('host-apps-snapshot-gzip/v1');

export const HostAppsGzipSnapshotResponseSchema =
  HostAppsSnapshotResponseBaseSchema.extend({
    result: z.strictObject({
      schema: GzipSnapshotSchema,
      base64: z.base64().min(4).max(MAX_RESIDENT_NODE_READ_RESPONSE_BYTES),
    }),
  });
export type HostAppsGzipSnapshotResponse = z.infer<
  typeof HostAppsGzipSnapshotResponseSchema
>;

export const HostAppsGzipEnvelopeMarkerSchema = HostAppsSnapshotResponseBaseSchema.extend(
  {
    result: z.looseObject({ schema: GzipSnapshotSchema }),
  },
).loose();

import { z } from 'zod';
import { HostAppsConditionalReadBaseSchema } from '../../host-apps/conditional-read.ts';
import {
  HOST_APPS_SNAPSHOT_V3,
  HostAppsSnapshotV2Schema,
  hostAppsSnapshotV2,
  liftHostAppsSnapshotV2,
} from '../../host-apps/snapshot-v2.ts';
import type { HostAppsSnapshotResponse } from './node-read-contract.ts';
import type { HostAppsSnapshotReadRequest } from './node-read-request.ts';
import { HostAppsSnapshotResponseBaseSchema } from './node-read-response-envelope.ts';

/**
 * The snapshot answer in the version its reader parses (`snapshotSchema` of the request), until
 * `HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE`: a reader that names `v3` reads it, any other reads `v2`.
 */
export const HostAppsSnapshotV2ResponseSchema = HostAppsSnapshotResponseBaseSchema.extend(
  {
    result: z.union([
      HostAppsSnapshotV2Schema,
      z.discriminatedUnion('status', [
        HostAppsConditionalReadBaseSchema.extend({
          status: z.literal('full'),
          snapshot: HostAppsSnapshotV2Schema,
        }).strict(),
        HostAppsConditionalReadBaseSchema.extend({
          status: z.literal('unchanged'),
        }).strict(),
      ]),
    ]),
  },
);
export type HostAppsSnapshotV2Response = z.infer<typeof HostAppsSnapshotV2ResponseSchema>;

export function snapshotResponseForReader(
  response: HostAppsSnapshotResponse,
  request: Pick<HostAppsSnapshotReadRequest, 'snapshotSchema'>,
): HostAppsSnapshotResponse | HostAppsSnapshotV2Response {
  if (request.snapshotSchema === HOST_APPS_SNAPSHOT_V3) return response;
  const { result } = response;
  if (result.schema === HOST_APPS_SNAPSHOT_V3)
    return { ...response, result: hostAppsSnapshotV2(result) };
  if (result.status === 'unchanged') return { ...response, result };
  return {
    ...response,
    result: { ...result, snapshot: hostAppsSnapshotV2(result.snapshot) },
  };
}

/**
 * What a node of an older DevKit answered, read as `v3`: such a node refused `snapshotSchema` and
 * was asked without it (`requestHostAppsSnapshot`). Anything else passes unchanged.
 */
export function liftHostAppsSnapshotResponse(raw: unknown): unknown {
  const parsed = HostAppsSnapshotV2ResponseSchema.safeParse(raw);
  if (!parsed.success) return raw;
  const { result } = parsed.data;
  if (result.schema === 'host-apps-snapshot/v2')
    return { ...parsed.data, result: liftHostAppsSnapshotV2(result) };
  if (result.status === 'unchanged') return parsed.data;
  return {
    ...parsed.data,
    result: { ...result, snapshot: liftHostAppsSnapshotV2(result.snapshot) },
  };
}

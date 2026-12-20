import { z } from 'zod';
import { HostAppsConditionalReadBaseSchema } from '../../host-apps/conditional-read.ts';
import {
  HOST_APPS_SNAPSHOT_V3,
  HOST_APPS_SNAPSHOT_V4,
  HostAppsSnapshotV2Schema,
  HostAppsSnapshotV3Schema,
  hostAppsSnapshotV2,
  hostAppsSnapshotV3,
  liftHostAppsSnapshotV2,
  liftHostAppsSnapshotV3,
} from '../../host-apps/snapshot-v2.ts';
import type { HostAppsSnapshotResponse } from './node-read-contract.ts';
import type { HostAppsSnapshotReadRequest } from './node-read-request.ts';
import { HostAppsSnapshotResponseBaseSchema } from './node-read-response-envelope.ts';

/**
 * The snapshot answer in the version its reader parses (`snapshotSchema` of the request):
 * `v4` when requested, `v3` when requested by a pre-v4 reader, and `v2` otherwise until
 * `HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE`.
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

export const HostAppsSnapshotV3ResponseSchema = HostAppsSnapshotResponseBaseSchema.extend(
  {
    result: z.union([
      HostAppsSnapshotV3Schema,
      z.discriminatedUnion('status', [
        HostAppsConditionalReadBaseSchema.extend({
          status: z.literal('full'),
          snapshot: HostAppsSnapshotV3Schema,
        }).strict(),
        HostAppsConditionalReadBaseSchema.extend({
          status: z.literal('unchanged'),
        }).strict(),
      ]),
    ]),
  },
);
export type HostAppsSnapshotV3Response = z.infer<typeof HostAppsSnapshotV3ResponseSchema>;

export function snapshotResponseForReader(
  response: HostAppsSnapshotResponse,
  request: Pick<HostAppsSnapshotReadRequest, 'snapshotSchema'>,
): HostAppsSnapshotResponse | HostAppsSnapshotV3Response | HostAppsSnapshotV2Response {
  if (request.snapshotSchema === HOST_APPS_SNAPSHOT_V4) return response;
  const { result } = response;
  if (request.snapshotSchema === HOST_APPS_SNAPSHOT_V3) {
    if (result.schema === HOST_APPS_SNAPSHOT_V4)
      return { ...response, result: hostAppsSnapshotV3(result) };
    if (result.status === 'unchanged') return { ...response, result };
    return {
      ...response,
      result: { ...result, snapshot: hostAppsSnapshotV3(result.snapshot) },
    };
  }
  if (result.schema === HOST_APPS_SNAPSHOT_V4)
    return { ...response, result: hostAppsSnapshotV2(result) };
  if (result.status === 'unchanged') return { ...response, result };
  return {
    ...response,
    result: { ...result, snapshot: hostAppsSnapshotV2(result.snapshot) },
  };
}

/**
 * What a node of an older DevKit answered (`v3` or `v2`), read as `v4`: such a node refused
 * newer `snapshotSchema` values and was asked with an older version (`requestHostAppsSnapshot`).
 * Anything else passes unchanged.
 */
export function liftHostAppsSnapshotResponse(raw: unknown): unknown {
  const parsedV3 = HostAppsSnapshotV3ResponseSchema.safeParse(raw);
  if (parsedV3.success) {
    const { result } = parsedV3.data;
    if (result.schema === HOST_APPS_SNAPSHOT_V3)
      return { ...parsedV3.data, result: liftHostAppsSnapshotV3(result) };
    if (result.status === 'unchanged') return parsedV3.data;
    return {
      ...parsedV3.data,
      result: { ...result, snapshot: liftHostAppsSnapshotV3(result.snapshot) },
    };
  }
  const parsedV2 = HostAppsSnapshotV2ResponseSchema.safeParse(raw);
  if (!parsedV2.success) return raw;
  const { result } = parsedV2.data;
  if (result.schema === 'host-apps-snapshot/v2')
    return { ...parsedV2.data, result: liftHostAppsSnapshotV2(result) };
  if (result.status === 'unchanged') return parsedV2.data;
  return {
    ...parsedV2.data,
    result: { ...result, snapshot: liftHostAppsSnapshotV2(result.snapshot) },
  };
}

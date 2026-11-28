import {
  type ResidentNodeReadRequest,
  ResidentNodeReadRequestSchema,
} from './node-read-request.ts';
import {
  refusesHostAppsSnapshotGzip,
  requestHostAppsSnapshotGzip,
} from './node-read-snapshot-encoding.ts';
import { readResidentSocketFrame } from './socket-frame.ts';

export function readResidentNodeFrame(
  request: ResidentNodeReadRequest,
  input: Parameters<typeof readResidentSocketFrame>[1] = {},
): Promise<unknown> {
  return requestHostAppsSnapshotGzip(
    ResidentNodeReadRequestSchema.parse(request),
    (wireRequest) => readResidentSocketFrame(wireRequest, input),
    refusesHostAppsSnapshotGzip,
  );
}

import { hostAppsStateRevision } from '../../host-apps/conditional-read.ts';
import type { HostAppsSnapshot } from '../../host-apps/contract.ts';
import { NODE_OBSERVATION_MAX_RESPONSE_BYTES } from '../observation/policy.ts';
import type {
  HostAppsSnapshotResponse,
  ResidentNodeReadWireResponse,
} from './node-read-contract.ts';
import { UNIX_READ_PAYLOAD_BYTES } from './node-read-limits.ts';
import type { HostAppsSnapshotReadRequest } from './node-read-request.ts';
import type { HostAppsGzipSnapshotResponse } from './node-read-response-envelope.ts';
import { gzipHostAppsSnapshot } from './node-read-snapshot-encoding.ts';

export function measureReadResponse(response: ResidentNodeReadWireResponse) {
  return { response, bytes: Buffer.byteLength(JSON.stringify(response)) };
}

type MeasuredReadResponse = ReturnType<typeof measureReadResponse>;
export type ResidentReadTransport = 'unix' | 'observation';
export type ResidentReadReplies = {
  local: MeasuredReadResponse;
  observation?: MeasuredReadResponse;
};

export function readReplyForTransport(
  replies: ResidentReadReplies,
  transport: ResidentReadTransport,
) {
  return (
    transport === 'observation' ? (replies.observation ?? replies.local) : replies.local
  ).response;
}

export function readReplyReplayBytes({
  local,
  observation,
}: ResidentReadReplies): number {
  return (
    local.bytes + 1 + (observation && observation !== local ? observation.bytes + 1 : 0)
  );
}

type SnapshotReplyContext = {
  request: HostAppsSnapshotReadRequest;
  generation: string;
  caller: string | null;
};

export async function fitHostAppsSnapshotResponse(
  response: HostAppsSnapshotResponse,
  input: SnapshotReplyContext,
  oversized: () => MeasuredReadResponse,
): Promise<ResidentReadReplies> {
  const full = measureReadResponse(response);
  if (full.bytes <= NODE_OBSERVATION_MAX_RESPONSE_BYTES) return { local: full };
  const bounded = await compactHostAppsSnapshotResponse(response, input);
  const compact = bounded ? measureReadResponse(bounded) : null;
  const refusal = oversized();
  // The two transports replay one observation in frames that fit their respective limits.
  const fit = (budget: number) => {
    if (full.bytes <= budget) return full;
    return compact && compact.bytes <= budget ? compact : refusal;
  };
  return {
    local: fit(UNIX_READ_PAYLOAD_BYTES),
    observation: fit(NODE_OBSERVATION_MAX_RESPONSE_BYTES),
  };
}

async function compactHostAppsSnapshotResponse(
  response: HostAppsSnapshotResponse,
  input: SnapshotReplyContext,
): Promise<HostAppsSnapshotResponse | HostAppsGzipSnapshotResponse | null> {
  const { result } = response;
  if (input.request.acceptGzip) {
    const encoded = await gzipHostAppsSnapshot(result);
    return encoded ? { ...response, result: encoded } : null;
  }

  // An older reader keeps the same capacity for its original row fields.
  if (result.schema === 'host-apps-conditional-read/v1' && result.status === 'unchanged')
    return null;
  const snapshot = result.schema === 'host-apps-snapshot/v2' ? result : result.snapshot;
  if (!snapshot.rows.some((row) => row.presentation !== undefined)) return null;
  const legacy: HostAppsSnapshot = {
    ...snapshot,
    rows: snapshot.rows.map(({ presentation: _presentation, ...row }) => row),
  };
  if (result.schema === 'host-apps-snapshot/v2') return { ...response, result: legacy };
  const revision = hostAppsStateRevision({
    generation: input.generation,
    caller: input.caller,
    snapshot: legacy,
  });
  return {
    ...response,
    result:
      input.request.knownRevision === revision
        ? {
            schema: result.schema,
            status: 'unchanged',
            revision,
            observedAt: result.observedAt,
          }
        : { ...result, revision, snapshot: legacy },
  };
}

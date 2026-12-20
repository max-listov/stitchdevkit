import { hostAppsStateRevision } from '../../host-apps/conditional-read.ts';
import type { HostAppsSnapshot } from '../../host-apps/contract.ts';
import { HOST_APPS_SNAPSHOT_V4 } from '../../host-apps/snapshot-v2.ts';
import { NODE_OBSERVATION_MAX_RESPONSE_BYTES } from '../observation/policy.ts';
import type { NodeSnapshotWriter } from '../snapshot/contract.ts';
import type {
  HostAppsSnapshotResponse,
  ResidentNodeReadWireResponse,
} from './node-read-contract.ts';
import { UNIX_READ_PAYLOAD_BYTES } from './node-read-limits.ts';
import type {
  HostAppsSnapshotReadRequest,
  NodeSnapshotReadRequest,
} from './node-read-request.ts';
import type { HostAppsGzipSnapshotResponse } from './node-read-response-envelope.ts';
import { gzipHostAppsSnapshot, gzipNodeSnapshot } from './node-read-snapshot-encoding.ts';
import {
  type HostAppsSnapshotV2Response,
  type HostAppsSnapshotV3Response,
  snapshotResponseForReader,
} from './node-read-snapshot-version.ts';

type MeasuredReadResponse = {
  response: ResidentNodeReadWireResponse;
  bytes: number;
};

export function measureReadResponse(
  response: ResidentNodeReadWireResponse,
): MeasuredReadResponse {
  return { response, bytes: Buffer.byteLength(JSON.stringify(response)) };
}

export type ResidentReadTransport = 'unix' | 'observation';
export type ResidentReadReplies = {
  local: MeasuredReadResponse;
  observation?: MeasuredReadResponse;
};

export function readReplyForTransport(
  replies: ResidentReadReplies,
  transport: ResidentReadTransport,
): ResidentNodeReadWireResponse {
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

export async function fitNodeSnapshotResponse(
  response: {
    schema: 'resident-node-read-response/v1';
    requestId: string;
    status: 'ok';
    operation: 'node-snapshot-read';
    result: NodeSnapshotWriter;
  },
  request: NodeSnapshotReadRequest,
  oversized: () => MeasuredReadResponse,
): Promise<ResidentReadReplies> {
  if (request.acceptGzip) {
    const encoded = await gzipNodeSnapshot(response.result);
    if (encoded !== null) {
      const compressed = measureReadResponse({ ...response, result: encoded });
      if (
        compressed.bytes <= UNIX_READ_PAYLOAD_BYTES &&
        compressed.bytes <= NODE_OBSERVATION_MAX_RESPONSE_BYTES
      ) {
        return { local: compressed, observation: compressed };
      }
      const full = measureReadResponse(response);
      const fitCompressed = (budget: number) =>
        compressed.bytes <= budget
          ? compressed
          : full.bytes <= budget
            ? full
            : oversized();
      return {
        local: fitCompressed(UNIX_READ_PAYLOAD_BYTES),
        observation: fitCompressed(NODE_OBSERVATION_MAX_RESPONSE_BYTES),
      };
    }
  }
  const full = measureReadResponse(response);
  const refusal = oversized();
  return {
    local: full.bytes <= UNIX_READ_PAYLOAD_BYTES ? full : refusal,
    observation: full.bytes <= NODE_OBSERVATION_MAX_RESPONSE_BYTES ? full : refusal,
  };
}

export async function fitHostAppsSnapshotResponse(
  response: HostAppsSnapshotResponse,
  input: SnapshotReplyContext,
  oversized: () => MeasuredReadResponse,
): Promise<ResidentReadReplies> {
  const full = measureReadResponse(snapshotResponseForReader(response, input.request));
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

/** The compact answer, in the version its reader parses. */
async function compactHostAppsSnapshotResponse(
  response: HostAppsSnapshotResponse,
  input: SnapshotReplyContext,
): Promise<
  | HostAppsSnapshotResponse
  | HostAppsSnapshotV3Response
  | HostAppsSnapshotV2Response
  | HostAppsGzipSnapshotResponse
  | null
> {
  if (input.request.acceptGzip) {
    const encoded = await gzipHostAppsSnapshot(
      snapshotResponseForReader(response, input.request).result,
    );
    return encoded ? { ...response, result: encoded } : null;
  }
  const bounded = withoutPresentation(response, input);
  return bounded ? snapshotResponseForReader(bounded, input.request) : null;
}

function withoutPresentation(
  response: HostAppsSnapshotResponse,
  input: SnapshotReplyContext,
): HostAppsSnapshotResponse | null {
  const { result } = response;

  // An older reader keeps the same capacity for its original row fields.
  if (result.schema === 'host-apps-conditional-read/v1' && result.status === 'unchanged')
    return null;
  const snapshot = result.schema === HOST_APPS_SNAPSHOT_V4 ? result : result.snapshot;
  if (!snapshot.rows.some((row) => row.presentation !== undefined)) return null;
  const legacy: HostAppsSnapshot = {
    ...snapshot,
    rows: snapshot.rows.map(({ presentation: _presentation, ...row }) => row),
  };
  if (result.schema === HOST_APPS_SNAPSHOT_V4) return { ...response, result: legacy };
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

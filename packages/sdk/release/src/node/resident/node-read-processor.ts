import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../../../../src/index.ts';
import {
  HostAppsConditionalReadResultSchema,
  hostAppsStateRevision,
} from '../../host-apps/conditional-read.ts';
import { HostAppsSnapshotSchema } from '../../host-apps/contract.ts';
import { HOST_APPS_PRESENTATION_ASSET_READ } from '../../host-apps/presentation-contract.ts';
import { NODE_EVENTS_READ } from '../events/contract.ts';
import { NODE_TARGET_LOG_READ } from '../logs/contract.ts';
import {
  NodePlaneConditionalReadResultSchema,
  NodePlaneReadResultSchema,
  nodePlaneRevision,
} from '../read/plane-read.ts';
import { NODE_SNAPSHOT_READ } from '../snapshot/contract.ts';
import {
  MAX_RESIDENT_NODE_READ_REPLAY_BYTES,
  MAX_RESIDENT_NODE_READ_REPLAY_RESPONSES,
  RESIDENT_NODE_READ_REPLAY_TTL_MS,
  type ResidentNodeReadAuditRecord,
  ResidentNodeReadAuditRecordSchema,
  type ResidentNodeReadMetrics,
  ResidentNodeReadMetricsSchema,
  type ResidentNodeReadResponse,
  ResidentNodeReadResponseSchema,
  type ResidentNodeReadWireResponse,
} from './node-read-contract.ts';
import {
  dispatchResidentNodeRead,
  type ResidentNodeReadDispatch,
} from './node-read-dispatch.ts';
import { UNIX_READ_PAYLOAD_BYTES } from './node-read-limits.ts';
import {
  parseResidentNodeReadEnvelope,
  type ResidentNodeReadRequest,
} from './node-read-request.ts';
import {
  fitHostAppsSnapshotResponse,
  fitNodeSnapshotResponse,
  measureReadResponse,
  type ResidentReadReplies,
  type ResidentReadTransport,
  readReplyForTransport,
  readReplyReplayBytes,
} from './node-read-snapshot-response.ts';
import type { UnixPeerCredentials } from './peer-credentials.ts';
import {
  type ResidentReadDiagnostic,
  residentReadDiagnostic,
} from './read-diagnostic.ts';

const MAX_CONCURRENT_REQUESTS = 8;
/** Dedicated pool for long-polling reads (`waitMs > 0`); excess callers get `waitMs: 0` immediately. */
export const MAX_WAITING_READ_REQUESTS = 4;

export interface ResidentNodeReadMeta {
  readonly peerCredentials?: UnixPeerCredentials | null;
}

type ResidentNodeReadProcessor = ((
  caller: string | null,
  raw: unknown,
  transport?: ResidentReadTransport,
  meta?: ResidentNodeReadMeta,
) => Promise<ResidentNodeReadWireResponse>) & {
  metrics: () => ResidentNodeReadMetrics;
};

export function errorResponse(
  requestId: string,
  status: 'refused' | 'unavailable',
  reason:
    | 'invalid-request'
    | 'unsupported-operation'
    | 'request-id-conflict'
    | 'request-oversized'
    | 'overloaded'
    | 'operation-failed'
    | 'response-oversized',
): ResidentNodeReadResponse {
  return ResidentNodeReadResponseSchema.parse({
    schema: 'resident-node-read-response/v1',
    requestId,
    status,
    reason,
  });
}

/** The read can coalesce across request IDs, baseline revisions and response encodings. */
function residentNodeReadSemanticDigest(request: ResidentNodeReadRequest): string {
  const { requestId: _requestId, ...semantic } = request;
  if ('knownRevision' in semantic) delete semantic.knownRevision;
  if ('acceptGzip' in semantic) delete semantic.acceptGzip;
  return canonicalDigest(semantic);
}

function isLongPollingRequest(request: ResidentNodeReadRequest): boolean {
  return (
    (request.operation === NODE_EVENTS_READ ||
      request.operation === NODE_TARGET_LOG_READ) &&
    request.waitMs > 0
  );
}

function attachIgnoredFields(result: unknown, ignoredFields: readonly string[]): unknown {
  if (
    ignoredFields.length === 0 ||
    typeof result !== 'object' ||
    result === null ||
    Array.isArray(result)
  ) {
    return result;
  }
  return { ...result, ignoredFields: [...ignoredFields] };
}

type ReadOutcome = ResidentReadReplies & {
  diagnostic?: ResidentReadDiagnostic;
};

interface ReplayEntry {
  digest: string;
  outcome: ReadOutcome;
  bytes: number;
  expiresAt: number;
}

function expireReplayEntries(
  responses: Map<string, ReplayEntry>,
  admittedAt: number,
): { freedBytes: number; evicted: number } {
  let freedBytes = 0;
  let evicted = 0;
  for (const [requestId, cached] of responses) {
    if (cached.expiresAt > admittedAt) continue;
    responses.delete(requestId);
    freedBytes += cached.bytes;
    evicted += 1;
  }
  return { freedBytes, evicted };
}

function storeReplayEntry(
  responses: Map<string, ReplayEntry>,
  requestId: string,
  entry: ReplayEntry,
  currentReplayBytes: number,
): { replayBytes: number; evicted: number } {
  responses.set(requestId, entry);
  let replayBytes = currentReplayBytes + entry.bytes;
  let evicted = 0;
  while (
    responses.size > MAX_RESIDENT_NODE_READ_REPLAY_RESPONSES ||
    replayBytes > MAX_RESIDENT_NODE_READ_REPLAY_BYTES
  ) {
    const oldest = responses.entries().next().value;
    if (!oldest) break;
    responses.delete(oldest[0]);
    replayBytes -= oldest[1].bytes;
    evicted += 1;
  }
  return { replayBytes, evicted };
}

function decorateConditionalResult(input: {
  request: ResidentNodeReadRequest;
  rawResult: unknown;
  ignoredFields: readonly string[];
  generation: string;
  caller: string | null;
  observedAt: string;
}): unknown {
  const { request, rawResult, ignoredFields, generation, caller, observedAt } = input;
  if (request.operation === 'node-plane-read' && 'knownRevision' in request) {
    const plane = NodePlaneReadResultSchema.parse(rawResult);
    const revision = nodePlaneRevision({ generation, caller, plane });
    return NodePlaneConditionalReadResultSchema.parse({
      schema: 'node-plane-conditional-read/v1',
      status: request.knownRevision === revision ? 'unchanged' : 'full',
      revision,
      observedAt,
      ...(request.knownRevision === revision ? {} : { plane }),
    });
  }
  if (request.operation === 'host-apps-snapshot' && 'knownRevision' in request) {
    const snapshot = HostAppsSnapshotSchema.parse(rawResult);
    const revision = hostAppsStateRevision({ generation, caller, snapshot });
    return HostAppsConditionalReadResultSchema.parse({
      schema: 'host-apps-conditional-read/v1',
      status: request.knownRevision === revision ? 'unchanged' : 'full',
      revision,
      observedAt,
      ...(request.knownRevision === revision ? {} : { snapshot }),
    });
  }
  return attachIgnoredFields(rawResult, ignoredFields);
}

export function createResidentNodeReadProcessor(
  input: ResidentNodeReadDispatch & {
    now?: () => Date;
    audit?: (record: ResidentNodeReadAuditRecord) => Promise<void>;
  },
): ResidentNodeReadProcessor {
  const responses = new Map<string, ReplayEntry>();
  const pending = new Map<string, { digest: string; outcome: Promise<ReadOutcome> }>();
  const inFlight = new Map<string, Promise<unknown>>();
  let replayBytes = 0;
  let active = 0;
  let waiting = 0;
  let requests = 0;
  let executions = 0;
  let replayHits = 0;
  let singleflightHits = 0;
  let evictions = 0;
  let overloads = 0;
  let auditTail = Promise.resolve();
  const generation = randomUUID();
  const observedAt = () => (input.now ?? (() => new Date()))().toISOString();

  const record = (
    response: ResidentNodeReadWireResponse,
    operation: ResidentNodeReadAuditRecord['operation'],
    status: ResidentNodeReadAuditRecord['status'],
    caller: string | null,
    startedAt: number,
    diagnostic?: ResidentReadDiagnostic,
    callerUid?: number | null,
  ) => {
    const value = ResidentNodeReadAuditRecordSchema.parse({
      schema: 'resident-node-read-audit/v1',
      requestId: response.requestId,
      operation,
      status,
      caller,
      ...(callerUid !== undefined ? { callerUid } : {}),
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      recordedAt: observedAt(),
      ...(diagnostic ? { diagnostic } : {}),
    });
    auditTail = auditTail
      .then(() => input.audit?.(value))
      .catch(() => {
        process.stderr.write('resident-read-audit-write-failed\n');
      });
    return auditTail.then(() => response);
  };

  const read = async (
    request: ResidentNodeReadRequest,
    digest: string,
    caller: string | null,
    admittedAt: number,
    ignoredFields: readonly string[],
  ): Promise<ReadOutcome> => {
    let outcome: ReadOutcome;
    try {
      const bypassCoalescing =
        request.operation === HOST_APPS_PRESENTATION_ASSET_READ ||
        request.operation === NODE_EVENTS_READ ||
        request.operation === NODE_TARGET_LOG_READ;
      const operationKey = bypassCoalescing
        ? digest
        : residentNodeReadSemanticDigest(request);
      let operation = inFlight.get(operationKey);
      if (!operation) {
        executions += 1;
        operation = dispatchResidentNodeRead(request, input);
        inFlight.set(operationKey, operation);
        void operation.then(
          () => inFlight.delete(operationKey),
          () => inFlight.delete(operationKey),
        );
      } else {
        singleflightHits += 1;
      }
      const rawResult = await operation;
      const result = decorateConditionalResult({
        request,
        rawResult,
        ignoredFields,
        generation,
        caller,
        observedAt: observedAt(),
      });
      const response = ResidentNodeReadResponseSchema.parse({
        schema: 'resident-node-read-response/v1',
        requestId: request.requestId,
        status: 'ok',
        operation: request.operation,
        result,
      });
      const oversized = () =>
        measureReadResponse(
          errorResponse(request.requestId, 'unavailable', 'response-oversized'),
        );
      if (
        request.operation === 'host-apps-snapshot' &&
        response.status === 'ok' &&
        response.operation === request.operation
      ) {
        outcome = await fitHostAppsSnapshotResponse(
          response,
          { request, generation, caller },
          oversized,
        );
      } else if (
        request.operation === NODE_SNAPSHOT_READ &&
        response.status === 'ok' &&
        response.operation === NODE_SNAPSHOT_READ
      ) {
        outcome = await fitNodeSnapshotResponse(response, request, oversized);
      } else {
        const full = measureReadResponse(response);
        outcome = { local: full.bytes <= UNIX_READ_PAYLOAD_BYTES ? full : oversized() };
      }
    } catch (error) {
      outcome = {
        local: measureReadResponse(
          errorResponse(request.requestId, 'unavailable', 'operation-failed'),
        ),
        diagnostic: residentReadDiagnostic(error),
      };
    }
    const stored = storeReplayEntry(
      responses,
      request.requestId,
      {
        digest,
        outcome,
        bytes: readReplyReplayBytes(outcome),
        expiresAt: admittedAt + RESIDENT_NODE_READ_REPLAY_TTL_MS,
      },
      replayBytes,
    );
    replayBytes = stored.replayBytes;
    evictions += stored.evicted;
    return outcome;
  };

  const processRequest: ResidentNodeReadProcessor = async (
    caller,
    raw,
    transport,
    meta,
  ) => {
    const resolvedTransport = transport ?? 'unix';
    requests += 1;
    const startedAt = performance.now();
    const callerUid =
      meta?.peerCredentials !== undefined
        ? (meta.peerCredentials?.uid ?? null)
        : undefined;
    const envelope = parseResidentNodeReadEnvelope(raw);
    if (envelope.status === 'unsupported-operation') {
      return record(
        errorResponse(envelope.requestId, 'refused', 'unsupported-operation'),
        'unsupported',
        'refused',
        caller,
        startedAt,
        undefined,
        callerUid,
      );
    }
    if (envelope.status === 'invalid-request') {
      return record(
        errorResponse(envelope.requestId, 'refused', 'invalid-request'),
        'invalid',
        'refused',
        caller,
        startedAt,
        undefined,
        callerUid,
      );
    }
    let request = envelope.request;
    const ignoredFields = envelope.ignoredFields;
    const admittedAt = Date.now();
    const expired = expireReplayEntries(responses, admittedAt);
    replayBytes -= expired.freedBytes;
    evictions += expired.evicted;
    const { requestId, operation } = request;
    const digest = canonicalDigest({ request, ignoredFields });
    const cached = responses.get(requestId);
    const reservation = pending.get(requestId);
    const previous = cached ?? reservation;
    if (previous && previous.digest !== digest)
      return record(
        errorResponse(requestId, 'refused', 'request-id-conflict'),
        operation,
        'refused',
        caller,
        startedAt,
        undefined,
        callerUid,
      );
    if (cached) {
      replayHits += 1;
      return record(
        readReplyForTransport(cached.outcome, resolvedTransport),
        operation,
        'replayed',
        caller,
        startedAt,
        undefined,
        callerUid,
      );
    }

    // Separate pool for long-polling requests so waiters never starve unary snapshot reads.
    let usesWaiterSlot = false;
    if (isLongPollingRequest(request)) {
      if (waiting < MAX_WAITING_READ_REQUESTS) {
        usesWaiterSlot = true;
        waiting += 1;
      } else if (request.operation === NODE_EVENTS_READ) {
        request = { ...request, waitMs: 0 };
      } else if (request.operation === NODE_TARGET_LOG_READ) {
        request = { ...request, waitMs: 0 };
      }
    }

    if (!usesWaiterSlot) {
      if (active >= MAX_CONCURRENT_REQUESTS) {
        overloads += 1;
        return record(
          errorResponse(requestId, 'unavailable', 'overloaded'),
          operation,
          'unavailable',
          caller,
          startedAt,
          undefined,
          callerUid,
        );
      }
      active += 1;
    }

    const releaseSlot = () => {
      if (usesWaiterSlot) waiting -= 1;
      else active -= 1;
    };

    if (reservation) {
      replayHits += 1;
      try {
        const outcome = await reservation.outcome;
        return record(
          readReplyForTransport(outcome, resolvedTransport),
          operation,
          'replayed',
          caller,
          startedAt,
          undefined,
          callerUid,
        );
      } finally {
        releaseSlot();
      }
    }
    const outcome = Promise.resolve()
      .then(() => read(request, digest, caller, admittedAt, ignoredFields))
      .finally(() => {
        releaseSlot();
        pending.delete(requestId);
      });
    pending.set(requestId, { digest, outcome });
    const answered = await outcome;
    const response = readReplyForTransport(answered, resolvedTransport);
    return record(
      response,
      operation,
      response.status,
      caller,
      startedAt,
      answered.diagnostic,
      callerUid,
    );
  };
  processRequest.metrics = () =>
    ResidentNodeReadMetricsSchema.parse({
      schema: 'resident-node-read-metrics/v1',
      requests,
      executions,
      replayHits,
      singleflightHits,
      evictions,
      overloads,
      activeRequests: active,
      inFlightOperations: Math.min(inFlight.size, MAX_CONCURRENT_REQUESTS),
      retainedResponses: responses.size,
      retainedBytes: replayBytes,
    });
  return processRequest;
}

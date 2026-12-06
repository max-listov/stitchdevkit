import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalDigest } from '../../../../src/index.ts';
import {
  HostAppsConditionalReadResultSchema,
  hostAppsStateRevision,
} from '../../host-apps/conditional-read.ts';
import { HostAppsSnapshotSchema } from '../../host-apps/contract.ts';
import {
  HOST_APPS_PRESENTATION_ASSET_READ,
  type HostAppPresentationAssetRead,
} from '../../host-apps/presentation-contract.ts';
import { validatePendingCatalog } from '../../read-only/catalog-reader-compatibility.ts';
import { NODE_DEV_STANDS_READ } from '../dev-stands/contract.ts';
import type { NodeTargetsReadInput } from '../read/identity-lineage-contract.ts';
import {
  NodePlaneConditionalReadResultSchema,
  NodePlaneReadResultSchema,
  nodePlaneRevision,
} from '../read/plane-read.ts';
import type {
  NodeReleaseLiveLogReadInput,
  NodeReleaseLogReadInput,
  NodeReleaseReceiptReadInput,
} from '../read/read-inputs.ts';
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
import { UNIX_READ_PAYLOAD_BYTES } from './node-read-limits.ts';
import {
  type ResidentNodeReadRequest,
  ResidentNodeReadRequestSchema,
} from './node-read-request.ts';
import {
  fitHostAppsSnapshotResponse,
  measureReadResponse,
  type ResidentReadReplies,
  type ResidentReadTransport,
  readReplyForTransport,
  readReplyReplayBytes,
} from './node-read-snapshot-response.ts';
import {
  type ResidentReadDiagnostic,
  residentReadDiagnostic,
} from './read-diagnostic.ts';

const MAX_CONCURRENT_REQUESTS = 8;
const zUuid = z.uuid();

export type ResidentNodeReadHandlers = {
  snapshot: () => Promise<unknown>;
  presentationAsset?: (sha256: string) => Promise<HostAppPresentationAssetRead>;
  failures: (input: {
    target: string;
    after: string | null;
    limit: number;
  }) => Promise<unknown>;
  targets: (input: NodeTargetsReadInput) => Promise<unknown>;
  observations: (input: {
    after: string | null;
    limit: number;
    includeSourceEvidence?: boolean;
  }) => Promise<unknown>;
  plane: () => Promise<unknown>;
  ports: () => Promise<unknown>;
  routes: () => Promise<unknown>;
  databases: () => Promise<unknown>;
  publications: () => Promise<unknown>;
  /** Absent where a reader is built for fewer operations; asking it is a failed operation, not a refusal. */
  executionCapability?: () => Promise<unknown>;
  devStands?: () => Promise<unknown>;
  receipt: (input: NodeReleaseReceiptReadInput) => Promise<unknown>;
  log: (input: NodeReleaseLogReadInput) => Promise<unknown>;
  liveLog?: (input: NodeReleaseLiveLogReadInput) => Promise<unknown>;
};

/**
 * A read, and the name of whoever asked for it when a name arrived.
 *
 * The caller is a separate argument rather than part of the request because it is
 * not part of what is being asked: it comes from the declared ingress envelope,
 * the request body comes from the consumer, and mixing them would let a consumer
 * name itself. `null` means no name arrived — a call over the local socket, which
 * has no envelope — and that is recorded as an absence rather than as a blank.
 *
 * Why a name at all: the cost of a node read could be grouped by operation and by
 * nothing else, so `host-apps-snapshot` at 209 ms a call and 18 calls in five
 * minutes could not be told from a consumer polling in a loop. The two questions
 * — is the handler expensive, is the rhythm wrong — belong to different owners,
 * and neither could be answered. The ingress audit did name the caller, but under
 * its own envelope id, so the two journals could not be joined: measured on this
 * node, 37 resident records and 17 ingress records for the same window shared not
 * one identifier.
 */
type ResidentNodeReadProcessor = ((
  caller: string | null,
  raw: unknown,
  transport?: ResidentReadTransport,
) => Promise<ResidentNodeReadWireResponse>) & {
  metrics: () => ResidentNodeReadMetrics;
};

export function errorResponse(
  requestId: string,
  status: 'refused' | 'unavailable',
  reason:
    | 'invalid-request'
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

type ResidentNodeReadDispatch = {
  handlers: ResidentNodeReadHandlers;
  catalogFile?: string;
  ready?: () => boolean;
};

async function dispatchResidentNodeRead(
  request: ResidentNodeReadRequest,
  input: ResidentNodeReadDispatch,
): Promise<unknown> {
  if (request.operation === 'catalog-reader-capability') {
    if (input.ready && !input.ready()) throw new Error('resident-sockets-not-ready');
    if (request.candidateSha256 && !input.catalogFile)
      throw new Error('catalog-reader-unbound');
    return {
      candidateSha256: request.candidateSha256
        ? await validatePendingCatalog(input.catalogFile ?? '', request.candidateSha256)
        : null,
      pid: process.pid,
    };
  }
  if (request.operation === 'host-apps-snapshot') {
    return input.handlers.snapshot();
  }
  if (request.operation === HOST_APPS_PRESENTATION_ASSET_READ) {
    if (!input.handlers.presentationAsset)
      throw new Error('host-apps-presentation-asset-read is not served by this reader');
    return input.handlers.presentationAsset(request.sha256);
  }
  if (request.operation === 'host-app-failure-read') {
    return input.handlers.failures({
      target: request.target,
      after: request.after,
      limit: request.limit,
    });
  }
  if (request.operation === 'node-targets-read') {
    return input.handlers.targets({
      ...(request.lineage ? { lineage: request.lineage } : {}),
      ...(request.temporaryProcesses
        ? { temporaryProcesses: request.temporaryProcesses }
        : {}),
    });
  }
  if (request.operation === 'node-plane-read') return input.handlers.plane();
  if (request.operation === 'node-ports-read') return input.handlers.ports();
  if (request.operation === 'node-routes-read') return input.handlers.routes();
  if (request.operation === 'node-databases-read') return input.handlers.databases();
  if (request.operation === 'node-publications-read')
    return input.handlers.publications();
  if (request.operation === 'node-execution-capability-read') {
    if (!input.handlers.executionCapability)
      throw new Error('node-execution-capability-read is not served by this reader');
    return input.handlers.executionCapability();
  }
  if (request.operation === NODE_DEV_STANDS_READ) {
    if (!input.handlers.devStands)
      throw new Error('node-dev-stands-read is not served by this reader');
    return input.handlers.devStands();
  }
  if (request.operation === 'node-release-receipt-read') {
    return input.handlers.receipt({
      reference: request.reference,
      maxBytes: request.maxBytes,
      ...(request.relocation ? { relocation: request.relocation } : {}),
    });
  }
  if (request.operation === 'node-release-log-read') {
    return input.handlers.log({
      reference: request.reference,
      after: request.after,
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
      ...(request.relocation ? { relocation: request.relocation } : {}),
    });
  }
  if (request.operation === 'node-release-live-log-read') {
    if (!input.handlers.liveLog)
      throw new Error('node-release-live-log-read is not served by this reader');
    return input.handlers.liveLog({
      reference: request.reference,
      after: request.after,
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
    });
  }
  return input.handlers.observations({
    after: request.after,
    limit: request.limit,
    ...(request.includeSourceEvidence === undefined
      ? {}
      : { includeSourceEvidence: request.includeSourceEvidence }),
  });
}

/** The read can coalesce across request IDs, baseline revisions and response encodings. */
function residentNodeReadSemanticDigest(request: ResidentNodeReadRequest): string {
  const { requestId: _requestId, ...semantic } = request;
  if ('knownRevision' in semantic) delete semantic.knownRevision;
  if ('acceptGzip' in semantic) delete semantic.acceptGzip;
  return canonicalDigest(semantic);
}

type ReadOutcome = ResidentReadReplies & {
  diagnostic?: ResidentReadDiagnostic;
};

export function createResidentNodeReadProcessor(
  input: ResidentNodeReadDispatch & {
    now?: () => Date;
    audit?: (record: ResidentNodeReadAuditRecord) => Promise<void>;
  },
): ResidentNodeReadProcessor {
  const responses = new Map<
    string,
    {
      digest: string;
      outcome: ReadOutcome;
      bytes: number;
      expiresAt: number;
    }
  >();
  const pending = new Map<string, { digest: string; outcome: Promise<ReadOutcome> }>();
  const inFlight = new Map<string, Promise<unknown>>();
  let replayBytes = 0;
  let active = 0;
  let requests = 0;
  let executions = 0;
  let replayHits = 0;
  let singleflightHits = 0;
  let evictions = 0;
  let overloads = 0;
  let auditTail = Promise.resolve();
  /* A baseline never survives an owner process it did not observe. */
  const generation = randomUUID();
  const observedAt = () => (input.now ?? (() => new Date()))().toISOString();
  const record = (
    response: ResidentNodeReadWireResponse,
    operation: ResidentNodeReadAuditRecord['operation'],
    status: ResidentNodeReadAuditRecord['status'],
    caller: string | null,
    startedAt: number,
    diagnostic?: ResidentReadDiagnostic,
  ) => {
    const value = ResidentNodeReadAuditRecordSchema.parse({
      schema: 'resident-node-read-audit/v1',
      requestId: response.requestId,
      operation,
      status,
      caller,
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
  ): Promise<ReadOutcome> => {
    let outcome: ReadOutcome;
    try {
      // Each new picture request must reach the catalog reader's admission boundary.
      const operationKey =
        request.operation === HOST_APPS_PRESENTATION_ASSET_READ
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
      let result = rawResult;
      if (request.operation === 'node-plane-read' && 'knownRevision' in request) {
        const plane = NodePlaneReadResultSchema.parse(rawResult);
        const revision = nodePlaneRevision({ generation, caller, plane });
        result = NodePlaneConditionalReadResultSchema.parse({
          schema: 'node-plane-conditional-read/v1',
          status: request.knownRevision === revision ? 'unchanged' : 'full',
          revision,
          observedAt: observedAt(),
          ...(request.knownRevision === revision ? {} : { plane }),
        });
      }
      if (request.operation === 'host-apps-snapshot' && 'knownRevision' in request) {
        const snapshot = HostAppsSnapshotSchema.parse(rawResult);
        const revision = hostAppsStateRevision({ generation, caller, snapshot });
        result = HostAppsConditionalReadResultSchema.parse({
          schema: 'host-apps-conditional-read/v1',
          status: request.knownRevision === revision ? 'unchanged' : 'full',
          revision,
          observedAt: observedAt(),
          ...(request.knownRevision === revision ? {} : { snapshot }),
        });
      }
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
    const bytes = readReplyReplayBytes(outcome);
    responses.set(request.requestId, {
      digest,
      outcome,
      bytes,
      expiresAt: admittedAt + RESIDENT_NODE_READ_REPLAY_TTL_MS,
    });
    replayBytes += bytes;
    while (
      responses.size > MAX_RESIDENT_NODE_READ_REPLAY_RESPONSES ||
      replayBytes > MAX_RESIDENT_NODE_READ_REPLAY_BYTES
    ) {
      const oldest = responses.entries().next().value;
      if (!oldest) break;
      responses.delete(oldest[0]);
      replayBytes -= oldest[1].bytes;
      evictions += 1;
    }
    return outcome;
  };

  const processRequest: ResidentNodeReadProcessor = async (
    caller,
    raw,
    transport = 'unix',
  ) => {
    requests += 1;
    const startedAt = performance.now();
    const parsed = ResidentNodeReadRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const requestId =
        typeof raw === 'object' &&
        raw !== null &&
        'requestId' in raw &&
        zUuid.safeParse(String(raw.requestId)).success
          ? String(raw.requestId)
          : '00000000-0000-4000-8000-000000000000';
      return record(
        errorResponse(requestId, 'refused', 'invalid-request'),
        'invalid',
        'refused',
        caller,
        startedAt,
      );
    }
    const request = parsed.data;
    const admittedAt = Date.now();
    for (const [requestId, cached] of responses) {
      if (cached.expiresAt > admittedAt) continue;
      responses.delete(requestId);
      replayBytes -= cached.bytes;
      evictions += 1;
    }
    const { requestId, operation } = request;
    const digest = canonicalDigest(request);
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
      );
    if (cached) {
      replayHits += 1;
      return record(
        readReplyForTransport(cached.outcome, transport),
        operation,
        'replayed',
        caller,
        startedAt,
      );
    }
    if (active >= MAX_CONCURRENT_REQUESTS) {
      overloads += 1;
      return record(
        errorResponse(requestId, 'unavailable', 'overloaded'),
        operation,
        'unavailable',
        caller,
        startedAt,
      );
    }
    active += 1;
    if (reservation) {
      replayHits += 1;
      try {
        const outcome = await reservation.outcome;
        return record(
          readReplyForTransport(outcome, transport),
          operation,
          'replayed',
          caller,
          startedAt,
        );
      } finally {
        active -= 1;
      }
    }
    // Reserve the id synchronously, before the handler or any replay can yield.
    const outcome = Promise.resolve()
      .then(() => read(request, digest, caller, admittedAt))
      .finally(() => {
        active -= 1;
        pending.delete(requestId);
      });
    pending.set(requestId, { digest, outcome });
    const answered = await outcome;
    const response = readReplyForTransport(answered, transport);
    return record(
      response,
      operation,
      response.status,
      caller,
      startedAt,
      answered.diagnostic,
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
      inFlightOperations: inFlight.size,
      retainedResponses: responses.size,
      retainedBytes: replayBytes,
    });
  return processRequest;
}

import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { HostAppsConditionalReadResultSchema } from '../../host-apps/conditional-read.ts';
import {
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../../host-apps/contract.ts';
import { NODE_SNAPSHOT_READ, type NodeSnapshotWriter } from '../snapshot/contract.ts';
import {
  type ResidentNodeReadResponse,
  ResidentNodeReadResponseSchema,
} from './node-read-contract.ts';
import type { ResidentNodeReadRequest } from './node-read-request.ts';

type HostAppsConditionalReadResult = z.infer<typeof HostAppsConditionalReadResultSchema>;

/*
 * `assembleNodeSnapshot` and the host-apps operator already validate their returned snapshot with
 * their exact Zod schema before handing it to the resident read processor. Re-parsing the full
 * 144 KB `NodeSnapshot` or `HostAppsSnapshot` tree again in the conditional wrapper and in the
 * response envelope doubled Zod CPU on every read. Marking the validated object references lets
 * the processor validate only its own envelope fields, while any unmarked value (including test
 * stubs and corrupted payloads) still parses through the full response schema fail-closed.
 */
const validatedHostAppsSnapshots = new WeakMap<object, HostAppsSnapshot>();
const validatedHostAppsConditionals = new WeakMap<
  object,
  HostAppsConditionalReadResult
>();
const validatedNodeSnapshots = new WeakMap<object, NodeSnapshotWriter>();

const HostAppsConditionalEnvelopeSchema = z.strictObject({
  schema: z.literal('host-apps-conditional-read/v1'),
  status: z.literal('full'),
  revision: Sha256HexSchema,
  observedAt: UtcInstantSchema,
});

const HostAppsOkEnvelopeSchema = z.strictObject({
  schema: z.literal('resident-node-read-response/v1'),
  requestId: z.uuid(),
  status: z.literal('ok'),
  operation: z.literal('host-apps-snapshot'),
});

const NodeSnapshotOkEnvelopeSchema = z.strictObject({
  schema: z.literal('resident-node-read-response/v1'),
  requestId: z.uuid(),
  status: z.literal('ok'),
  operation: z.literal(NODE_SNAPSHOT_READ),
});

export function markValidatedHostAppsSnapshot(
  snapshot: HostAppsSnapshot,
): HostAppsSnapshot {
  validatedHostAppsSnapshots.set(snapshot, snapshot);
  return snapshot;
}

export function asValidatedHostAppsSnapshot(value: unknown): HostAppsSnapshot | null {
  return typeof value === 'object' && value !== null
    ? (validatedHostAppsSnapshots.get(value) ?? null)
    : null;
}

export function markValidatedNodeSnapshot(
  snapshot: NodeSnapshotWriter,
): NodeSnapshotWriter {
  validatedNodeSnapshots.set(snapshot, snapshot);
  return snapshot;
}

/**
 * Wrap a validated `HostAppsSnapshot` in a conditional read answer without re-parsing the
 * snapshot tree when the snapshot reference was already validated by its producer.
 */
export function buildHostAppsConditionalResult(input: {
  rawResult: unknown;
  knownRevision: string | null | undefined;
  revisionOf: (snapshot: HostAppsSnapshot) => string;
  observedAt: string;
}): HostAppsConditionalReadResult {
  const validated = asValidatedHostAppsSnapshot(input.rawResult);
  const snapshot = validated ?? HostAppsSnapshotSchema.parse(input.rawResult);
  const revision = input.revisionOf(snapshot);
  if (input.knownRevision === revision) {
    const unchanged = HostAppsConditionalReadResultSchema.parse({
      schema: 'host-apps-conditional-read/v1',
      status: 'unchanged',
      revision,
      observedAt: input.observedAt,
    });
    validatedHostAppsConditionals.set(unchanged, unchanged);
    return unchanged;
  }
  if (validated !== null) {
    const envelope = HostAppsConditionalEnvelopeSchema.parse({
      schema: 'host-apps-conditional-read/v1',
      status: 'full',
      revision,
      observedAt: input.observedAt,
    });
    const full: HostAppsConditionalReadResult = { ...envelope, snapshot: validated };
    validatedHostAppsConditionals.set(full, full);
    return full;
  }
  return HostAppsConditionalReadResultSchema.parse({
    schema: 'host-apps-conditional-read/v1',
    status: 'full',
    revision,
    observedAt: input.observedAt,
    snapshot,
  });
}

/**
 * Build an `ok` resident read response, validating only the envelope when `result` is an exact
 * unmodified snapshot reference already parsed by its producer schema.
 */
export function parseOkResidentReadResponse(input: {
  request: ResidentNodeReadRequest;
  result: unknown;
  ignoredFields: readonly string[];
}): ResidentNodeReadResponse {
  const { request, result, ignoredFields } = input;
  if (ignoredFields.length === 0 && typeof result === 'object' && result !== null) {
    if (request.operation === NODE_SNAPSHOT_READ) {
      const snapshot = validatedNodeSnapshots.get(result);
      if (snapshot !== undefined) {
        const envelope = NodeSnapshotOkEnvelopeSchema.parse({
          schema: 'resident-node-read-response/v1',
          requestId: request.requestId,
          status: 'ok',
          operation: NODE_SNAPSHOT_READ,
        });
        return { ...envelope, result: snapshot };
      }
    }
    if (request.operation === 'host-apps-snapshot') {
      const validated =
        validatedHostAppsSnapshots.get(result) ??
        validatedHostAppsConditionals.get(result);
      if (validated !== undefined) {
        const envelope = HostAppsOkEnvelopeSchema.parse({
          schema: 'resident-node-read-response/v1',
          requestId: request.requestId,
          status: 'ok',
          operation: 'host-apps-snapshot',
        });
        return { ...envelope, result: validated };
      }
    }
  }
  return ResidentNodeReadResponseSchema.parse({
    schema: 'resident-node-read-response/v1',
    requestId: request.requestId,
    status: 'ok',
    operation: request.operation,
    result,
  });
}

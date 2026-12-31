import { createReleaseLogArtifactReader } from '../../release/log-artifact.ts';
import { createVerifiedReleaseReceiptReader } from '../../release/verified-release-receipt.ts';
import {
  type NodeReleaseLogReadInput,
  NodeReleaseLogReadInputSchema,
  type NodeReleaseReceiptReadInput,
  NodeReleaseReceiptReadInputSchema,
} from '../read/read-inputs.ts';
import { resolveNodeReleaseArtifactRelocation } from '../release/artifact-relocation.ts';
import {
  type NodeReleaseLogReadResult,
  NodeReleaseLogReadResultSchema,
  type NodeReleaseReceiptReadResult,
  NodeReleaseReceiptReadResultSchema,
} from './release-contract.ts';
import { opaque } from './release-identity.ts';
import { readState, withObservationIndexLock, writeState } from './release-state.ts';
import type { ObservationIndexStateCache } from './release-state-cache.ts';
import type { IndexState } from './release-state-schema.ts';

function eventByReceiptReference(state: IndexState, reference: string) {
  return state.records.find(
    (record) => record.kind === 'event' && record.event.receiptReference === reference,
  );
}

function eventByLogReference(state: IndexState, reference: string) {
  return state.records.find(
    (record) => record.kind === 'event' && record.event.logReference === reference,
  );
}

export async function readNodeReleaseReceipt(
  stateRoot: string,
  rawInput: NodeReleaseReceiptReadInput,
  signal?: AbortSignal,
  stateCache?: ObservationIndexStateCache,
): Promise<NodeReleaseReceiptReadResult> {
  const request = NodeReleaseReceiptReadInputSchema.parse(rawInput);
  return withObservationIndexLock(
    stateRoot,
    async () => {
      const { state } = stateCache
        ? await stateCache.loadForRead(stateRoot)
        : await readState(stateRoot);
      const relocated = request.relocation
        ? await resolveNodeReleaseArtifactRelocation({
            state,
            stateRoot,
            reference: request.reference,
            prefix: 'nrr1',
            origin: request.relocation,
          })
        : null;
      if (!relocated && state.expiredReferences.includes(request.reference))
        return NodeReleaseReceiptReadResultSchema.parse({
          schema: 'node-release-receipt-read/v1',
          status: 'expired-reference',
        });
      const record =
        relocated?.record ?? eventByReceiptReference(state, request.reference);
      if (
        record?.kind !== 'event' ||
        record.event.event.eventType !== 'release.verified/v4'
      )
        return NodeReleaseReceiptReadResultSchema.parse({
          schema: 'node-release-receipt-read/v1',
          status: 'unknown-reference',
        });
      const result = await createVerifiedReleaseReceiptReader({
        runtimeRoot: record.runtimeRoot,
      })({
        cursor: record.event.ownerCursor,
        sha256: record.event.event.payload.receipt.sha256,
        attemptId: record.event.event.payload.receipt.attemptId,
        maxBytes: request.maxBytes,
      });
      return NodeReleaseReceiptReadResultSchema.parse({
        schema: 'node-release-receipt-read/v1',
        status: 'resolved',
        reference: request.reference,
        ...(relocated ? { relocation: relocated.relocation } : {}),
        nodeCursor: record.event.cursor,
        identity: record.event.identity,
        result,
      });
    },
    signal,
  );
}

export async function readNodeReleaseLog(
  stateRoot: string,
  rawInput: NodeReleaseLogReadInput,
  signal?: AbortSignal,
  stateCache?: ObservationIndexStateCache,
): Promise<NodeReleaseLogReadResult> {
  const request = NodeReleaseLogReadInputSchema.parse(rawInput);
  return withObservationIndexLock(
    stateRoot,
    async () => {
      const { state } = stateCache
        ? await stateCache.loadForRead(stateRoot)
        : await readState(stateRoot);
      const relocated = request.relocation
        ? await resolveNodeReleaseArtifactRelocation({
            state,
            stateRoot,
            reference: request.reference,
            prefix: 'nrl1',
            origin: request.relocation,
          })
        : null;
      if (!relocated && state.expiredReferences.includes(request.reference))
        return NodeReleaseLogReadResultSchema.parse({
          schema: 'node-release-log-read/v1',
          status: 'expired-reference',
        });
      const record = relocated?.record ?? eventByLogReference(state, request.reference);
      if (
        record?.kind !== 'event' ||
        record.event.event.eventType !== 'release.lifecycle/v1' ||
        record.event.event.payload.logArtifact?.status !== 'available'
      )
        return NodeReleaseLogReadResultSchema.parse({
          schema: 'node-release-log-read/v1',
          status: 'unknown-reference',
        });
      let ownerAfter: string | null = null;
      if (request.after) {
        const binding = state.logCursors[request.after];
        if (!binding || binding.reference !== request.reference)
          return NodeReleaseLogReadResultSchema.parse({
            schema: 'node-release-log-read/v1',
            status: 'invalid-cursor',
          });
        ownerAfter = binding.ownerCursor;
      }
      const reference = record.event.event.payload.logArtifact.reference;
      const owner = await createReleaseLogArtifactReader({
        runtimeRoot: record.runtimeRoot,
      })({
        cursor: record.event.ownerCursor,
        sha256: reference.sha256,
        attemptId: reference.attemptId,
        afterLine: ownerAfter,
        maxBytes: request.maxBytes,
        maxLines: request.maxLines,
      });
      let result: unknown;
      if (owner.status === 'ok') {
        let nextCursor: string | null = null;
        if (owner.nextCursor) {
          const ownerCursor = owner.nextCursor;
          const nodeCursor = opaque('nlc1', {
            reference: request.reference,
            ownerCursor,
          });
          nextCursor = nodeCursor;
          stateCache?.invalidate();
          const nextState: IndexState = {
            ...state,
            logCursors: {
              ...state.logCursors,
              [nodeCursor]: {
                reference: request.reference,
                ownerCursor,
              },
            },
          };
          await writeState(stateRoot, nextState, stateCache?.encodedRecords);
          await stateCache?.storeAfterPersist({
            stateRoot,
            state: nextState,
            unknownKeys: [],
            sameRecords: true,
          });
        }
        result = {
          status: 'ok',
          entries: owner.entries,
          returnedBytes: owner.returnedBytes,
          nextCursor,
          truncated: owner.truncated,
        };
      } else result = owner;
      return NodeReleaseLogReadResultSchema.parse({
        schema: 'node-release-log-read/v1',
        status: 'resolved',
        reference: request.reference,
        ...(relocated ? { relocation: relocated.relocation } : {}),
        nodeCursor: record.event.cursor,
        identity: record.event.identity,
        result,
      });
    },
    signal,
  );
}

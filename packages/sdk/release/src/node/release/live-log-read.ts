import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { isMissing, presenceOf } from '../../../../src/fs-presence.ts';
import { ReleaseInvocationPointerSchema } from '../../engine/attempt.ts';
import { ReleaseAttemptSchema } from '../../engine/outcome-schema.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import {
  type NodeReleaseLiveLogReadResult,
  NodeReleaseLiveLogReadResultSchema,
} from '../../release/live-log-contract.ts';
import { opaque } from '../observation/release-identity.ts';
import { withObservationIndexLock, writeState } from '../observation/release-state.ts';
import {
  createObservationIndexStateCache,
  type ObservationIndexStateCache,
} from '../observation/release-state-cache.ts';
import type { IndexState } from '../observation/release-state-schema.ts';
import {
  MAX_RELEASE_LOG_SLICE_BYTES,
  type NodeReleaseLiveLogReadInput,
  NodeReleaseLiveLogReadInputSchema,
} from '../read/read-inputs.ts';
import { earlierAttemptLogs, readEarlierLog } from './earlier-attempt-logs.ts';

function eventByLiveLogReference(state: IndexState, reference: string) {
  return state.records.find(
    (record) =>
      record.kind === 'event' &&
      record.event.event.eventType === 'release.lifecycle/v1' &&
      record.event.event.payload.liveLogReference === reference,
  );
}

/** Always holds the first line whole: a writer makes none longer than `MAX_RELEASE_LOG_SLICE_BYTES`. */
const READ_WINDOW_BYTES = MAX_RELEASE_LOG_SLICE_BYTES + 32_768 + 1;

/** The lines of one page. A line longer than `maxBytes` is a page of its own, or a reader would stand before it. */
function parseLiveLogLines(
  available: Buffer,
  maxBytes: number,
  maxLines: number,
): { entries: unknown[]; consumed: number; returnedBytes: number } {
  const entries: unknown[] = [];
  let consumed = 0;
  let returnedBytes = 0;
  const lastCompleteLine = available.lastIndexOf(0x0a);
  const completeBytes =
    lastCompleteLine < 0 ? Buffer.alloc(0) : available.subarray(0, lastCompleteLine + 1);
  if (lastCompleteLine < 0 && available.length >= READ_WINDOW_BYTES) {
    throw new Error('a line of the release log is longer than its writer makes');
  }
  for (const line of completeBytes.toString('utf8').split('\n')) {
    const lineBytes = Buffer.byteLength(line) + 1;
    if (line.length === 0) break;
    if (entries.length >= maxLines) break;
    if (entries.length > 0 && returnedBytes + lineBytes > maxBytes) break;
    entries.push(JSON.parse(line));
    returnedBytes += lineBytes;
    consumed += lineBytes;
  }
  return { entries, consumed, returnedBytes };
}

async function persistLiveLogCursor(input: {
  stateRoot: string;
  stateCache: ObservationIndexStateCache;
  state: IndexState;
  reference: string;
  cursor: string;
  byteOffset: number;
}): Promise<IndexState> {
  input.stateCache.invalidate();
  const nextState: IndexState = {
    ...input.state,
    liveLogCursors: {
      ...input.state.liveLogCursors,
      [input.cursor]: {
        reference: input.reference,
        byteOffset: input.byteOffset,
      },
    },
  };
  await writeState(input.stateRoot, nextState, input.stateCache.encodedRecords);
  await input.stateCache.storeAfterPersist({
    stateRoot: input.stateRoot,
    state: nextState,
    unknownKeys: [],
    sameRecords: true,
  });
  return nextState;
}

/**
 * The live log of a release the node may not have taken in yet: only an unknown reference makes it
 * read its sources, once. A known one is answered as it is, because a follower asks every second.
 */
export async function readLiveLogTakingIn<Request>(input: {
  request: Request;
  read: (request: Request) => Promise<NodeReleaseLiveLogReadResult>;
  takeIn: () => Promise<unknown>;
}): Promise<NodeReleaseLiveLogReadResult> {
  const first = await input.read(input.request);
  if (first.status !== 'denied' || first.reason !== 'unknown-reference') return first;
  await input.takeIn();
  return input.read(input.request);
}

export function createCachedNodeReleaseLiveLogReader(input: {
  stateRoot: string;
  nodeId?: string;
  stateCache?: ObservationIndexStateCache;
}) {
  const { stateRoot } = input;
  const stateCache = input.stateCache ?? createObservationIndexStateCache();
  const readLiveLog = async (
    rawInput: NodeReleaseLiveLogReadInput,
    signal?: AbortSignal,
  ): Promise<NodeReleaseLiveLogReadResult> => {
    const request = NodeReleaseLiveLogReadInputSchema.parse(rawInput);
    return withObservationIndexLock(
      stateRoot,
      async () => {
        const loaded = await stateCache.loadForRead(stateRoot);
        let state = loaded.state;
        if (state.expiredReferences.includes(request.reference)) {
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: 'expired',
            reference: request.reference,
            reason: 'cursor-expired',
          });
        }
        const record = eventByLiveLogReference(state, request.reference);
        if (record?.kind !== 'event' || record.event.attemptId === null) {
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: 'denied',
            reference: request.reference,
            reason: 'unknown-reference',
          });
        }
        let byteOffset = 0;
        if (request.after) {
          const binding = state.liveLogCursors[request.after];
          if (!binding) {
            return NodeReleaseLiveLogReadResultSchema.parse({
              schema: 'node-release-log-follow/v1',
              status: 'gap',
              reference: request.reference,
              reason: 'cursor-expired',
            });
          }
          if (binding.reference !== request.reference) {
            return NodeReleaseLiveLogReadResultSchema.parse({
              schema: 'node-release-log-follow/v1',
              status: 'denied',
              reference: request.reference,
              reason: 'cursor-mismatch',
            });
          }
          byteOffset = binding.byteOffset;
        }
        const invocationId = record.event.invocationId;
        const pointerPath = path.join(
          record.runtimeRoot,
          'state/runtime/invocations',
          `${invocationId}.json`,
        );
        let pointer: z.infer<typeof ReleaseInvocationPointerSchema>;
        let attempt: z.infer<typeof ReleaseAttemptSchema>;
        try {
          pointer = ReleaseInvocationPointerSchema.parse(
            JSON.parse(await readFile(pointerPath, 'utf8')),
          );
          attempt = ReleaseAttemptSchema.parse(
            JSON.parse(
              await readFile(
                path.join(
                  record.runtimeRoot,
                  'state/runtime/attempts',
                  pointer.attemptFile,
                ),
                'utf8',
              ),
            ),
          );
        } catch (error) {
          const missing = isMissing(error);
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: missing ? 'expired' : 'unavailable',
            reference: request.reference,
            reason: missing ? 'cursor-expired' : 'source-unavailable',
          });
        }
        if (
          pointer.invocationId !== invocationId ||
          pointer.attemptId !== record.event.attemptId ||
          pointer.sha !== record.event.sha ||
          attempt.attemptId !== pointer.attemptId ||
          attempt.invocationId !== pointer.invocationId ||
          canonicalJson(attempt.observation) !== canonicalJson(record.event.identity)
        ) {
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: 'denied',
            reference: request.reference,
            reason: 'identity-mismatch',
          });
        }
        const nodeId = z
          .string()
          .regex(/^[a-z0-9-]+$/)
          .parse(input.nodeId ?? (await readHostAppsProfile({})).nodeId);
        const identity = {
          reference: request.reference,
          identity: record.event.identity,
          nodeId,
          initiator: 'unknown',
          invocationId,
          attemptId: pointer.attemptId,
          sha: pointer.sha,
        };
        const issueLiveCursor = async (byteOffset: number) => {
          const issued = opaque('nfc1', {
            live: request.reference,
            byteOffset,
          });
          state = await persistLiveLogCursor({
            stateRoot,
            stateCache,
            state,
            reference: request.reference,
            cursor: issued,
            byteOffset,
          });
          return issued;
        };
        const ensureLiveCursor = async (current: string | null, byteOffset: number) =>
          current ?? (await issueLiveCursor(byteOffset));
        const attemptsRoot = path.join(record.runtimeRoot, 'state/runtime/attempts');
        const earlier = await earlierAttemptLogs(attemptsRoot, {
          sha: pointer.sha,
          attemptId: pointer.attemptId,
          invocationId,
          startedAt: attempt.startedAt,
        });
        /* Where the log of the last attempt begins in the log of the release. */
        const base = earlier.at(-1)?.end ?? 0;
        try {
          for (const log of earlier) {
            if (byteOffset >= log.end) continue;
            const { entries, consumed, returnedBytes } = parseLiveLogLines(
              await readEarlierLog(log, byteOffset, READ_WINDOW_BYTES),
              request.maxBytes,
              request.maxLines,
            );
            /* What is left is a line nobody finished: the next log goes on from there. */
            if (consumed === 0) {
              byteOffset = log.end;
              continue;
            }
            return NodeReleaseLiveLogReadResultSchema.parse({
              schema: 'node-release-log-follow/v1',
              status: 'truncated',
              ...identity,
              entries,
              returnedBytes,
              nextCursor: await issueLiveCursor(byteOffset + consumed),
              releaseState: attempt.status,
            });
          }
        } catch (error) {
          console.error(
            `an earlier log of release ${invocationId} cannot be read`,
            error,
          );
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: 'unavailable',
            reference: request.reference,
            reason: 'source-unavailable',
          });
        }
        const logPath = path.join(attemptsRoot, pointer.logFile);
        const opened = await presenceOf(() =>
          open(logPath, constants.O_RDONLY | constants.O_NOFOLLOW),
        );
        if (opened.status === 'unavailable') {
          /* A log that is there and cannot be opened is not a log that is not there yet: waiting for it would never end. */
          console.error(`release log ${logPath} cannot be opened`, opened.cause);
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: 'unavailable',
            reference: request.reference,
            reason: 'source-unavailable',
          });
        }
        const handle = opened.status === 'ok' ? opened.value : null;
        if (!handle) {
          if (attempt.status === 'running') {
            return NodeReleaseLiveLogReadResultSchema.parse({
              schema: 'node-release-log-follow/v1',
              status: 'waiting',
              ...identity,
              nextCursor: await ensureLiveCursor(request.after, base),
            });
          }
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: 'expired',
            reference: request.reference,
            reason: 'capture-unavailable',
          });
        }
        try {
          const metadata = await handle.stat();
          if (!metadata.isFile()) {
            return NodeReleaseLiveLogReadResultSchema.parse({
              schema: 'node-release-log-follow/v1',
              status: 'unavailable',
              reference: request.reference,
              reason: 'source-unavailable',
            });
          }
          if (byteOffset > base + metadata.size) {
            return NodeReleaseLiveLogReadResultSchema.parse({
              schema: 'node-release-log-follow/v1',
              status: 'gap',
              reference: request.reference,
              reason: 'cursor-expired',
            });
          }
          const buffer = Buffer.alloc(READ_WINDOW_BYTES);
          const { bytesRead } = await handle.read(
            buffer,
            0,
            buffer.length,
            byteOffset - base,
          );
          const { entries, consumed, returnedBytes } = parseLiveLogLines(
            buffer.subarray(0, bytesRead),
            request.maxBytes,
            request.maxLines,
          );
          const nextOffset = byteOffset + consumed;
          let nextCursor = request.after;
          if (consumed > 0) {
            nextCursor = await issueLiveCursor(nextOffset);
          }
          if (entries.length === 0) {
            nextCursor = await ensureLiveCursor(nextCursor, nextOffset);
            if (attempt.status === 'running') {
              return NodeReleaseLiveLogReadResultSchema.parse({
                schema: 'node-release-log-follow/v1',
                status: 'waiting',
                ...identity,
                nextCursor,
              });
            }
            return NodeReleaseLiveLogReadResultSchema.parse({
              schema: 'node-release-log-follow/v1',
              status: 'ended',
              ...identity,
              entries: [],
              returnedBytes: 0,
              nextCursor,
              releaseState: attempt.status,
            });
          }
          const hasMore = nextOffset < base + metadata.size || consumed < bytesRead;
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: hasMore
              ? 'truncated'
              : attempt.status === 'running'
                ? 'live'
                : 'ended',
            ...identity,
            entries,
            returnedBytes,
            nextCursor,
            releaseState: attempt.status,
          });
        } catch (error) {
          console.error(`release log ${logPath} cannot be read`, error);
          return NodeReleaseLiveLogReadResultSchema.parse({
            schema: 'node-release-log-follow/v1',
            status: 'unavailable',
            reference: request.reference,
            reason: 'source-unavailable',
          });
        } finally {
          await handle.close();
        }
      },
      signal,
    );
  };

  return readLiveLog;
}

export function createNodeReleaseLiveLogReader(input: {
  stateRoot: string;
  nodeId?: string;
}) {
  return createCachedNodeReleaseLiveLogReader(input);
}

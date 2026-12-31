import type { runFiniteCommand } from '../../../../src/command.ts';
import type { RuntimeAction } from '../../contract/runtime-owner.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { followLog, type LogPage } from '../../log-follow/follower.ts';
import type { LogSource } from '../../log-follow/source.ts';
import type { LogSubscriptions } from '../../log-follow/subscriptions.ts';
import type { createRuntimeEffectDriver } from '../driver/drivers.ts';
import { readRuntimeLog } from '../logs/logs.ts';
import { readTargetFileLog } from '../logs/target-logs.ts';
import type { RuntimeOperationOwner } from '../operation/operation.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import type { createObservedTargetRegistry } from '../target/observed-targets.ts';
import type { RuntimeOwnerInput } from './owner-input.ts';
import type { RuntimeTargetLogStream } from './owner-inputs.ts';
import {
  type RuntimeTargetLogSlice,
  RuntimeTargetLogSliceSchema,
} from './owner-outcomes.ts';

/** One page of a target's log, however the target is addressed. */
interface TargetLogsRequest {
  definitionId?: string | undefined;
  actionId?: string | undefined;
  observationId?: string | undefined;
  stream: RuntimeTargetLogStream;
  after?: string | undefined;
  from?: 'start' | 'end' | undefined;
  maxBytes: number;
  maxLines: number;
}

/**
 * A target this node is about to read a log of, however it was addressed.
 *
 * Named rather than inferred, because the two ways in return the same three answers
 * and the shape is what keeps them answering the same three. `envAllowlist` is empty
 * for a sighting and that is the fact rather than a placeholder: nobody declared
 * anything about it, so there is nothing to redact and the page says so with a zero.
 */
type AddressedTarget =
  | {
      status: 'ok';
      target: RuntimeAction['target'];
      envAllowlist: readonly string[];
    }
  | { status: 'not-found' }
  | { status: 'expired' };

/** The two logs a node serves: the one of an operation, and the one a target writes whether or not anyone asked. */
export function createInstalledLogReaders(input: {
  profile: HostAppsProfile;
  catalog: RuntimeCatalogOwner;
  operations: RuntimeOperationOwner;
  observations: ReturnType<typeof createObservedTargetRegistry>;
  targetAdapters: Parameters<typeof createRuntimeEffectDriver>[0];
  subscriptions: LogSubscriptions;
  /** Starts the commands a followed log is told by. */
  command?: typeof runFiniteCommand;
}): Required<Pick<RuntimeOwnerInput, 'logs' | 'targetLogs' | 'followTargetLogs'>> {
  const { catalog, operations, observations, targetAdapters } = input;
  const address = async (request: TargetLogsRequest): Promise<AddressedTarget> => {
    /*
     * Two ways in, and the second one is why this operation was half a mechanism
     * for a release. A declared action carries its own redaction allowlist; a
     * sighting carries none, because nobody declared anything about it — so the
     * page it produces says `declaredNames: 0` and means it. That number is
     * already the honest signal the slice was built to carry, which is what makes
     * reading an undeclared target's log safe to offer at all: the reader is told
     * exactly how much redaction there was, instead of inferring «redacted» from
     * the fact that redaction exists.
     */
    const declared = async (): Promise<AddressedTarget> => {
      // tolerates: a definition the catalog cannot describe; it addresses no target, so the answer is not-found, the same as for an unknown definition.
      const described = await catalog
        .describe(request.definitionId ?? '')
        .catch(() => null);
      const action = described?.definition?.actions.find(
        (entry) => entry.id === request.actionId,
      );
      return action === undefined
        ? { status: 'not-found' }
        : {
            status: 'ok',
            target: action.target,
            envAllowlist: action.envAllowlist,
          };
    };
    const sighted = (observationId: string): AddressedTarget => {
      const held = observations.resolve(observationId);
      return held === null
        ? { status: 'expired' }
        : { status: 'ok', target: held.action.target, envAllowlist: [] };
    };
    return request.observationId === undefined
      ? await declared()
      : sighted(request.observationId);
  };
  const readAddressed = async (
    addressed: AddressedTarget,
    request: TargetLogsRequest,
    signal: AbortSignal,
    onSource?: (source: LogSource) => void,
  ): Promise<RuntimeTargetLogSlice> => {
    signal.throwIfAborted();
    /*
     * Addressed by the target, because a service writes to its output whether
     * or not anybody pressed a button — and answered by the adapter that
     * already knows how to observe that kind, because that is where the
     * knowledge of where it writes already lives.
     */
    if (addressed.status === 'expired') {
      /*
       * Its own word. An expired sighting is not a missing target: the target is
       * very likely still there, and the caller's correct move is to list again.
       * Answering `not-found` would say the service disappeared, which is the
       * alarming reading of a five-minute timer.
       */
      return RuntimeTargetLogSliceSchema.parse({
        schema: 'runtime-target-log-slice/v1',
        status: 'observation-expired',
        stream: request.stream,
        reason:
          'this observation has expired; ask observed-targets again and read on with the new id',
      });
    }
    if (addressed.status === 'not-found') {
      return RuntimeTargetLogSliceSchema.parse({
        schema: 'runtime-target-log-slice/v1',
        status: 'not-found',
        stream: request.stream,
        reason: 'this node holds no such action for that definition',
      });
    }
    const action = { target: addressed.target, envAllowlist: addressed.envAllowlist };
    const adapter = targetAdapters[action.target.kind];
    /* The same secrets the operation log redacts, from the same declaration. */
    const declaredSecrets = action.envAllowlist.flatMap((name) => {
      const value = Bun.env[name];
      return value === undefined ? [] : [value];
    });
    /*
     * A kind whose source is not a file answers the whole page itself, mapping its
     * native cursor into the same opaque token: systemd seeks by journal cursor,
     * and turning that into a byte offset would be inventing a position. Nothing
     * outside knows which of the two paths answered.
     */
    if (adapter?.readLog) {
      return adapter.readLog({
        target: action.target,
        stream: request.stream,
        ...(request.after === undefined ? {} : { after: request.after }),
        maxBytes: request.maxBytes,
        maxLines: request.maxLines,
        secrets: declaredSecrets,
        declaredSecretNames: action.envAllowlist.length,
        ...(onSource ? { onSource } : {}),
        signal,
      });
    }
    const sources = await adapter?.logSources?.({
      target: action.target,
      signal,
    });
    const file = sources?.[request.stream];
    if (file === undefined) {
      const channels: RuntimeTargetLogStream[] = ['out', 'err', 'combined'];
      const available = channels.filter((channel) => sources?.[channel] !== undefined);
      return RuntimeTargetLogSliceSchema.parse({
        schema: 'runtime-target-log-slice/v1',
        status: 'unsupported',
        stream: request.stream,
        reason:
          available.length === 0
            ? `${action.target.kind} says nothing about where this target writes on this node`
            : `this target has no ${request.stream} channel; it writes ${available.join(' and ')}`,
        ...(available.length === 0 ? {} : { availableStreams: available }),
      });
    }
    onSource?.({ files: [file], commands: [] });
    return readTargetFileLog({
      file,
      stream: request.stream,
      ...(request.after === undefined ? {} : { after: request.after }),
      ...(request.from === undefined ? {} : { from: request.from }),
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
      secrets: declaredSecrets,
      /*
       * Both numbers, because they answer different questions: how much the
       * operator declared, and how much this node could actually apply. A
       * declared name whose value the node does not hold removes nothing.
       */
      declaredSecretNames: action.envAllowlist.length,
    });
  };
  return {
    logs: async (request) => {
      const operation = await operations.lookup(request.operationId);
      const selected = operation
        ? (await catalog.describe(operation.definitionId)).definition
        : null;
      const action = selected?.actions.find((entry) => entry.id === request.actionId);
      const secrets =
        action?.envAllowlist.flatMap((name) => {
          const value = Bun.env[name];
          return value === undefined ? [] : [value];
        }) ?? [];
      return readRuntimeLog({ stateRoot: input.profile.stateRoot, secrets, ...request });
    },
    targetLogs: async (request, signal) =>
      readAddressed(await address(request), request, signal),
    /*
     * The target is found once, when the log is opened: a sighting lives five minutes and the log it
     * named is read for as long as the subscription does. A new subscription names the target again.
     */
    followTargetLogs: ({ caller, ...request }, signal) => {
      let addressed: AddressedTarget | null = null;
      return input.subscriptions.open({
        caller,
        signal,
        follow: (following) =>
          followLog({
            after: request.after,
            signal: following,
            ...(input.command ? { command: input.command } : {}),
            read: async (after, reading) => {
              addressed ??= await address(request);
              let source: LogSource | undefined;
              const slice = await readAddressed(
                addressed,
                { ...request, ...pageStart(after, request.from) },
                reading,
                (found) => {
                  source = found;
                },
              );
              return targetLogPage(slice, source);
            },
          }),
      });
    },
  };
}

/** A page after a cursor starts there; the first page of a followed log is its newest, unless it is asked otherwise. */
function pageStart(
  after: string | undefined,
  from: 'start' | 'end' | undefined,
): { after?: string; from?: 'start' | 'end' } {
  return after === undefined
    ? { after: undefined, from: from ?? 'end' }
    : { after, from: undefined };
}

/** What following needs to know of one page of a target's log. */
function targetLogPage(
  slice: RuntimeTargetLogSlice,
  source: LogSource | undefined,
): LogPage<RuntimeTargetLogSlice> {
  const found = source === undefined ? {} : { source };
  if ('lines' in slice)
    return {
      frame: slice,
      cursor: slice.cursor,
      lines: slice.lines.length,
      more: slice.byteLength > 0 && slice.cursor !== slice.tailCursor,
      notice: null,
      last: false,
      ...found,
    };
  if (slice.status === 'truncated')
    return {
      frame: slice,
      cursor: slice.firstAvailableCursor,
      lines: 0,
      more: true,
      notice: `${slice.status}: ${slice.reason}`,
      last: false,
      ...found,
    };
  /* A declared file that is not there yet is waited for; anything else has no log to wait for. */
  const awaited = slice.status === 'not-found' && (source?.files.length ?? 0) > 0;
  return {
    frame: slice,
    lines: 0,
    more: false,
    notice: `${slice.status}: ${slice.reason}`,
    last: !awaited,
    ...found,
  };
}

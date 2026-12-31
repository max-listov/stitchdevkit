import { createServiceOperationStream } from '../../node/service/service-operation-stream.ts';
import { runtimeOwnerContract } from '../owner/owner-contract.ts';
import { requireRuntimeOwnerDescriptorOperation } from '../owner/owner-refusal.ts';
import type { OwnerTransport } from './owner-wire-transport.ts';

export interface TargetLogOptions {
  after?: string;
  /** `end` asks for the last page instead of the first; see the contract. */
  from?: 'start' | 'end';
  maxBytes?: number;
  maxLines?: number;
}

function pageOf(options: TargetLogOptions) {
  return {
    ...(options.after ? { after: options.after } : {}),
    ...(options.from ? { from: options.from } : {}),
    maxBytes: options.maxBytes ?? 262_144,
    maxLines: options.maxLines ?? 1_000,
  };
}

export interface TargetLogFollowOptions extends TargetLogOptions {
  signal?: AbortSignal;
  requestId?: string;
}

/** The output of an operation's action, of a declared target and of a sighted one. */
export function ownerLogCalls({ callWithOutput, post }: OwnerTransport) {
  const follow = (
    address: { definitionId: string; actionId: string } | { observationId: string },
    stream: 'out' | 'err' | 'combined',
    { signal, requestId, ...options }: TargetLogFollowOptions,
  ) => {
    const endpoint = runtimeOwnerContract.endpoints['target-logs-follow'];
    const declared = requireRuntimeOwnerDescriptorOperation('target-logs-follow');
    const payload = endpoint.input.parse({
      requestId: requestId ?? crypto.randomUUID(),
      ...address,
      stream,
      ...pageOf(options),
    });
    return createServiceOperationStream({
      open: (opened) => post(declared.path, payload, opened),
      item: endpoint.stream.item,
      maxFrameBytes: endpoint.stream.maxFrameBytes,
      ...(signal ? { signal } : {}),
      name: 'runtime-owner-target-logs',
    });
  };
  return {
    logs: (
      operationId: string,
      actionId: string,
      options: { after?: string; maxBytes?: number; maxLines?: number } = {},
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'logs',
        {
          requestId,
          operationId,
          actionId,
          ...(options.after ? { after: options.after } : {}),
          maxBytes: options.maxBytes ?? 262_144,
          maxLines: options.maxLines ?? 1_000,
        },
        runtimeOwnerContract.endpoints.logs.output,
      ),
    /**
     * Follow one channel of a target's own output.
     *
     * Addressed by definition and action rather than by an operation, because a
     * service writes whether or not anybody pressed a button. Which channels a
     * target offers is declared in `capabilities`: a kind writing two files that
     * rotate apart offers `out` and `err`, and no combined channel, because
     * merging sources with no shared clock would invent an order.
     */
    targetLogs: (
      definitionId: string,
      actionId: string,
      stream: 'out' | 'err' | 'combined',
      options: TargetLogOptions = {},
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'target-logs',
        { requestId, definitionId, actionId, stream, ...pageOf(options) },
        runtimeOwnerContract.endpoints['target-logs'].output,
      ),
    /**
     * The same channel of a target this node merely SEES, by its sighting.
     *
     * The other half of the same operation, kept as its own call rather than as an
     * overload: the two forms take different things and mean different things, and
     * a single signature with three optional identifiers is one a caller can fill
     * in wrongly. The id comes from `observedTargets` and is short-lived — a page
     * answering `observation-expired` is telling the caller to list again, not that
     * the service is gone.
     *
     * A sighting carries no declaration, so it carries no redaction allowlist: the
     * page says `declaredNames: 0` and means it. Reading that number is the
     * caller's job, and it is why the number exists.
     */
    observedTargetLogs: (
      observationId: string,
      stream: 'out' | 'err' | 'combined',
      options: TargetLogOptions = {},
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'target-logs',
        { requestId, observationId, stream, ...pageOf(options) },
        runtimeOwnerContract.endpoints['target-logs'].output,
      ),
    /**
     * Be sent the pages of `targetLogs`, each when the target writes.
     *
     * The first frame comes at once, the newest page or what follows `after`, and carries the
     * cursor also when it has no lines. A quiet log sends nothing more. `truncated` says the source
     * was replaced and the frames go on from its new beginning; `observation-expired`,
     * `unsupported` and `not-found` for a target with no log are last. The node ends the stream
     * after ten minutes at most: open the next one with the last cursor.
     */
    followTargetLogs: (
      definitionId: string,
      actionId: string,
      stream: 'out' | 'err' | 'combined',
      options: TargetLogFollowOptions = {},
    ) => follow({ definitionId, actionId }, stream, options),
    /** The same, for a target addressed by its sighting; the sighting is asked only when the stream opens. */
    followObservedTargetLogs: (
      observationId: string,
      stream: 'out' | 'err' | 'combined',
      options: TargetLogFollowOptions = {},
    ) => follow({ observationId }, stream, options),
  };
}

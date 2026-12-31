import type {
  RuntimeAction,
  RuntimeDefinition,
  RuntimeObservedIdentity,
  RuntimeTarget,
} from '../../contract/runtime-owner.ts';
import type { LogSource } from '../../log-follow/source.ts';
import type { RuntimeEffectDriver } from '../operation/operation-driver.ts';
import type { RuntimeTargetLogSlice } from '../owner/owner-outcomes.ts';
import type { ObservedTargetListing } from '../target/observed-targets.ts';

type RuntimeAdapterResult = {
  status: 'ready' | 'reused' | 'stopped' | 'unknown' | 'failed';
  identity: RuntimeObservedIdentity | null;
  reason: string | null;
};
export type RuntimeAdapterObservation =
  | { status: 'running'; identity: RuntimeObservedIdentity }
  | { status: 'stopped'; identity: null }
  | { status: 'unknown'; identity: null; reason: string };

export interface RuntimeTargetAdapter<TTarget extends RuntimeTarget = RuntimeTarget> {
  observe?(input: {
    action: RuntimeAction;
    target: TTarget;
    signal: AbortSignal;
  }): Promise<RuntimeAdapterObservation>;
  /**
   * What this driver sees running, without being told any names.
   *
   * Every other method answers about a target it is GIVEN, and the name came
   * from something declared — which is why a target nobody declared had no
   * address at all while this same driver was offering to read its logs. An
   * adapter that has not learnt to enumerate simply does not implement this, and
   * the surface says `unsupported` with the driver's name rather than answering
   * with an empty list: an empty list states that nothing is running.
   */
  listObserved?(input: { signal: AbortSignal }): Promise<ObservedTargetListing>;
  start(input: {
    action: RuntimeAction;
    target: TTarget;
    definition: RuntimeDefinition;
    definitionId: string;
    operationId: string;
    actionId: string;
    signal: AbortSignal;
  }): Promise<RuntimeAdapterResult>;
  stop(input: {
    action: RuntimeAction;
    target: TTarget;
    identity: RuntimeObservedIdentity;
    force: boolean;
    signal: AbortSignal;
  }): Promise<RuntimeAdapterResult>;
  /**
   * Where this target's own output is, per channel, when the kind can say.
   *
   * The kind that already knows how to observe, start and stop a target is the
   * one that knows where it writes: launchd keeps the paths in the plist,
   * systemd answers through the journal or unit StandardOutput, a container
   * engine through its own logs. Answering this elsewhere would mean learning
   * those ways a second time. An adapter that cannot say returns nothing and
   * the surface reports the channel unsupported rather than an empty page.
   */
  logSources?(input: {
    target: TTarget;
    signal: AbortSignal;
  }): Promise<Partial<Record<'out' | 'err' | 'combined', string>>>;
  /**
   * The same page, for a kind whose source is not a file.
   *
   * systemd hands out its own cursor and seeks to it; a container engine answers by
   * time. Mapping either onto a byte offset would be inventing a position, so the
   * kind answers the whole page itself and maps its native cursor into the same
   * opaque token. A kind that has files implements `logSources` instead and the
   * surface reads them; nothing outside knows which of the two happened.
   */
  readLog?(input: {
    target: TTarget;
    stream: 'out' | 'err' | 'combined';
    after?: string | undefined;
    maxBytes: number;
    maxLines: number;
    secrets?: readonly string[];
    declaredSecretNames?: number;
    /** Told where this page came from, so that a reader who follows the log is woken by that source. */
    onSource?: (source: LogSource) => void;
    signal: AbortSignal;
  }): Promise<RuntimeTargetLogSlice>;
}

type AdapterMap = Partial<
  Record<RuntimeTarget['kind'], RuntimeTargetAdapter<RuntimeTarget>>
>;

/**
 * Dispatch by the declared manager kind. There is intentionally no PID/name/port fallback:
 * an absent adapter is unsupported before an OS effect, not permission to guess an owner.
 */
export function createRuntimeEffectDriver(adapters: AdapterMap): RuntimeEffectDriver {
  return {
    async observe(action) {
      const adapter = adapters[action.target.kind];
      if (!adapter?.observe)
        return {
          status: 'unknown',
          identity: null,
          reason: `${action.target.kind} adapter cannot observe an exact owner identity`,
        };
      return adapter.observe({
        action,
        target: action.target,
        signal: new AbortController().signal,
      });
    },
    async start(input) {
      const adapter = adapters[input.action.target.kind];
      if (!adapter)
        return {
          status: 'failed',
          identity: null,
          reason: `${input.action.target.kind} adapter is not installed`,
        };
      const result = await adapter.start({ ...input, target: input.action.target });
      if (result.status === 'stopped')
        return {
          status: 'failed',
          identity: result.identity,
          reason: 'start adapter returned stopped',
        };
      return { status: result.status, identity: result.identity, reason: result.reason };
    },
    async stop(input) {
      const adapter = adapters[input.action.target.kind];
      if (!adapter)
        return {
          status: 'failed',
          reason: `${input.action.target.kind} adapter is not installed`,
        };
      const result = await adapter.stop({ ...input, target: input.action.target });
      return {
        status:
          result.status === 'stopped'
            ? 'stopped'
            : result.status === 'unknown'
              ? 'unknown'
              : 'failed',
        reason: result.reason,
      };
    },
  };
}

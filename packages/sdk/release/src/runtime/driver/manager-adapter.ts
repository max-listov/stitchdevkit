import type {
  RuntimeObservedIdentity,
  RuntimeTarget,
} from '../../contract/runtime-owner.ts';
import type { ObservedTargetListing } from '../target/observed-targets.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';

type ManagerTarget = Extract<
  RuntimeTarget,
  { kind: 'pm2' | 'systemd' | 'container' | 'launchd' }
>;

export type ManagerObservation =
  | {
      status: 'running';
      startToken: string;
      invocation: string | null;
      startedAt: string | null;
    }
  | { status: 'stopped' }
  | { status: 'unknown'; reason: string };

/**
 * Add lifecycle to an existing manager without becoming a second supervisor.
 * Observe-before-effect and observe-after-effect are mandatory; stop never means disable.
 */
export function createDelegatedManagerAdapter<TTarget extends ManagerTarget>(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  identity: (target: TTarget) => string;
  observe: (target: TTarget, signal: AbortSignal) => Promise<ManagerObservation>;
  start: (target: TTarget, signal: AbortSignal) => Promise<void>;
  stop: (target: TTarget, signal: AbortSignal) => Promise<void>;
  forceStop?: (target: TTarget, signal: AbortSignal) => Promise<void>;
  /** Where this manager says the target writes, per channel, when it can say. */
  logSources?: (input: {
    target: TTarget;
    signal: AbortSignal;
  }) => Promise<Partial<Record<'out' | 'err' | 'combined', string>>>;
  /** For a kind whose source is not a file; see the driver interface. */
  readLog?: RuntimeTargetAdapter<TTarget>['readLog'];
  /** What this manager sees without being told any names; see the interface. */
  listObserved?: (signal: AbortSignal) => Promise<ObservedTargetListing>;
}): RuntimeTargetAdapter<TTarget> {
  const observedIdentity = async (
    target: TTarget,
    observed: Extract<ManagerObservation, { status: 'running' }>,
  ): Promise<RuntimeObservedIdentity> => ({
    nodeId: input.nodeId,
    bootId: await input.bootId(),
    targetIdentity: input.identity(target),
    startToken: observed.startToken,
    managerInvocation: observed.invocation,
    startedAt: observed.startedAt,
  });
  const listObserved = input.listObserved;
  return {
    ...(input.logSources ? { logSources: input.logSources } : {}),
    ...(input.readLog ? { readLog: input.readLog } : {}),
    ...(listObserved
      ? { listObserved: ({ signal }: { signal: AbortSignal }) => listObserved(signal) }
      : {}),
    async observe({
      target,
      signal,
    }): Promise<
      | { status: 'running'; identity: RuntimeObservedIdentity }
      | { status: 'stopped'; identity: null }
      | { status: 'unknown'; identity: null; reason: string }
    > {
      const observed = await input.observe(target, signal);
      if (observed.status === 'unknown')
        return { status: 'unknown', identity: null, reason: observed.reason };
      if (observed.status === 'stopped') return { status: 'stopped', identity: null };
      return {
        status: 'running',
        identity: await observedIdentity(target, observed),
      };
    },
    async start({ target, signal }) {
      const before = await input.observe(target, signal);
      if (before.status === 'unknown')
        return { status: 'unknown', identity: null, reason: before.reason };
      if (before.status === 'running')
        return {
          status: 'reused',
          identity: await observedIdentity(target, before),
          reason: null,
        };
      await input.start(target, signal);
      const after = await input.observe(target, signal);
      if (after.status === 'running')
        return {
          status: 'ready',
          identity: await observedIdentity(target, after),
          reason: null,
        };
      return {
        status: after.status === 'unknown' ? 'unknown' : 'failed',
        identity: null,
        reason:
          after.status === 'unknown' ? after.reason : 'manager did not confirm running',
      };
    },
    async stop({ target, identity, force, signal }) {
      if (
        identity.nodeId !== input.nodeId ||
        identity.bootId !== (await input.bootId()) ||
        identity.targetIdentity !== input.identity(target)
      )
        return { status: 'failed', identity: null, reason: 'stale-manager-identity' };
      const before = await input.observe(target, signal);
      if (before.status === 'unknown')
        return { status: 'unknown', identity: null, reason: before.reason };
      if (before.status === 'stopped')
        return { status: 'stopped', identity: null, reason: null };
      if (
        before.startToken !== identity.startToken ||
        before.invocation !== identity.managerInvocation
      )
        return { status: 'failed', identity: null, reason: 'manager-instance-changed' };
      if (force) {
        if (!input.forceStop)
          return { status: 'failed', identity: null, reason: 'force-stop-unsupported' };
        await input.forceStop(target, signal);
      } else await input.stop(target, signal);
      const after = await input.observe(target, signal);
      if (after.status === 'stopped')
        return { status: 'stopped', identity: null, reason: null };
      return {
        status: after.status === 'unknown' ? 'unknown' : 'failed',
        identity: null,
        reason:
          after.status === 'unknown'
            ? after.reason
            : 'manager did not confirm stopped; restart policy may require a separate disable plan',
      };
    },
  };
}

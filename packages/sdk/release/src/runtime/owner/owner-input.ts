import type { AppsControlAnswer, AppsControlCall } from '../../apps-control/contract.ts';
import type { RuntimeDefinition, RuntimeResource } from '../../contract/runtime-owner.ts';
import type { DevStandPinOutcome } from '../../node/dev-stands/contract.ts';
import type { NodeJobOwner } from '../../node/job/node-job.ts';
import type { RuntimeOperationOwner } from '../operation/operation.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import type { NodeJobEventHub, RuntimeEventHub } from '../target/events.ts';
import type { RuntimeExternalCloseOwner } from '../target/external-close.ts';
import type { ObservedTargetsPage } from '../target/observed-targets.ts';
import type {
  RuntimeCapability,
  RuntimePlanObservation,
  RuntimeRemoteObservation,
} from '../target/plan.ts';
import type { RuntimeTargetLogStream } from './owner-inputs.ts';
import type { RuntimeLogSlice, RuntimeTargetLogSlice } from './owner-outcomes.ts';

/** What a node hands the runtime owner: the catalog, the operations, and whatever it was given to observe, open and log. */
export interface RuntimeOwnerInput {
  nodeId: string;
  bootId: string;
  catalog: RuntimeCatalogOwner;
  operations: RuntimeOperationOwner;
  events: RuntimeEventHub;
  capabilities: readonly RuntimeCapability[];
  /**
   * What each driver sees, asked without a name.
   *
   * Optional because a node that has not been given the drivers to ask cannot
   * answer, and saying so is better than answering with an empty page: an empty
   * page states that nothing runs here.
   */
  observedTargets?: (signal: AbortSignal) => Promise<ObservedTargetsPage>;
  observe?: (
    definition: RuntimeDefinition,
  ) => Promise<ReadonlyMap<string, RuntimePlanObservation>>;
  observeRemote?: (
    definition: RuntimeDefinition,
  ) => Promise<ReadonlyMap<string, RuntimeRemoteObservation>>;
  /**
   * Whether anyone is listening on a port, asked of the kernel rather than of the
   * port itself.
   *
   * Optional, and absent means the question is not asked — which is honest: a node
   * that cannot read who holds a port must not report a conflict it did not
   * measure. Present, it turns a declared fixed port from a value nothing read into
   * a refusal before the start.
   */
  probePort?: (port: number) => Promise<'free' | 'occupied'>;
  logs?: (input: {
    operationId: string;
    actionId: string;
    after?: string;
    maxBytes: number;
    maxLines: number;
  }) => Promise<RuntimeLogSlice>;
  targetLogs?: (
    input: {
      definitionId?: string | undefined;
      actionId?: string | undefined;
      observationId?: string | undefined;
      stream: RuntimeTargetLogStream;
      after?: string;
      from?: 'start' | 'end';
      maxBytes: number;
      maxLines: number;
    },
    signal: AbortSignal,
  ) => Promise<RuntimeTargetLogSlice>;
  /** The pages of `targetLogs`, each when the log has something new; the caller bounds how many it holds. */
  followTargetLogs?: (
    input: {
      caller: string;
      definitionId?: string | undefined;
      actionId?: string | undefined;
      observationId?: string | undefined;
      stream: RuntimeTargetLogStream;
      after?: string | undefined;
      from?: 'start' | 'end' | undefined;
      maxBytes: number;
      maxLines: number;
    },
    signal: AbortSignal,
  ) => AsyncIterable<RuntimeTargetLogSlice>;
  externalClose?: RuntimeExternalCloseOwner;
  /**
   * The long work this node was declared able to run, if any.
   *
   * Optional, and the absence is a statement rather than a gap: a node declaring no
   * job runs none, its catalog is empty, and every start is refused by name. That is
   * the honest default — the alternative would be a node that can be asked to run
   * something because the code exists, which is authority arriving from a package
   * instead of from a declaration.
   */
  jobs?: {
    owner: NodeJobOwner;
    events: NodeJobEventHub;
  };
  devStands?: {
    pin: (input: {
      standId: string;
      until: string;
      reason: string;
      setBy: string;
    }) => Promise<DevStandPinOutcome>;
    unpin: (input: { standId: string }) => Promise<DevStandPinOutcome>;
  };
  /** Control of the node's dev stands and quick runs by DevKit's methods; absent, it is not offered. */
  appsControl?: (
    input: AppsControlCall & { readonly caller: string },
  ) => Promise<AppsControlAnswer>;
  open?: (input: {
    operationId: string;
    runId: string;
    resource: RuntimeResource;
    endpoint: RuntimeResource['endpoints'][number];
    viewer: 'browser' | 'copy';
  }) => Promise<unknown>;
}

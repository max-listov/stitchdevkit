import { AppError } from 'stitchkit/server';
import type { AppsControlAnswer, AppsControlCall } from '../../apps-control/contract.ts';
import type { RuntimeDefinition } from '../../contract/runtime-owner.ts';
import { DevStandPinOutcomeSchema } from '../../node/dev-stands/contract.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import type { ObservedTargetsPage } from '../target/observed-targets.ts';
import { RuntimePlanError } from '../target/plan.ts';
import { runtimeOwnerCapabilities } from './owner-capabilities.ts';
import { openRuntimeEndpoint } from './owner-endpoints.ts';
import { createRuntimeExecutions } from './owner-executions.ts';
import type { RuntimeOwnerInput } from './owner-input.ts';
import type { RuntimeTargetLogStream } from './owner-inputs.ts';
import { runtimeOwnerJobs } from './owner-jobs.ts';
import {
  RuntimeExternalCloseSchema,
  RuntimeExternalReviewSchema,
  RuntimeLogSliceSchema,
  RuntimePlanOutcomeSchema,
  RuntimeTargetLogSliceSchema,
} from './owner-outcomes.ts';
import { createRuntimePlanner } from './owner-planning.ts';
import { createRuntimePreviews } from './owner-previews.ts';

export function createRuntimeOwner(input: RuntimeOwnerInput) {
  let mutationTail = Promise.resolve();
  async function withMutationLock<T>(effect: () => Promise<T>): Promise<T> {
    const previous = mutationTail;
    let release = () => {};
    mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await effect();
    } finally {
      release();
    }
  }
  const find = async (definitionId: string) =>
    (await input.catalog.describe(definitionId)).definition;
  const plan = createRuntimePlanner(input);
  const previews = createRuntimePreviews({ catalog: input.catalog, plan });
  const executions = createRuntimeExecutions({
    catalog: input.catalog,
    operations: input.operations,
    plan,
    previews,
    mutate: withMutationLock,
  });
  return {
    capabilities: async () =>
      runtimeOwnerCapabilities({
        nodeId: input.nodeId,
        bootId: input.bootId,
        drivers: input.capabilities,
        open: input.open !== undefined,
        logs: input.logs !== undefined,
        externalClose: input.externalClose !== undefined,
      }),
    list: () => input.catalog.list(),
    observedTargets: async (
      signal: AbortSignal = AbortSignal.timeout(120_000),
    ): Promise<ObservedTargetsPage> =>
      input.observedTargets
        ? await input.observedTargets(signal)
        : {
            schema: 'runtime-observed-targets/v1',
            nodeId: input.nodeId,
            bootId: input.bootId,
            observedAt: new Date().toISOString(),
            /*
             * No drivers rather than no targets. A node assembled without the
             * ability to enumerate says which drivers it could not ask by saying
             * nothing about any of them; a reader that finds an empty list of
             * drivers knows the question was not answered, where an empty list of
             * targets would have looked like an answer.
             */
            drivers: [],
          },
    describe: (definitionId: string) => input.catalog.describe(definitionId),
    search: (query: string) => input.catalog.search(query),
    register: (expectedCatalogRevision: number, definition: RuntimeDefinition) =>
      withMutationLock(() => input.catalog.register(expectedCatalogRevision, definition)),
    update: (expectedCatalogRevision: number, definition: RuntimeDefinition) =>
      withMutationLock(() => input.catalog.update(expectedCatalogRevision, definition)),
    remove: (
      expectedCatalogRevision: number,
      definitionId: string,
      expectedDefinitionRevision: number,
    ) =>
      withMutationLock(() =>
        input.catalog.remove(
          expectedCatalogRevision,
          definitionId,
          expectedDefinitionRevision,
        ),
      ),
    propose: (proposal: Parameters<RuntimeCatalogOwner['propose']>[0]) =>
      withMutationLock(() => input.catalog.propose(proposal)),
    externalCloseReview: (targetId: string, observationId: string) =>
      input.externalClose
        ? input.externalClose.review(targetId, observationId)
        : Promise.resolve(
            RuntimeExternalReviewSchema.parse({
              status: 'not-found',
              reason: 'external target observation is not configured on this node',
            }),
          ),
    externalClose: (intentId: string, force: boolean) =>
      input.externalClose
        ? input.externalClose.close(intentId, force)
        : Promise.resolve(
            RuntimeExternalCloseSchema.parse({
              status: 'not-found',
              reason: 'external target observation is not configured on this node',
            }),
          ),
    externalCloseTarget: (intentId: string) =>
      input.externalClose?.target(intentId) ?? null,
    async plan(definitionId: string, expectedDefinitionRevision: number) {
      const definition = await find(definitionId);
      if (!definition)
        return RuntimePlanOutcomeSchema.parse({
          status: 'not-found',
          reason: 'runtime definition does not exist',
        });
      if (definition.revision !== expectedDefinitionRevision)
        return RuntimePlanOutcomeSchema.parse({
          status: 'stale-definition',
          reason: `expected definition revision ${expectedDefinitionRevision}; current revision is ${definition.revision}`,
        });
      try {
        return RuntimePlanOutcomeSchema.parse({
          status: 'ok',
          plan: await plan(definition),
        });
      } catch (error) {
        return RuntimePlanOutcomeSchema.parse({
          status: 'invalid',
          reason: error instanceof RuntimePlanError ? error.message : String(error),
        });
      }
    },
    previewTransition: previews.previewTransition,
    previewRestart: previews.previewRestart,
    ...executions,
    operation: (operationId: string) => input.operations.lookup(operationId),
    open: (request: Parameters<typeof openRuntimeEndpoint>[1]) =>
      openRuntimeEndpoint(input, request),
    logs: (request: {
      operationId: string;
      actionId: string;
      after?: string;
      maxBytes: number;
      maxLines: number;
    }) =>
      input.logs
        ? input.logs(request)
        : Promise.resolve(
            RuntimeLogSliceSchema.parse({
              schema: 'runtime-log-slice/v1',
              status: 'not-found',
            }),
          ),
    targetLogs: (
      request: {
        definitionId?: string | undefined;
        actionId?: string | undefined;
        observationId?: string | undefined;
        stream: RuntimeTargetLogStream;
        after?: string;
        from?: 'start' | 'end';
        maxBytes: number;
        maxLines: number;
      },
      signal: AbortSignal = AbortSignal.timeout(30_000),
    ) =>
      input.targetLogs
        ? input.targetLogs(request, signal)
        : Promise.resolve(
            RuntimeTargetLogSliceSchema.parse({
              schema: 'runtime-target-log-slice/v1',
              status: 'unsupported',
              stream: request.stream,
              reason: 'this node serves no target log follow',
            }),
          ),
    followTargetLogs: (
      request: Parameters<NonNullable<RuntimeOwnerInput['followTargetLogs']>>[0],
      signal: AbortSignal,
    ) => {
      if (!input.followTargetLogs)
        throw new AppError('LOG_FOLLOW_UNAVAILABLE', {
          message: 'this node serves no log subscriptions',
          status: 503,
        });
      return input.followTargetLogs(request, signal);
    },
    ...runtimeOwnerJobs(input),
    pinDevStand: (request: {
      standId: string;
      until: string;
      reason: string;
      setBy: string;
    }) =>
      input.devStands
        ? input.devStands.pin(request)
        : Promise.resolve(
            DevStandPinOutcomeSchema.parse({
              status: 'unavailable',
              standId: request.standId,
              reason: 'dev stands management is not configured on this node',
            }),
          ),
    unpinDevStand: (request: { standId: string }) =>
      input.devStands
        ? input.devStands.unpin(request)
        : Promise.resolve(
            DevStandPinOutcomeSchema.parse({
              status: 'unavailable',
              standId: request.standId,
              reason: 'dev stands management is not configured on this node',
            }),
          ),
    controlApps: (request: AppsControlCall & { readonly caller: string }) =>
      input.appsControl
        ? input.appsControl(request)
        : Promise.resolve<AppsControlAnswer>({
            status: 'unsupported',
            detail: 'this node offers no application control',
          }),
    cancel: (operationId: string) => input.operations.cancel(operationId),
    async observe(
      operationId: string,
      afterSequence: number | undefined,
      signal: AbortSignal,
    ) {
      const operation = await input.operations.lookup(operationId);
      if (!operation) throw new Error('runtime-operation-not-found');
      return input.events.observe({
        operation,
        ...(afterSequence === undefined ? {} : { afterSequence }),
        signal,
      });
    },
  };
}
export type RuntimeOwner = ReturnType<typeof createRuntimeOwner>;

import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  type RuntimeDefinition,
  runtimeResourcesFromDefinition,
} from '../../contract/runtime-owner.ts';
import { createKeyedLock } from '../target/keyed-lock.ts';
import type { RuntimePlan } from '../target/plan.ts';
import type { RuntimeEffectDriver } from './operation-driver.ts';
import { runAcceptedOperation } from './operation-execution.ts';
import {
  type RuntimeOperation,
  RuntimeOperationSchema,
  type RuntimeOperationStore,
} from './operation-store.ts';

type EventSink = (operation: RuntimeOperation) => void | Promise<void>;

type RuntimeAcceptOutcome =
  | { status: 'accepted'; operation: RuntimeOperation }
  | { status: 'idempotency-conflict'; operation: RuntimeOperation };

export function createRuntimeOperationOwner(input: {
  store: RuntimeOperationStore;
  driver: RuntimeEffectDriver;
  now?: () => Date;
  onChange?: EventSink;
}) {
  const now = () => (input.now?.() ?? new Date()).toISOString();
  const controllers = new Map<string, AbortController>();
  const withTargetLock = createKeyedLock();
  const withRequestLock = createKeyedLock();

  async function save(operation: RuntimeOperation) {
    const next = RuntimeOperationSchema.parse({
      ...operation,
      sequence: operation.sequence + 1,
      updatedAt: now(),
    });
    await input.store.put(next);
    await input.onChange?.(next);
    return next;
  }

  async function execute(
    operationId: string,
    definition: RuntimeDefinition,
    plan: RuntimePlan,
  ) {
    const controller = new AbortController();
    controllers.set(operationId, controller);
    const accepted = await input.store.get(operationId);
    if (accepted?.status !== 'accepted') return;
    await runAcceptedOperation({
      services: { driver: input.driver, save, withTargetLock, now },
      controller,
      accepted,
      definition,
      plan,
    });
    controllers.delete(operationId);
  }

  return {
    async accept(inputValue: {
      requestId: string;
      definition: RuntimeDefinition;
      plan: RuntimePlan;
      requestDigest?: string;
      deferExecution?: boolean;
      catalogTransition?: {
        expectedCatalogRevision: number;
        fromDefinitionRevision: number;
        previewDigest: string;
      };
    }): Promise<RuntimeAcceptOutcome> {
      return withRequestLock<RuntimeAcceptOutcome>(inputValue.requestId, async () => {
        const requestDigest =
          inputValue.requestDigest ??
          canonicalDigest({
            definitionId: inputValue.definition.id,
            planDigest: inputValue.plan.digest,
          });
        const prior = await input.store.findRequest(inputValue.requestId);
        if (prior)
          return prior.requestDigest === requestDigest
            ? { status: 'accepted', operation: prior }
            : { status: 'idempotency-conflict', operation: prior };
        const at = now();
        const operation = RuntimeOperationSchema.parse({
          schema: 'runtime-operation/v1',
          operationId: randomUUID(),
          requestId: inputValue.requestId,
          requestDigest,
          planDigest: inputValue.plan.digest,
          definitionId: inputValue.definition.id,
          definitionRevision: inputValue.definition.revision,
          definition: inputValue.definition,
          plan: inputValue.plan,
          ...(inputValue.catalogTransition
            ? { catalogTransition: inputValue.catalogTransition }
            : {}),
          run: {
            schema: 'runtime-run/v1',
            runId: randomUUID(),
            definitionId: inputValue.definition.id,
            definitionRevision: inputValue.definition.revision,
            planDigest: inputValue.plan.digest,
            resources: runtimeResourcesFromDefinition(inputValue.definition),
            createdAt: at,
          },
          status: 'accepted',
          sequence: 0,
          phases: inputValue.plan.steps.map((step) => ({
            actionId: step.actionId,
            phase: 'pending',
            acquired: false,
            identity: null,
            reason: step.blockedReason,
            updatedAt: at,
          })),
          cancelRequested: false,
          createdAt: at,
          updatedAt: at,
        });
        await input.store.put(operation);
        await input.onChange?.(operation);
        if (!inputValue.deferExecution)
          void execute(operation.operationId, inputValue.definition, inputValue.plan);
        return { status: 'accepted', operation };
      });
    },
    lookup: (operationId: string) => input.store.get(operationId),
    lookupRequest: (requestId: string) => input.store.findRequest(requestId),
    listUnsettled: () => input.store.listUnsettled(),
    async resumeAccepted(operationId: string) {
      const operation = await input.store.get(operationId);
      if (operation?.status !== 'accepted') return operation;
      if (!operation.definition || !operation.plan)
        return save({
          ...operation,
          status: 'unknown',
          phases: operation.phases.map((phase) => ({
            ...phase,
            phase: 'unknown',
            reason: 'accepted operation predates resumable definition and plan evidence',
            updatedAt: now(),
          })),
        });
      void execute(operation.operationId, operation.definition, operation.plan);
      return operation;
    },
    async abandonAccepted(operationId: string, reason: string) {
      const operation = await input.store.get(operationId);
      if (operation?.status !== 'accepted') return operation;
      return save({
        ...operation,
        status: 'unknown',
        phases: operation.phases.map((phase) => ({
          ...phase,
          phase: 'unknown',
          reason,
          updatedAt: now(),
        })),
      });
    },
    async cancel(operationId: string) {
      const operation = await input.store.get(operationId);
      if (!operation) return null;
      controllers.get(operationId)?.abort();
      return save({ ...operation, cancelRequested: true });
    },
    /** Recovery never replays an unknown OS write. Accepted/running effects become visible unknowns. */
    async recover(operationId: string) {
      const operation = await input.store.get(operationId);
      if (!operation || !['accepted', 'running'].includes(operation.status))
        return operation;
      return save({
        ...operation,
        status: 'unknown',
        phases: operation.phases.map((phase) =>
          phase.phase === 'effect-started'
            ? {
                ...phase,
                phase: 'unknown',
                reason: 'owner restarted after effect began; observe before retry',
                updatedAt: now(),
              }
            : phase,
        ),
      });
    },
    async recoverAll() {
      const recovered: RuntimeOperation[] = [];
      for (const operation of await input.store.listUnsettled()) {
        const result = await this.recover(operation.operationId);
        if (result) recovered.push(result);
      }
      return recovered;
    },
  };
}

export type RuntimeOperationOwner = ReturnType<typeof createRuntimeOperationOwner>;

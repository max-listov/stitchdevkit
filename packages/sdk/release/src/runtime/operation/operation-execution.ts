import type {
  RuntimeDefinition,
  RuntimeObservedIdentity,
} from '../../contract/runtime-owner.ts';
import type { RuntimePlan } from '../target/plan.ts';
import type { RuntimeEffectDriver } from './operation-driver.ts';
import type { RuntimeOperation } from './operation-store.ts';

type Step = RuntimePlan['steps'][number];

type RuntimeExecutionResult = {
  step: Step;
  status: 'ready' | 'reused' | 'stopped' | 'unknown' | 'failed';
  identity: RuntimeObservedIdentity | null;
  reason: string | null;
};

/** What the owner lends one execution: the driver, the durable write and the target lock. */
export interface ExecutionServices {
  driver: RuntimeEffectDriver;
  save(operation: RuntimeOperation): Promise<RuntimeOperation>;
  withTargetLock<T>(key: string, effect: () => Promise<T>): Promise<T>;
  now(): string;
}

/**
 * One accepted operation while it runs.
 *
 * `operation` is replaced by every durable write and read by the next one, so the
 * steps of a wave that run together all build on the latest saved record.
 */
interface Execution {
  readonly services: ExecutionServices;
  readonly controller: AbortController;
  readonly operationId: string;
  readonly definition: RuntimeDefinition;
  readonly plan: RuntimePlan;
  readonly actionById: Map<string, RuntimeDefinition['actions'][number]>;
  readonly requiredByAction: Map<string, boolean>;
  readonly acquired: string[];
  operation: RuntimeOperation;
  requiredFailure: boolean;
}

async function markEffectStarted(execution: Execution, actionId: string) {
  const { services } = execution;
  execution.operation = await services.save({
    ...execution.operation,
    phases: execution.operation.phases.map((phase) =>
      phase.actionId === actionId
        ? { ...phase, phase: 'effect-started', updatedAt: services.now() }
        : phase,
    ),
  });
}

function startOf(
  execution: Execution,
  step: Step,
  action: RuntimeDefinition['actions'][number],
) {
  return execution.services.driver.start({
    action,
    definition: execution.definition,
    definitionId: execution.definition.id,
    operationId: execution.operationId,
    actionId: step.actionId,
    signal: execution.controller.signal,
  });
}

/** A stop, or a stop followed by a start when the plan says restart. */
async function stopStep(
  execution: Execution,
  step: Step,
  action: RuntimeDefinition['actions'][number],
): Promise<RuntimeExecutionResult> {
  const { services, controller } = execution;
  if (!step.observedIdentity)
    return {
      step,
      status: 'failed',
      identity: null,
      reason: 'stop plan has no observed owner identity',
    };
  const observedIdentity = step.observedIdentity;
  if (step.effect === 'restart') await markEffectStarted(execution, step.actionId);
  return services.withTargetLock(step.targetDigest, async () => {
    const stopped = await services.driver.stop({
      action,
      identity: observedIdentity,
      force: false,
      signal: controller.signal,
    });
    if (step.effect === 'restart' && stopped.status === 'stopped') {
      const started = await startOf(execution, step, action);
      return { step, ...started };
    }
    return {
      step,
      status:
        stopped.status === 'stopped'
          ? 'stopped'
          : stopped.status === 'unknown'
            ? 'unknown'
            : 'failed',
      identity: observedIdentity,
      reason: stopped.reason,
    };
  });
}

async function runStep(
  execution: Execution,
  step: Step,
): Promise<RuntimeExecutionResult> {
  const action = execution.actionById.get(step.actionId);
  if (!action) throw new Error(`runtime-action-missing:${step.actionId}`);
  if (step.effect === 'blocked')
    return { step, status: 'failed', identity: null, reason: step.blockedReason };
  if (step.effect === 'reuse')
    return { step, status: 'reused', identity: step.observedIdentity, reason: null };
  if (step.effect === 'keep-stopped')
    return { step, status: 'ready', identity: null, reason: null };
  if (step.effect === 'stop' || step.effect === 'restart')
    return stopStep(execution, step, action);
  await markEffectStarted(execution, step.actionId);
  return execution.services
    .withTargetLock(step.targetDigest, () => startOf(execution, step, action))
    .then((result) => ({ step, ...result }));
}

async function recordResult(execution: Execution, result: RuntimeExecutionResult) {
  const { services } = execution;
  const required = execution.requiredByAction.get(result.step.actionId) ?? true;
  const successful =
    result.status === 'ready' ||
    result.status === 'reused' ||
    result.status === 'stopped';
  if (!successful && required) execution.requiredFailure = true;
  const acquired = result.status === 'ready' && result.step.ownership === 'owned';
  if (acquired) execution.acquired.push(result.step.actionId);
  execution.operation = await services.save({
    ...execution.operation,
    phases: execution.operation.phases.map((phase) =>
      phase.actionId === result.step.actionId
        ? {
            ...phase,
            phase: result.status,
            acquired,
            identity: result.identity,
            reason: result.reason,
            updatedAt: services.now(),
          }
        : phase,
    ),
  });
}

/** The steps of one wave, a bounded batch at a time. */
async function runWave(execution: Execution, wave: number) {
  const steps = execution.plan.steps.filter((step) => step.wave === wave);
  const { maxParallel } = execution.plan;
  for (let offset = 0; offset < steps.length; offset += maxParallel) {
    const batch = steps.slice(offset, offset + maxParallel);
    const results = await Promise.all(batch.map((step) => runStep(execution, step)));
    for (const result of results) await recordResult(execution, result);
  }
}

/** What a failed or cancelled operation acquired is stopped again, newest first. */
async function compensate(execution: Execution) {
  const { services } = execution;
  for (const actionId of execution.acquired.reverse()) {
    const action = execution.actionById.get(actionId);
    const phase = execution.operation.phases.find((entry) => entry.actionId === actionId);
    if (!action || !phase?.identity) continue;
    const result = await services.driver.stop({
      action,
      identity: phase.identity,
      force: false,
      signal: new AbortController().signal,
    });
    execution.operation = await services.save({
      ...execution.operation,
      phases: execution.operation.phases.map((entry) =>
        entry.actionId === actionId
          ? {
              ...entry,
              phase: result.status === 'stopped' ? 'compensated' : 'unknown',
              reason: result.reason,
              updatedAt: services.now(),
            }
          : entry,
      ),
    });
  }
}

function settledStatus(execution: Execution): RuntimeOperation['status'] {
  const { phases } = execution.operation;
  if (phases.some((phase) => phase.phase === 'unknown')) return 'unknown';
  if (execution.controller.signal.aborted) return 'cancelled';
  if (execution.requiredFailure) return 'failed';
  return phases.some((phase) => phase.phase === 'failed') ? 'partial' : 'succeeded';
}

/** Run an accepted operation wave by wave until it settles. */
export async function runAcceptedOperation(input: {
  services: ExecutionServices;
  controller: AbortController;
  accepted: RuntimeOperation;
  definition: RuntimeDefinition;
  plan: RuntimePlan;
}): Promise<void> {
  const { services, controller, definition, plan } = input;
  const requiredByAction = new Map<string, boolean>();
  for (const edge of definition.edges)
    requiredByAction.set(
      edge.to,
      (requiredByAction.get(edge.to) ?? false) || edge.requirement === 'required',
    );
  const execution: Execution = {
    services,
    controller,
    operationId: input.accepted.operationId,
    definition,
    plan,
    actionById: new Map(definition.actions.map((action) => [action.id, action])),
    requiredByAction,
    acquired: [],
    operation: await services.save({ ...input.accepted, status: 'running' }),
    requiredFailure: false,
  };
  for (const wave of [...new Set(plan.steps.map((step) => step.wave))].sort(
    (a, b) => a - b,
  )) {
    if (controller.signal.aborted || execution.requiredFailure) break;
    await runWave(execution, wave);
  }
  if (execution.requiredFailure || controller.signal.aborted) await compensate(execution);
  execution.operation = await services.save({
    ...execution.operation,
    status: settledStatus(execution),
  });
}

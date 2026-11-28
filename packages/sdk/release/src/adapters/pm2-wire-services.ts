import type {
  ReleaseProcessActivationPlan,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import {
  createGenerationWireServiceDriver,
  type GenerationWireServiceDriver,
} from '../node/service/generation-driver.ts';
import { waitForWireSocket } from '../node/service/socket-state.ts';
import type { WireServiceAnswer } from '../node/service/wire-service.ts';
import { WireServiceBindingConflict } from '../node/service/wire-service-fence.ts';
import {
  type GenerationWireService,
  generationWireServices,
  prepareWireServiceSocket,
} from '../node/service/wire-service-generation.ts';
import { type ReleaseProcessSnapshot, sameInstance } from '../process/process-binding.ts';
import { readAuthenticatedPm2PredecessorBinding } from './pm2-predecessor-binding.ts';

function requireAnswer(
  answer: WireServiceAnswer,
  service: string,
  expected: readonly WireServiceAnswer['status'][],
): void {
  if (
    !expected.includes(answer.status) ||
    !('service' in answer) ||
    answer.service !== service
  )
    throw new Error(
      `wire-service-publication-${answer.status}: ${service}${'detail' in answer ? `: ${answer.detail}` : ''}`,
    );
}

export async function checkGenerationWireServices(
  context: Pick<ReleaseProcessContext, 'nodeProfileFile'>,
  bindings: readonly GenerationWireService[],
  supplied?: GenerationWireServiceDriver,
): Promise<void> {
  if (!bindings.length) return;
  const driver = supplied ?? createGenerationWireServiceDriver(context);
  for (const binding of bindings)
    requireAnswer(await driver.check(binding, [binding.fence]), binding.service.id, [
      'would-publish',
    ]);
}

export async function snapshotWireServices(
  context: ReleaseProcessContext,
  snapshots: Readonly<Record<string, ReleaseProcessSnapshot>>,
  selected: readonly string[],
): Promise<GenerationWireService[]> {
  const result: GenerationWireService[] = [];
  for (const name of selected) {
    const generation = snapshots[name]?.runtimeGeneration;
    if (!generation?.process.wireServices?.length) continue;
    const binding = await readAuthenticatedPm2PredecessorBinding(name, generation);
    result.push(...(await generationWireServices(context, name, binding)));
  }
  return result;
}

/** Late cleanup cannot take back a successor that already owns this service. */
export async function withdrawGenerationWireServices(
  context: Pick<ReleaseProcessContext, 'nodeProfileFile'>,
  bindings: readonly GenerationWireService[],
  supplied?: GenerationWireServiceDriver,
  tolerateSuccessor = false,
): Promise<void> {
  if (!bindings.length) return;
  const driver = supplied ?? createGenerationWireServiceDriver(context);
  const failures: unknown[] = [];
  for (const binding of bindings) {
    try {
      requireAnswer(await driver.withdraw(binding), binding.service.id, [
        'withdrawn',
        'not-published',
      ]);
    } catch (error) {
      if (!(tolerateSuccessor && error instanceof WireServiceBindingConflict))
        failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, 'wire-service-withdrawal-failed');
}

export async function preparePm2WireServices(
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationPlan,
  supplied?: GenerationWireServiceDriver,
) {
  const selected = input.selectedProcesses;
  const before = await snapshotWireServices(context, input.before, selected);
  const after: GenerationWireService[] = [];
  for (const name of selected) {
    const binding = input.bindings[name];
    if (!binding) throw new Error(`Process binding is missing: ${name}`);
    after.push(...(await generationWireServices(context, name, binding)));
  }
  if (!before.length && !after.length) return null;
  if (input.targetBindingStrategy !== 'disruptive')
    throw new Error('wire-service-overlap-unsupported');
  const driver = supplied ?? createGenerationWireServiceDriver(context);
  const allowed = (binding: GenerationWireService) => [
    binding.fence,
    ...before
      .filter((entry) => entry.service.id === binding.service.id)
      .map((entry) => entry.fence),
  ];
  for (const binding of [...before, ...after])
    requireAnswer(await driver.check(binding, allowed(binding)), binding.service.id, [
      'would-publish',
    ]);
  for (const binding of after) await prepareWireServiceSocket(binding);
  const published: GenerationWireService[] = [];
  return {
    before,
    after,
    driver,
    async beforeStop(name: string) {
      await withdrawGenerationWireServices(
        context,
        before.filter((binding) => binding.generation.process.name === name),
        driver,
      );
    },
    async publish() {
      for (const binding of after) {
        await waitForWireSocket(binding.socketPath);
        // A command may publish files and then fail writing its journal: cleanup still owns this fence.
        published.push(binding);
        requireAnswer(
          await driver.publish(binding, allowed(binding)),
          binding.service.id,
          ['published'],
        );
      }
      const removed = before.filter(
        (binding) => !after.some((next) => next.service.id === binding.service.id),
      );
      await withdrawGenerationWireServices(context, removed, driver);
    },
    async cleanup() {
      await withdrawGenerationWireServices(context, published, driver, true);
    },
    async restoreUnstopped(current: Readonly<Record<string, ReleaseProcessSnapshot>>) {
      for (const binding of before) {
        const name = binding.generation.process.name;
        const prior = input.before[name];
        const now = current[name];
        if (!prior || !now || now.status !== 'online' || !sameInstance(prior, now))
          continue;
        await waitForWireSocket(binding.socketPath);
        requireAnswer(
          await driver.publish(binding, [binding.fence]),
          binding.service.id,
          ['published'],
        );
      }
    },
  };
}

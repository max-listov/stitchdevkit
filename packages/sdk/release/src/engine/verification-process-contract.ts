import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import type { ProcessActivationEvidence } from '../process/process-activation.ts';
import { assertBindingRoot } from '../process/process-binding-runtime.ts';
import { assertRuntimeGeneration } from '../runtime/generation.ts';
import { readRuntimeGenerationInventory } from '../runtime/generation-read.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';

/** The activated plan and each binding's retained declaration own the serving output contract. */
export async function readVerificationProcessContract(
  options: ReleaseOptions,
  evidence: ProcessActivationEvidence,
  plan: ComponentReleasePlan | null,
) {
  const layout = createReleaseLayout(options);
  const context = {
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    currentLink: layout.currentLink,
  };
  const generations = await readRuntimeGenerationInventory(context, {
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
  });
  const inventories = new Map([[layout.releaseRoot, generations]]);
  const processOutputs =
    plan?.processOutputs ??
    Object.fromEntries(
      Object.entries(generations).map(([name, generation]) => [
        name,
        [...generation.process.outputs].sort(),
      ]),
    );
  const runtimeStatePaths: Record<string, string[]> = {};
  for (const [name, binding] of Object.entries(evidence.bindings)) {
    assertBindingRoot(layout.releasesRoot, { kind: 'Process', name }, binding);
    let inventory = inventories.get(binding.releaseRoot);
    if (!inventory) {
      inventory = await readRuntimeGenerationInventory(context, binding);
      inventories.set(binding.releaseRoot, inventory);
    }
    const generation = inventory[name];
    if (!generation)
      throw new Error(`Historical runtime generation is unproven: ${name}`);
    if (binding.runtimeGeneration) {
      assertRuntimeGeneration(binding.runtimeGeneration, name, binding, layout.stateRoot);
      if (binding.runtimeGeneration.digest !== generation.digest)
        throw new Error(`Process binding runtime declaration differs: ${name}`);
    }
    if (
      canonicalJson([...generation.process.outputs].sort()) !==
      canonicalJson([...(processOutputs[name] ?? [])].sort())
    )
      throw new Error(
        `Process output contract differs from retained declaration: ${name}`,
      );
    runtimeStatePaths[name] = Object.values(inventory).flatMap(
      (entry) => entry.process.runtimeStatePaths,
    );
  }
  return { processOutputs, runtimeStatePaths };
}

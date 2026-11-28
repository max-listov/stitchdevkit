import { canonicalJson } from '../../../src/index.ts';
import { hashOutputTrees } from '../engine/candidate.ts';
import type { RuntimeGeneration } from '../runtime/generation-contract.ts';
import { readRetainedRelease } from '../runtime/generation-read.ts';

/** Read retained proof before mutation, including rows an earlier stop wave already removed. */
export async function readAuthenticatedPm2PredecessorBinding(
  name: string,
  generation: RuntimeGeneration,
) {
  const saved = await readRetainedRelease(generation.releaseRoot);
  const binding = saved?.processActivation?.bindings[name];
  const generations = saved?.runtimeGenerations;
  if (
    !saved ||
    !generations ||
    saved.sha !== generation.sha ||
    generations[name]?.digest !== generation.digest ||
    !binding ||
    binding.sha !== generation.sha ||
    binding.releaseRoot !== generation.releaseRoot ||
    binding.runtimeGeneration?.digest !== generation.digest ||
    canonicalJson(
      await hashOutputTrees(generation.releaseRoot, generation.process.outputs, {
        runtimeStatePaths: Object.values(generations).flatMap(
          (entry) => entry.process.runtimeStatePaths,
        ),
      }),
    ) !== canonicalJson(binding.outputs)
  ) {
    throw new Error(`pm2-predecessor-binding-unproven: ${name}`);
  }
  return binding;
}

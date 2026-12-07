import { canonicalJson } from '../../../src/index.ts';
import { normalizePosixPath } from '../contract/paths.ts';
import { CanonicalAdoptedRuntimeStatePathSchema } from '../contract/stop-exit-policy.ts';
import { hashOutputTrees } from '../engine/candidate.ts';
import type { RuntimeGeneration } from '../runtime/generation-contract.ts';
import { readRetainedRelease } from '../runtime/generation-read.ts';

function normalizeBoundaryPath(value: string): string {
  const normalized = normalizePosixPath(value);
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

function assertAdoptedRuntimeStatePaths(
  adopted: readonly string[],
  generation: RuntimeGeneration,
  refuse: (reason: string) => never,
): void {
  const outputs = generation.process.outputs.map(normalizeBoundaryPath);
  const executable = normalizeBoundaryPath(generation.process.executable);
  for (const entry of adopted) {
    if (!CanonicalAdoptedRuntimeStatePathSchema.safeParse(entry).success) {
      refuse(`invalid adopted runtimeStatePaths entry: ${entry}`);
    }
    const nestedInOutput = outputs.some((output) => {
      if (!entry.startsWith(`${output}/`)) return false;
      const relative = entry.slice(output.length + 1);
      return relative.length > 0 && relative !== '.' && !relative.startsWith('../');
    });
    if (!nestedInOutput) {
      refuse(`adopted runtimeStatePaths entry is outside predecessor outputs: ${entry}`);
    }
    if (executable === entry || executable.startsWith(`${entry}/`)) {
      refuse(`adopted runtimeStatePaths entry cannot cover executable: ${entry}`);
    }
  }
}

/**
 * The outputs whose bytes moved since activation, named.
 *
 * A refusal that named only the process left its reader to recompute the hashes on the host to
 * learn which tree moved: a framework that writes its cache inside a declared output (Next.js,
 * `.next/cache/images`) stops the next release at activation, and nothing said so earlier or said
 * what to declare.
 */
function driftedOutputs(
  observed: Record<string, string>,
  recorded: Record<string, string>,
): string[] {
  return [...new Set([...Object.keys(observed), ...Object.keys(recorded)])]
    .filter((output) => observed[output] !== recorded[output])
    .sort();
}

/** Read retained proof before mutation, including rows an earlier stop wave already removed. */
export async function readAuthenticatedPm2PredecessorBinding(
  name: string,
  generation: RuntimeGeneration,
  options?: { adoptedRuntimeStatePaths?: readonly string[] },
) {
  const refuse = (reason: string): never => {
    throw new Error(`pm2-predecessor-binding-unproven: ${name}; ${reason}`);
  };
  const adoptedRuntimeStatePaths = options?.adoptedRuntimeStatePaths ?? [];
  if (adoptedRuntimeStatePaths.length > 0) {
    assertAdoptedRuntimeStatePaths(adoptedRuntimeStatePaths, generation, refuse);
  }
  const saved = await readRetainedRelease(generation.releaseRoot);
  if (!saved) return refuse(`no retained release in ${generation.releaseRoot}`);
  const binding = saved.processActivation?.bindings[name];
  const generations = saved.runtimeGenerations;
  if (!generations) return refuse('the retained release records no runtime generations');
  if (saved.sha !== generation.sha)
    return refuse(
      `the retained release is ${saved.sha}, the live generation ${generation.sha}`,
    );
  if (generations[name]?.digest !== generation.digest)
    return refuse('the retained runtime generation differs from the live one');
  if (!binding) return refuse('the retained release has no activation binding for it');
  if (
    binding.sha !== generation.sha ||
    binding.releaseRoot !== generation.releaseRoot ||
    binding.runtimeGeneration?.digest !== generation.digest
  )
    return refuse('the activation binding names another generation');
  const predecessorStatePaths = Object.values(generations).flatMap(
    (entry) => entry.process.runtimeStatePaths,
  );
  const observed = await hashOutputTrees(
    generation.releaseRoot,
    generation.process.outputs,
    { runtimeStatePaths: predecessorStatePaths },
  );
  if (canonicalJson(observed) === canonicalJson(binding.outputs)) return binding;
  if (adoptedRuntimeStatePaths.length > 0) {
    const observedWithAdopted = await hashOutputTrees(
      generation.releaseRoot,
      generation.process.outputs,
      {
        runtimeStatePaths: [...predecessorStatePaths, ...adoptedRuntimeStatePaths],
      },
    );
    if (canonicalJson(observedWithAdopted) === canonicalJson(binding.outputs)) {
      return binding;
    }
    return refuse(
      `output tree changed since activation: ${driftedOutputs(observedWithAdopted, binding.outputs).join(', ')} in ${generation.releaseRoot}; a runtime that writes inside a declared output declares that path in runtimeStatePaths`,
    );
  }
  return refuse(
    `output tree changed since activation: ${driftedOutputs(observed, binding.outputs).join(', ')} in ${generation.releaseRoot}; a runtime that writes inside a declared output declares that path in runtimeStatePaths`,
  );
}

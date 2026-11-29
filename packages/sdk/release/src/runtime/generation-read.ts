import { createManagedFileBoundary, ManagedFileError } from 'stitchkit/files';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { readPriorReleaseEnvironmentPrefix } from '../contract/release-environment-prefix.ts';
import {
  type ReleaseProcessBinding,
  ReleaseProcessBindingMapSchema,
} from '../process/process-binding.ts';
import {
  assertRuntimeGeneration,
  createRuntimeGeneration,
  generationEnvironment,
} from './generation.ts';
import {
  type RuntimeGeneration,
  RuntimeGenerationSchema,
} from './generation-contract.ts';

/**
 * What a retained release's `.release.json` says about its processes, read loosely: the file was
 * written by the engine version that made that release, so only these fields are a promise. This
 * is the one schema the runtime and the PM2 adapter read a retained release with.
 */
const RetainedReleaseSchema = z.object({
  sha: GitShaSchema,
  runtimeGenerations: z.record(z.string(), RuntimeGenerationSchema).optional(),
  processActivationIntent: z
    .object({ intendedBindings: ReleaseProcessBindingMapSchema })
    .nullish(),
  processActivation: z.object({ bindings: ReleaseProcessBindingMapSchema }).nullish(),
});

export type RetainedRelease = z.infer<typeof RetainedReleaseSchema>;

/** The retained record of the release at `releaseRoot`, or `null` when it has none yet. */
export async function readRetainedRelease(
  releaseRoot: string,
): Promise<RetainedRelease | null> {
  try {
    return RetainedReleaseSchema.parse(await readJson(releaseRoot, '.release.json'));
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND') return null;
    throw error;
  }
}

/** A release without its record yet is only acceptable as the one being released now. */
function isCurrentRelease(
  context: ReleaseProcessContext,
  binding: { sha: string; releaseRoot: string },
): boolean {
  return binding.sha === context.sha && binding.releaseRoot === context.releaseRoot;
}

function generationOf(
  context: ReleaseProcessContext,
  name: string,
  binding: { sha: string; releaseRoot: string },
  retained: RetainedRelease | null,
): RuntimeGeneration {
  if (!retained) {
    if (isCurrentRelease(context, binding)) return createRuntimeGeneration(context, name);
    throw new Error(`Historical runtime generation is unproven: ${binding.sha}: ${name}`);
  }
  if (retained.sha !== binding.sha)
    throw new Error('Historical runtime generation SHA differs');
  if (!retained.runtimeGenerations)
    throw new Error(`Historical runtime generation is unproven: ${binding.sha}: ${name}`);
  const generation = retained.runtimeGenerations[name];
  if (!generation) throw new Error(`Historical runtime generation is unproven: ${name}`);
  return assertRuntimeGeneration(generation, name, binding, context.stateRoot);
}

/**
 * The environment a generation's bindings carry, from the record that bound it: the caller's
 * expected binding, else the release's intended or retained binding, never the process's own
 * environment.
 */
function bindingEnvironmentOf(
  context: ReleaseProcessContext,
  generation: RuntimeGeneration,
  retained: RetainedRelease | null,
  expected?: ReleaseProcessBinding,
  priorReleasePrefix?: string,
): Record<string, string> {
  const matches = (binding: ReleaseProcessBinding | undefined) =>
    binding?.sha === generation.sha && binding.releaseRoot === generation.releaseRoot;
  const expectedMatches =
    matches(expected) &&
    expected?.releaseEnvironment !== undefined &&
    (priorReleasePrefix === undefined ||
      readPriorReleaseEnvironmentPrefix(expected.releaseEnvironment) ===
        priorReleasePrefix);
  const binding = expectedMatches
    ? expected
    : [
        retained?.processActivationIntent?.intendedBindings[generation.process.name],
        retained?.processActivation?.bindings[generation.process.name],
      ].find(matches);
  if (
    binding?.runtimeGeneration &&
    binding.runtimeGeneration.digest !== generation.digest
  )
    throw new Error(
      `Runtime binding declaration provenance differs: ${generation.process.name}`,
    );
  if (priorReleasePrefix !== undefined) {
    if (
      !binding?.releaseEnvironment ||
      readPriorReleaseEnvironmentPrefix(binding.releaseEnvironment) !== priorReleasePrefix
    )
      throw new Error(
        `Historical release binding prefix is unproven: ${generation.process.name}`,
      );
  }
  return generationEnvironment(
    context,
    generation.process.name,
    {
      sha: generation.sha,
      releaseRoot: generation.releaseRoot,
      runtimeGeneration: generation,
      ...(binding?.releaseEnvironment
        ? { releaseEnvironment: binding.releaseEnvironment }
        : {}),
    },
    priorReleasePrefix ? { allowPriorReleasePrefix: true } : undefined,
  );
}

async function readJson(root: string, relative: string): Promise<unknown> {
  const boundary = await createManagedFileBoundary({
    root,
    maxReadBytes: 16 * 1024 * 1024,
  });
  const source = await boundary.read(relative, {
    rejectSymlinks: true,
    singleLink: true,
    stable: true,
  });
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes));
}

export async function readRuntimeGeneration(
  context: ReleaseProcessContext,
  name: string,
  binding: { sha: string; releaseRoot: string },
): Promise<RuntimeGeneration> {
  return generationOf(
    context,
    name,
    binding,
    await readRetainedRelease(binding.releaseRoot),
  );
}

/**
 * A running process's generation and the binding environment its record proves, from one read
 * of its release's record.
 */
export async function readBoundGeneration(
  context: ReleaseProcessContext,
  name: string,
  binding: { sha: string; releaseRoot: string },
  expected?: ReleaseProcessBinding,
  options?: { priorReleasePrefix?: string },
): Promise<{
  generation: RuntimeGeneration;
  bindingEnvironment: Record<string, string>;
}> {
  const retained = await readRetainedRelease(binding.releaseRoot);
  if (options?.priorReleasePrefix && !retained)
    throw new Error(`Historical runtime generation is unproven: ${binding.sha}: ${name}`);
  const generation = generationOf(context, name, binding, retained);
  return {
    generation,
    bindingEnvironment: bindingEnvironmentOf(
      context,
      generation,
      retained,
      expected,
      options?.priorReleasePrefix,
    ),
  };
}

/** The retained declaration owns its inventory, independently of a future candidate. */
export async function readRuntimeGenerationInventory(
  context: ReleaseProcessContext,
  binding: { sha: string; releaseRoot: string },
): Promise<Record<string, RuntimeGeneration>> {
  let generations: Record<string, RuntimeGeneration>;
  try {
    const retained = await readRetainedRelease(binding.releaseRoot);
    if (retained && retained.sha !== binding.sha)
      throw new Error('Historical runtime generation SHA differs');
    const described = retained?.runtimeGenerations;
    if (!described)
      throw new Error(`Historical runtime generation is unproven: ${binding.sha}`);
    generations = described;
  } catch (error) {
    throw new Error(
      `Historical runtime generation inventory is unproven: ${binding.sha}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  for (const [name, generation] of Object.entries(generations))
    assertRuntimeGeneration(generation, name, binding, context.stateRoot);
  return generations;
}

/**
 * True when `binding.releaseEnvironment` carries a prior release environment prefix that
 * matches the retained `.release.json` record for `binding.sha`.
 */
export async function hasAuthenticatedPriorReleasePrefix(
  processName: string,
  binding: Pick<ReleaseProcessBinding, 'sha' | 'releaseRoot' | 'releaseEnvironment'>,
): Promise<boolean> {
  const priorPrefix = binding.releaseEnvironment
    ? readPriorReleaseEnvironmentPrefix(binding.releaseEnvironment)
    : null;
  if (priorPrefix === null) return false;
  const retained = await readRetainedRelease(binding.releaseRoot);
  const saved = retained?.processActivation?.bindings[processName];
  return (
    retained?.sha === binding.sha &&
    saved?.sha === binding.sha &&
    saved.releaseRoot === binding.releaseRoot &&
    saved.releaseEnvironment !== undefined &&
    readPriorReleaseEnvironmentPrefix(saved.releaseEnvironment) === priorPrefix
  );
}

/**
 * The environment a bound process was started with: its own recorded generation, or the one the
 * release that bound it retains when the binding predates recording it.
 */
export async function exactEnvironment(
  context: ReleaseProcessContext,
  processName: string,
  binding: Pick<
    ReleaseProcessBinding,
    'sha' | 'releaseRoot' | 'releaseEnvironment' | 'runtimeGeneration'
  >,
): Promise<Record<string, string>> {
  const generation =
    binding.runtimeGeneration ??
    (await readRuntimeGeneration(context, processName, binding));
  const allowPriorReleasePrefix = await hasAuthenticatedPriorReleasePrefix(
    processName,
    binding,
  );
  return generationEnvironment(
    context,
    processName,
    {
      ...binding,
      runtimeGeneration: generation,
    },
    allowPriorReleasePrefix ? { allowPriorReleasePrefix: true } : undefined,
  );
}

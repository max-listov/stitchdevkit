import { createManagedFileBoundary, ManagedFileError } from 'stitchkit/files';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  type PreviousBuildAssetDigestMap,
  PreviousBuildAssetDigestMapSchema,
} from '../contract/previous-build-assets-contract.ts';
import {
  type ReleaseProcessBinding,
  ReleaseProcessBindingMapSchema,
} from '../process/process-binding.ts';
import {
  assertRuntimeGeneration,
  createRuntimeGeneration,
  generationEnvironment,
  verifyRuntimeGenerationLauncher,
} from './generation.ts';
import {
  ObservationRuntimeGenerationSchema,
  type RuntimeGeneration,
  RuntimeGenerationSchema,
} from './generation-contract.ts';

/**
 * What a retained release's `.release.json` says about its processes, read loosely: the file was
 * written by the engine version that made that release, so only these fields are a promise.
 */
const RetainedReleaseSchema = z.object({
  sha: GitShaSchema,
  runtimeGenerations: z.record(z.string(), RuntimeGenerationSchema).optional(),
  processActivationIntent: z
    .object({ intendedBindings: ReleaseProcessBindingMapSchema })
    .nullish(),
  processActivation: z.object({ bindings: ReleaseProcessBindingMapSchema }).nullish(),
});

type RetainedRelease = z.infer<typeof RetainedReleaseSchema>;

/** Maximum byte size accepted when reading a retained release metadata file. */
export const MAX_RELEASE_METADATA_BYTES = 16 * 1024 * 1024;

const RetainedPreviousBuildAssetHeaderSchema = z.object({
  sha: GitShaSchema,
  previousBuildAssetDigests: PreviousBuildAssetDigestMapSchema.optional(),
});

const RetainedObservationGenerationsSchema = z.object({
  previousSha: GitShaSchema.nullable(),
  runtimeGenerations: z.record(z.string(), ObservationRuntimeGenerationSchema).optional(),
});

export interface RetainedPreviousBuildAssetRecord {
  readonly sha: string;
  readonly previousSha?: string | null;
  readonly previousBuildAssetDigests?: PreviousBuildAssetDigestMap;
  readonly runtimeGenerations?: Record<string, RuntimeGeneration>;
}

/**
 * Reads only the fields needed to reconcile a retained release's previous-build assets during
 * observation, keeping `readRetainedRelease` strict for activation and recovery.
 *
 * When `previousBuildAssetDigests` is present, `runtimeGenerations` is not parsed so additive
 * fields written by a newer engine cannot block reconciliation. Otherwise `previousSha` and
 * `runtimeGenerations` are parsed through `ObservationRuntimeGenerationSchema` for the
 * pre-0.319.0 compatibility window.
 */
export async function readRetainedPreviousBuildAssetRecord(
  releaseRoot: string,
  options?: { readonly signal?: AbortSignal },
): Promise<RetainedPreviousBuildAssetRecord | null> {
  let raw: unknown;
  try {
    raw = await readJson(releaseRoot, '.release.json', options?.signal);
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND') return null;
    throw error;
  }
  const header = RetainedPreviousBuildAssetHeaderSchema.parse(raw);
  if (header.previousBuildAssetDigests !== undefined) {
    return {
      sha: header.sha,
      previousBuildAssetDigests: header.previousBuildAssetDigests,
    };
  }
  const generations = RetainedObservationGenerationsSchema.parse(raw);
  return {
    sha: header.sha,
    previousSha: generations.previousSha,
    ...(generations.runtimeGenerations !== undefined
      ? { runtimeGenerations: generations.runtimeGenerations }
      : {}),
  };
}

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

async function readJson(
  root: string,
  relative: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const boundary = await createManagedFileBoundary({
    root,
    maxReadBytes: MAX_RELEASE_METADATA_BYTES,
  });
  const source = await boundary.read(relative, {
    rejectSymlinks: true,
    singleLink: true,
    stable: true,
    ...(signal ? { signal } : {}),
  });
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes));
}

export async function readRuntimeGeneration(
  context: ReleaseProcessContext,
  name: string,
  binding: { sha: string; releaseRoot: string },
): Promise<RuntimeGeneration> {
  const generation = generationOf(
    context,
    name,
    binding,
    await readRetainedRelease(binding.releaseRoot),
  );
  await verifyRuntimeGenerationLauncher(generation);
  return generation;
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
  for (const [name, generation] of Object.entries(generations)) {
    assertRuntimeGeneration(generation, name, binding, context.stateRoot);
    await verifyRuntimeGenerationLauncher(generation);
  }
  return generations;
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
  await verifyRuntimeGenerationLauncher(generation);
  return generationEnvironment(context, processName, {
    ...binding,
    runtimeGeneration: generation,
  });
}

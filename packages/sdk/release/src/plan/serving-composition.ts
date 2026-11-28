import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { GitShaSchema, isMissing, Sha256HexSchema } from '../../../src/index.ts';
import { ServingCompositionRefusal } from './serving-composition-refusal.ts';

const ServingProcessBindingSchema = z.strictObject({
  sha: GitShaSchema,
  releaseRoot: AbsolutePathSchema,
  outputs: z.record(z.string().min(1), Sha256HexSchema),
  generationDigest: Sha256HexSchema.nullable(),
});
export const ServingCompositionSchema = z.strictObject({
  releaseSha: GitShaSchema,
  processes: z.record(z.string().regex(/^[a-z0-9-]+$/), ServingProcessBindingSchema),
});
export type ServingComposition = z.infer<typeof ServingCompositionSchema>;

/** A projection of the existing activation record; environment values never leave the host. */
export const SERVING_COMPOSITION_PROJECTION = `
const file = Bun.argv[1];
const raw = await Bun.file(file).json();
if (raw.processActivationIntent) throw new Error('serving-composition-unsettled');
const bindings = raw.processActivation?.bindings;
if (!bindings) throw new Error('serving-composition-evidence-missing');
console.log(JSON.stringify({releaseSha: raw.sha, processes: Object.fromEntries(
  Object.entries(bindings).map(([name, binding]) => [name, {
    sha: binding.sha, releaseRoot: binding.releaseRoot, outputs: binding.outputs,
    generationDigest: binding.runtimeGeneration?.digest ?? null,
  }])
)}));
`;

const PersistedBindingSchema = z.object({
  sha: ServingProcessBindingSchema.shape.sha,
  releaseRoot: ServingProcessBindingSchema.shape.releaseRoot,
  outputs: ServingProcessBindingSchema.shape.outputs,
  runtimeGeneration: z.object({ digest: Sha256HexSchema }).nullish(),
});
const PersistedServingSchema = z.object({
  sha: GitShaSchema,
  processActivationIntent: z.unknown().nullable().optional(),
  processActivation: z.object({ bindings: z.record(z.string(), PersistedBindingSchema) }),
});

export async function readServingComposition(
  runtimeRoot: string,
): Promise<ServingComposition | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(
      await readFile(path.join(runtimeRoot, 'current', '.release.json'), 'utf8'),
    );
  } catch (error) {
    if (isMissing(error)) return null;
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'cannot read the active release marker',
      { cause: error },
    );
  }
  const parsed = PersistedServingSchema.safeParse(raw);
  if (!parsed.success)
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'the active release marker has invalid process bindings',
      { cause: parsed.error },
    );
  const record = parsed.data;
  if (record.processActivationIntent)
    throw new ServingCompositionRefusal(
      'serving-composition-unsettled',
      'the active release has an unfinished activation intent',
    );
  const composition = ServingCompositionSchema.safeParse({
    releaseSha: record.sha,
    processes: Object.fromEntries(
      Object.entries(record.processActivation.bindings).map(([name, binding]) => [
        name,
        {
          sha: binding.sha,
          releaseRoot: binding.releaseRoot,
          outputs: binding.outputs,
          generationDigest: binding.runtimeGeneration?.digest ?? null,
        },
      ]),
    ),
  });
  if (!composition.success)
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'the active release marker has invalid process identities',
      { cause: composition.error },
    );
  return composition.data;
}

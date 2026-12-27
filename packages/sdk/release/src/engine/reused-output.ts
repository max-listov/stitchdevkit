import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ReleaseProcessBindingMapSchema } from '../process/process-binding.ts';
import { assertBindingRoot } from '../process/process-binding-runtime.ts';

const OutputPathSchema = z
  .string()
  .min(1)
  .refine((value) => !path.isAbsolute(value) && !value.split('/').includes('..'), {
    error: 'reused output path must stay inside a release root',
  });

const ReusedOutputBindingSchema = z.strictObject({
  sha: GitShaSchema,
  releaseRoot: AbsolutePathSchema,
  digest: Sha256HexSchema,
});
export const ReusedOutputBindingMapSchema = z.record(
  OutputPathSchema,
  z.strictObject({
    processes: z
      .record(z.string().regex(/^[a-z0-9-]+$/), ReusedOutputBindingSchema)
      .refine(
        (value) => Object.keys(value).length > 0,
        'process-scoped reuse must name a process',
      ),
  }),
);
export type ReusedOutputBindingMap = z.infer<typeof ReusedOutputBindingMapSchema>;

export function resolveReusedOutputBindings(input: {
  reusedOutputs: readonly string[];
  processBindings: unknown;
  selectedProcesses: readonly string[];
  releasesRoot: string;
}): ReusedOutputBindingMap {
  const processBindings = ReleaseProcessBindingMapSchema.parse(input.processBindings);
  const selected = new Set(input.selectedProcesses);
  const resolved: ReusedOutputBindingMap = {};
  for (const output of [...input.reusedOutputs].sort()) {
    const candidates = Object.entries(processBindings).filter(
      ([name, binding]) => !selected.has(name) && binding.outputs[output] !== undefined,
    );
    const processes: Record<string, z.infer<typeof ReusedOutputBindingSchema>> = {};
    for (const [name, binding] of candidates) {
      assertBindingRoot(
        input.releasesRoot,
        { kind: 'Reusable output', name: output },
        binding,
      );
      const digest = binding.outputs[output];
      if (!digest)
        throw new Error(`Reusable output binding has no digest: ${name}/${output}`);
      processes[name] = { sha: binding.sha, releaseRoot: binding.releaseRoot, digest };
    }
    if (Object.keys(processes).length > 0) resolved[output] = { processes };
  }
  return ReusedOutputBindingMapSchema.parse(resolved);
}

/** A reused output is bound per process: the release root each process took it from. */
export function reusedOutputForProcess(
  map: ReusedOutputBindingMap,
  output: string,
  process: string,
) {
  const entry = map[output];
  return entry?.processes[process];
}

export function reusedOutputSources(entry: ReusedOutputBindingMap[string]) {
  return Object.values(entry.processes);
}

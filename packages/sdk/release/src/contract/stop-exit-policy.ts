import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { CanonicalRelativePosixPathSchema } from './paths.ts';

export const CanonicalAdoptedRuntimeStatePathSchema = CanonicalRelativePosixPathSchema;

const StopExitPolicyShape = {
  kind: z.literal('signal-exit-code'),
  codes: z
    .array(z.union([z.literal(130), z.literal(143)]))
    .min(1)
    .max(2)
    .refine(
      (codes) => new Set(codes).size === codes.length,
      'signal exit codes must be unique',
    ),
};

/** Runtime-declared signal-handler exits; this does not attest application-specific cleanup. */
export const StopExitPolicySchema = z.strictObject(StopExitPolicyShape);
/** Forward-compatible recorded policy shape for read-only stop evidence. */
export const RecordedStopExitPolicySchema = z.object(StopExitPolicyShape);
export type StopExitPolicy = z.infer<typeof StopExitPolicySchema>;

/** Adopt a stop contract for one authenticated immutable predecessor, without changing its bytes. */
export const PredecessorStopPolicyAdoptionSchema = z.strictObject({
  processName: z.string().min(1),
  sha: GitShaSchema,
  generationDigest: Sha256HexSchema,
  policy: StopExitPolicySchema,
  /**
   * Runtime-writable subtrees inside the predecessor's outputs that were absent or empty at
   * activation and written later by the runtime (for example Next.js `.next/server/route-cache`).
   * Each path must also be declared in the successor process's own `runtimeStatePaths`.
   */
  adoptedRuntimeStatePaths: z
    .array(CanonicalAdoptedRuntimeStatePathSchema)
    .min(1)
    .max(64)
    .refine(
      (paths) => new Set(paths).size === paths.length,
      'adopted runtime state paths must be unique',
    )
    .optional(),
});
export type PredecessorStopPolicyAdoption = z.infer<
  typeof PredecessorStopPolicyAdoptionSchema
>;

/** PM2 synthesises SIGINT for explicit exits; journal signal is evidence, not the requested signal. */
export function permitsStopExit(input: {
  policy?: StopExitPolicy;
  journalCode: number;
  readbackCode: number | null;
  journalSignal: string;
}): boolean {
  return (
    input.journalCode === input.readbackCode &&
    ['SIGINT', 'SIGTERM'].includes(input.journalSignal) &&
    (input.journalCode === 0 ||
      input.policy?.codes.some((code) => code === input.journalCode) === true)
  );
}

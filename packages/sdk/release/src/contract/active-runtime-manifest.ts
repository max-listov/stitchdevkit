import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ObservationActivationSetIdentitySchema } from '../process/observation-process-activation.ts';
import { ActivationSetIdentitySchema } from '../process/process-binding.ts';
import { ReleaseObservationIdentitySchema } from './observation.ts';

/*
 * Which manifest each deployment of a runtime root serves now (`state/runtime/manifests/active.json`).
 * Its own module: a declaration is read without the evidence of an activation.
 */

const ActiveRuntimeManifestEntryCommonShape = {
  identity: ReleaseObservationIdentitySchema,
  releaseSha: GitShaSchema,
  manifestSha256: Sha256HexSchema,
  activatedAt: UtcInstantSchema,
  rollbackReleaseSha: GitShaSchema.nullable().default(null),
};

export const ActiveRuntimeManifestEntrySchema = z.strictObject({
  ...ActiveRuntimeManifestEntryCommonShape,
  activationSet: ActivationSetIdentitySchema.nullable().default(null),
});

const ReadableActiveRuntimeManifestEntrySchema = z.strictObject({
  ...ActiveRuntimeManifestEntryCommonShape,
  activationSet: ObservationActivationSetIdentitySchema.nullable().default(null),
});

export const RuntimeManifestLifecycleTransitionSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  state: z.enum(['retired', 'decommissioned']),
  releaseSha: GitShaSchema,
  manifestSha256: Sha256HexSchema,
  verifiedBy: z.string().min(1),
  verifiedAt: UtcInstantSchema,
});

function refineActiveRuntimeManifestSet(
  registry: {
    readonly manifests: ReadonlyArray<{ readonly identity: unknown }>;
    readonly transitions: ReadonlyArray<{ readonly identity: unknown }>;
  },
  context: z.RefinementCtx,
): void {
  const active = new Set<string>();
  for (const [index, entry] of registry.manifests.entries()) {
    const key = JSON.stringify(entry.identity);
    if (active.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['manifests', index, 'identity'],
        message: 'active runtime manifest identity must be unique',
      });
    }
    active.add(key);
  }
  const transitioned = new Set<string>();
  for (const [index, transition] of registry.transitions.entries()) {
    const key = JSON.stringify(transition.identity);
    if (transitioned.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['transitions', index, 'identity'],
        message: 'runtime manifest transition identity must be unique',
      });
    }
    if (active.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['transitions', index, 'identity'],
        message: 'runtime manifest identity cannot be active and transitioned',
      });
    }
    transitioned.add(key);
  }
}

export const ActiveRuntimeManifestSetSchema = z
  .strictObject({
    schema: z.literal('active-runtime-manifest-set/v1'),
    manifests: z.array(ActiveRuntimeManifestEntrySchema),
    transitions: z.array(RuntimeManifestLifecycleTransitionSchema).default([]),
  })
  .superRefine(refineActiveRuntimeManifestSet);

/**
 * Forward-compatible read schema for `state/runtime/manifests/active.json`: preserves unknown
 * additive JSON fields inside digest-sealed `activationSet` bindings written by newer DevKit
 * releases while still verifying every canonical digest, identity uniqueness, and tamper invariant.
 */
export const ReadableActiveRuntimeManifestSetSchema: z.ZodType<ActiveRuntimeManifestSet> =
  z
    .strictObject({
      schema: z.literal('active-runtime-manifest-set/v1'),
      manifests: z.array(ReadableActiveRuntimeManifestEntrySchema),
      transitions: z.array(RuntimeManifestLifecycleTransitionSchema).default([]),
    })
    .superRefine(refineActiveRuntimeManifestSet);

export type ActiveRuntimeManifestSet = z.infer<typeof ActiveRuntimeManifestSetSchema>;

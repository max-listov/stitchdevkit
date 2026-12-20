import { z } from 'zod';
import {
  CanonicalJsonLimitError,
  canonicalJson,
} from '../../../src/canonical-serialization.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ArtifactIdentitySchema } from '../artifact/artifact-identity-contract.ts';
import { ReleaseIdentitySchema } from '../release/identity.ts';
import {
  collectUnknownRuntimeGenerationKeys,
  isPlainRecord,
  ObservationRuntimeGenerationSchema,
  recordUnknownObjectKeys,
} from '../runtime/generation-contract.ts';
import {
  type ProcessActivationEvidence,
  ProcessActivationEvidenceCommonShape,
  refineProcessActivationEvidence,
} from './process-activation.ts';
import {
  ActivationSetContentSchema,
  type ActivationSetIdentity,
  ObservationReleaseProcessSnapshotSchema,
  ProcessNameSchema,
  ReleaseProcessBindingCommonShape,
  type ReleaseProcessBindingMap,
  ReleaseProcessBindingObservationIdentityShape,
  ReleaseProcessBindingSchema,
  refineActivationSetIdentity,
} from './process-binding.ts';

const ObservationReleaseIdentitySchema = z
  .object(ReleaseIdentitySchema.shape)
  .catchall(z.json());

const ObservationArtifactIdentitySchema = z
  .object({
    ...ArtifactIdentitySchema.shape,
    release: ObservationReleaseIdentitySchema,
  })
  .catchall(z.json());

const ObservationBindingIdentitySchema = z
  .object({
    ...ReleaseProcessBindingObservationIdentityShape,
    artifact: ObservationArtifactIdentitySchema,
  })
  .catchall(z.json());

const ObservationReleaseProcessBindingSchema = z
  .object({
    ...ReleaseProcessBindingCommonShape,
    runtimeGeneration: ObservationRuntimeGenerationSchema.optional(),
    observationIdentity: ObservationBindingIdentitySchema.optional(),
  })
  .catchall(z.json())
  .superRefine((binding, context) => {
    try {
      canonicalJson(binding);
    } catch (error) {
      if (error instanceof CanonicalJsonLimitError) {
        context.addIssue({
          code: 'custom',
          message: `process binding is not canonical JSON: ${error.reason}`,
        });
        return;
      }
      throw error;
    }
  });

export const ObservationReleaseProcessBindingMapSchema: z.ZodType<ReleaseProcessBindingMap> =
  z.record(ProcessNameSchema, ObservationReleaseProcessBindingSchema);

const ObservationReleaseProcessSnapshotMapSchema = z.record(
  ProcessNameSchema,
  ObservationReleaseProcessSnapshotSchema,
);

export const ObservationActivationSetIdentitySchema: z.ZodType<ActivationSetIdentity> = z
  .object({
    schema: z.literal('activation-set/v1'),
    logicalReleaseSha: GitShaSchema,
    bindings: ObservationReleaseProcessBindingMapSchema,
    digest: Sha256HexSchema,
  })
  .catchall(z.json())
  .superRefine(refineActivationSetIdentity);

/**
 * Forward-compatible read projection of `ProcessActivationEvidenceSchema` for release
 * observation feeds: preserves unknown additive keys inside digest-sealed `runtimeGeneration`
 * and `activationSet` structures so digests verify cleanly and re-parses remain idempotent.
 */
export const ObservationProcessActivationEvidenceSchema: z.ZodType<ProcessActivationEvidence> =
  z
    .object({
      ...ProcessActivationEvidenceCommonShape,
      bindings: ObservationReleaseProcessBindingMapSchema,
      activationSet: ObservationActivationSetIdentitySchema.nullable().default(null),
      before: ObservationReleaseProcessSnapshotMapSchema,
      after: ObservationReleaseProcessSnapshotMapSchema,
      predecessorBindings: ObservationReleaseProcessBindingMapSchema.optional(),
    })
    .superRefine(refineProcessActivationEvidence);

const KNOWN_BINDING_KEYS = new Set(Object.keys(ReleaseProcessBindingSchema.shape));
const KNOWN_OBSERVATION_IDENTITY_KEYS = new Set(
  Object.keys(ReleaseProcessBindingObservationIdentityShape),
);
const KNOWN_ARTIFACT_IDENTITY_KEYS = new Set(Object.keys(ArtifactIdentitySchema.shape));
const KNOWN_RELEASE_IDENTITY_KEYS = new Set(Object.keys(ReleaseIdentitySchema.shape));
const KNOWN_ACTIVATION_SET_KEYS = new Set([
  ...Object.keys(ActivationSetContentSchema.shape),
  'digest',
]);

function collectUnknownProcessBindingKeys(
  binding: unknown,
  prefix: string,
  found: Set<string>,
  options?: { readonly allowHistoricalPredecessorFields?: boolean },
): void {
  if (!isPlainRecord(binding)) return;
  recordUnknownObjectKeys(binding, KNOWN_BINDING_KEYS, prefix, found);
  if (binding.runtimeGeneration !== undefined) {
    collectUnknownRuntimeGenerationKeys(
      binding.runtimeGeneration,
      `${prefix}.runtimeGeneration`,
      found,
      options,
    );
  }
  const identity = binding.observationIdentity;
  if (!isPlainRecord(identity)) return;
  const identityPrefix = `${prefix}.observationIdentity`;
  recordUnknownObjectKeys(
    identity,
    KNOWN_OBSERVATION_IDENTITY_KEYS,
    identityPrefix,
    found,
  );
  const artifact = identity.artifact;
  if (!isPlainRecord(artifact)) return;
  const artifactPrefix = `${identityPrefix}.artifact`;
  recordUnknownObjectKeys(artifact, KNOWN_ARTIFACT_IDENTITY_KEYS, artifactPrefix, found);
  recordUnknownObjectKeys(
    artifact.release,
    KNOWN_RELEASE_IDENTITY_KEYS,
    `${artifactPrefix}.release`,
    found,
  );
}

function collectUnknownBindingMapKeys(
  bindings: unknown,
  prefix: string,
  found: Set<string>,
  options?: { readonly allowHistoricalPredecessorFields?: boolean },
): void {
  if (!isPlainRecord(bindings)) return;
  for (const binding of Object.values(bindings)) {
    collectUnknownProcessBindingKeys(binding, `${prefix}.*`, found, options);
  }
}

function collectUnknownSnapshotMapKeys(
  snapshots: unknown,
  prefix: string,
  found: Set<string>,
): void {
  if (!isPlainRecord(snapshots)) return;
  for (const snapshot of Object.values(snapshots)) {
    if (isPlainRecord(snapshot) && snapshot.runtimeGeneration !== undefined) {
      collectUnknownRuntimeGenerationKeys(
        snapshot.runtimeGeneration,
        `${prefix}.*.runtimeGeneration`,
        found,
      );
    }
  }
}

/**
 * Collect canonical wildcard-collapsed paths of unknown additive keys inside parsed
 * process activation evidence (bounded by schema depth rather than record or process count).
 */
export function collectUnknownProcessActivationKeys(
  activation: unknown,
  prefix: string,
  found: Set<string>,
): void {
  if (!isPlainRecord(activation)) return;
  collectUnknownBindingMapKeys(activation.bindings, `${prefix}.bindings`, found);
  collectUnknownBindingMapKeys(
    activation.predecessorBindings,
    `${prefix}.predecessorBindings`,
    found,
    { allowHistoricalPredecessorFields: true },
  );
  if (isPlainRecord(activation.activationSet)) {
    const activationSetPrefix = `${prefix}.activationSet`;
    recordUnknownObjectKeys(
      activation.activationSet,
      KNOWN_ACTIVATION_SET_KEYS,
      activationSetPrefix,
      found,
    );
    collectUnknownBindingMapKeys(
      activation.activationSet.bindings,
      `${activationSetPrefix}.bindings`,
      found,
    );
  }
  collectUnknownSnapshotMapKeys(activation.before, `${prefix}.before`, found);
  collectUnknownSnapshotMapKeys(activation.after, `${prefix}.after`, found);
}

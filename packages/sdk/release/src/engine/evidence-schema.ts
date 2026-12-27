import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ArtifactIdentitySchema } from '../artifact/artifact-identity-contract.ts';
import { OutputEnvironmentFileMapSchema } from '../build/environment-file-state.ts';
import { PreviousBuildAssetDigestMapSchema } from '../contract/previous-build-assets-contract.ts';
import { DeploymentRouteCheckpointSchema } from '../node/route/schema.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationIntentSchema,
} from '../process/process-activation.ts';
import {
  ReleaseProcessActionMapSchema,
  ReleaseProcessBindingMapSchema,
  ReleaseProcessDecisionMapSchema,
} from '../process/process-binding.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import { ReleaseContentSchema } from '../release/content-contract.ts';
import { RuntimeGenerationSchema } from '../runtime/generation-contract.ts';
import { DatabaseTransitionPlanSchema } from './database-evidence-schema.ts';
import { PrepareCacheEvidenceSchema } from './prepare-cache-evidence.ts';
import { ReusedOutputBindingMapSchema } from './reused-output.ts';
import { CommandWorkSummarySchema, ReleaseGateEvidenceSchema } from './schema-core.ts';
import { ReleaseVerificationOperationSchema } from './verification-operation.ts';

export const ReleaseLogOffsetsSchema = z.record(
  z.string(),
  z.object({
    error: z.number().int().nonnegative(),
    combined: z.number().int().nonnegative(),
    journalCursor: z.string().min(1).optional(),
  }),
);

const RuntimeIdentitySchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  lockfileSha256: Sha256HexSchema,
});

export const ProbeAttemptEvidenceSchema = z.object({
  attempt: z.number().int().min(1),
  durationMs: z.number().int().nonnegative(),
  outcome: z.enum(['passed', 'failed']),
  classification: z
    .enum([
      'transient-transport',
      'transient-readiness',
      'semantic',
      'configuration',
      'runtime',
    ])
    .nullable(),
  reason: z.string().min(1).nullable(),
  responseStatus: z.number().int().min(100).max(599).nullable().default(null),
});

export type ProbeAttemptEvidence = z.infer<typeof ProbeAttemptEvidenceSchema>;

export const ArtifactOperationEvidenceSchema = z.object({
  id: z.enum([
    'release-tree-inventory',
    'reused-output-copy',
    'dependency-content-sealing',
    'dependency-topology-walk',
    'dependency-content-hashing',
    'dependency-object-publication',
    'dependency-manifest-publication',
    'output-hashing',
    'candidate-digest',
    'product-preflight',
    'product-output-hashing',
    'product-publication',
  ]),
  durationMs: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative().nullable(),
  source: z.enum(['durable-receipt', 'measured', 'not-copied']).nullable(),
});

export type ArtifactOperationEvidence = z.infer<typeof ArtifactOperationEvidenceSchema>;

const ProbeAttemptMapSchema = z.record(
  z.string(),
  z.array(ProbeAttemptEvidenceSchema).min(1),
);

export const ReleaseMetadataSchema = z.object({
  runtimeGenerations: z.record(z.string(), RuntimeGenerationSchema).optional(),
  commandResourceDigest: Sha256HexSchema.optional(),
  productRelease: ProductPublicationSchema.optional(),
  /**
   * Built/served digest pairs for outputs that carry files copied from the previous build.
   *
   * Optional and not defaulted: absent when the release declares no `previousBuildAssets` (or no
   * `productRelease`) or was written before DevKit 0.319.0; written as `{}` when a `0.319.0+`
   * release declares `previousBuildAssets` and kept zero files, disabling the pre-0.319.0 on-disk
   * compatibility fallback so unlisted outputs still require exact `productRelease` equality.
   */
  previousBuildAssetDigests: PreviousBuildAssetDigestMapSchema.optional(),
  releaseContent: ReleaseContentSchema.optional(),
  sha: GitShaSchema,
  subject: z.string(),
  runtime: RuntimeIdentitySchema,
  preparedAt: UtcInstantSchema,
  previousSha: GitShaSchema.nullable(),
  activatedAt: UtcInstantSchema.nullable(),
  logOffsets: ReleaseLogOffsetsSchema.nullable(),
  /** Bounded old shutdown interval: old cursor through successor logOffsets, retained without suppressing new errors. */
  predecessorLogOffsets: ReleaseLogOffsetsSchema.optional(),
  preflightProbes: z.record(z.string(), z.enum(['passed', 'optional-disabled'])),
  preflightProbeAttempts: z.record(z.string(), z.number().int().min(1)).default({}),
  preflightProbeAttemptEvidence: ProbeAttemptMapSchema.default({}),
  gateEvidence: ReleaseGateEvidenceSchema,
  buildInputFingerprints: z.record(z.string(), Sha256HexSchema).default({}),
  observationArtifactIdentity: ArtifactIdentitySchema.optional(),
  /**
   * The outputs this candidate produced from its own sources.
   *
   * Reuse was keyed on the SHA alone, and the plan the candidate was sealed
   * under was not part of that key — so a candidate prepared for a component
   * plan, which carries an unchanged role's build over from the previous
   * release, was reused verbatim for a `--force-full` retry of the same commit.
   * The retry requires that role to come up from its own build; the bytes on
   * disk were the previous release's, identity and all, so the generation check
   * waited for a target that could never appear and the handoff restored the
   * previous generation. Every retry repeated it, and the only way out was
   * deleting the candidate directory on the production host by hand.
   *
   * Defaulted, because a candidate prepared by an older engine has to stay
   * readable — and empty is the safe reading: it covers nothing, so a plan that
   * must build anything re-prepares rather than trusting bytes whose provenance
   * this record cannot state.
   */
  builtOutputs: z.array(z.string().min(1)).default([]),
  preparedPlanDigest: Sha256HexSchema.optional(),
  /** Outputs served from a prior immutable process binding rather than copied here. */
  reusedOutputBindings: ReusedOutputBindingMapSchema.default({}),
  /**
   * The environment file each output was built with: the digest of its bytes, `absent`, or
   * `not-linked` for a build that had no link to it. A reused output carries the record of the
   * build it came from. A plan compares it with the node's file before it reuses the output,
   * because a build such as `next build` writes the values it read into its bytes, and a reused
   * output keeps serving them after the file changed.
   *
   * Optional, not defaulted: a release prepared before the record existed has none, and a plan
   * reads that as unknown, never as unchanged.
   */
  outputEnvironmentFiles: OutputEnvironmentFileMapSchema.optional(),
  artifactOperations: z.array(ArtifactOperationEvidenceSchema).default([]),
  prepareCache: PrepareCacheEvidenceSchema.nullable().default(null),
  /**
   * What the prepare stage spent its time on.
   *
   * The longest stage of a release reported one duration and nothing else, so
   * a budget warning it alone had blown could not be explained by the data
   * that produced it. Three cold preparations of one project on one node
   * measured 75.8, 343.7 and 118.3 seconds with nothing in the receipt able to
   * name the difference.
   */
  prepareOperations: z
    .array(
      z.object({ id: z.string().min(1), durationMs: z.number().int().nonnegative() }),
    )
    .default([]),
  /**
   * The work the stage did, counted from its own commands.
   *
   * A remainder says how much was not seen; this says what it was. The
   * unaccounted eighty-one percent of one prepare turned out to be twenty-four
   * commands totalling two hundred and sixty-four seconds inside a
   * hundred-and-fourteen second stage — gates and builds in parallel waves.
   * The total exceeding the stage is the answer, not an error.
   */
  prepareCommands: CommandWorkSummarySchema,
  processActivation: ProcessActivationEvidenceSchema.nullable().default(null),
  /** The activated plan, checked against processActivation.planDigest before skipping database inspection. */
  activationPlan: ComponentReleasePlanSchema.nullable().optional(),
  processActivationIntent: ProcessActivationIntentSchema.nullable().default(null),
  /**
   * The nginx bytes this activation replaced, kept so a rollback can put them back.
   *
   * On disk rather than in the call, because the call that installed the route
   * is not the call that has to undo it: activation fails, the engine starts a
   * second activation of the previous release, and the only thing that survives
   * between them is what was written down.
   *
   * Restoring recorded bytes rather than re-deriving the previous release's
   * routes from its manifest is deliberate. A retained release may have been
   * published under an older contract, and re-parsing it with the candidate's
   * schema is the reinterpretation the recovery path forbids everywhere else.
   * These bytes we wrote ourselves, so putting them back asserts nothing new.
   */
  routeCheckpoints: z.array(DeploymentRouteCheckpointSchema).nullable().default(null),
});

const RequirementEvidenceSchema = z.object({
  status: z.enum(['passed', 'skipped']),
  remediation: z.string().min(1),
});

export const RehearsalReceiptSchema = z.object({
  runtimeGenerations: z.record(z.string(), RuntimeGenerationSchema).optional(),
  commandResourceDigest: ReleaseMetadataSchema.shape.commandResourceDigest,
  schemaVersion: z.literal(3),
  devkitReleaseVersion: z.string().min(1),
  targetSha: GitShaSchema,
  expectedCurrentSha: GitShaSchema.nullable(),
  candidateDigest: Sha256HexSchema,
  runnerSha256: Sha256HexSchema,
  identityFiles: z.record(z.string(), Sha256HexSchema),
  outputTrees: z.record(z.string(), Sha256HexSchema),
  reusedOutputBindings: ReusedOutputBindingMapSchema.default({}),
  artifactOperations: z.array(ArtifactOperationEvidenceSchema).default([]),
  buildInputFingerprints: z.record(z.string(), Sha256HexSchema).default({}),
  migrationFingerprint: Sha256HexSchema.nullable(),
  databaseTransition: DatabaseTransitionPlanSchema.nullable().optional(),
  requirements: z.record(z.string(), RequirementEvidenceSchema),
  preactivationProbes: z.record(z.string(), z.enum(['passed', 'optional-disabled'])),
  probeAttempts: z.record(z.string(), z.number().int().min(1)).default({}),
  probeAttemptEvidence: ProbeAttemptMapSchema.default({}),
  preparedAt: UtcInstantSchema,
  rehearsedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
  transportRunId: z.string().min(1),
  gateEvidence: ReleaseGateEvidenceSchema,
  plan: ComponentReleasePlanSchema,
});

export type RehearsalReceipt = z.infer<typeof RehearsalReceiptSchema>;

export type ReleaseMetadata = z.infer<typeof ReleaseMetadataSchema>;

export const ReleaseIdentitySchema = ReleaseMetadataSchema.pick({
  sha: true,
  preparedAt: true,
});

export type ReleaseIdentity = z.infer<typeof ReleaseIdentitySchema>;

/**
 * Retention reads the current immutable evidence contract. Historical shapes
 * were removed only after every owned node proved that no active, rollback or
 * retained generation still depended on them; unknown bytes now fail closed.
 */
export const ReleaseRetentionMetadataSchema = ReleaseMetadataSchema.pick({
  sha: true,
  preparedAt: true,
  processActivationIntent: true,
}).extend({
  processActivation: ProcessActivationEvidenceSchema.nullable(),
  activatedAt: ReleaseMetadataSchema.shape.activatedAt,
});

export type ReleaseRetentionMetadata = z.infer<typeof ReleaseRetentionMetadataSchema>;

export const BootstrapSeedMarkerSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('running'),
    sha: GitShaSchema,
    startedAt: UtcInstantSchema,
  }),
  z.object({
    status: z.literal('complete'),
    sha: GitShaSchema,
    startedAt: UtcInstantSchema,
    completedAt: UtcInstantSchema,
  }),
]);

/*
 * Which span of runtime logs a verification is allowed to judge.
 *
 * `activation` belongs to the release: an error logged after this release took
 * over is evidence about this release. `verification` belongs to a standalone
 * audit of whatever is already running, where the activation may be hours or
 * days old — judging that whole span would report every error a public service
 * has accumulated since its last deploy, which says nothing about the release.
 */
const ReleaseLogWindowSchema = z.enum(['activation', 'verification']);

export type ReleaseLogWindow = z.infer<typeof ReleaseLogWindowSchema>;

export const ReleaseVerificationSchema = z.object({
  sha: GitShaSchema,
  verifiedAt: UtcInstantSchema,
  logWindow: ReleaseLogWindowSchema,
  runtime: RuntimeIdentitySchema,
  capabilities: z.record(z.string(), z.enum(['passed', 'not-configured', 'not-checked'])),
  processes: z.record(z.string(), z.literal('online')),
  processActions: ReleaseProcessActionMapSchema,
  processDecisions: ReleaseProcessDecisionMapSchema,
  processBindings: ReleaseProcessBindingMapSchema,
  processActivation: ProcessActivationEvidenceSchema.nullable(),
  probes: z.record(z.string(), z.enum(['passed', 'optional-disabled'])),
  probeAttempts: z.record(z.string(), z.number().int().min(1)).default({}),
  probeAttemptEvidence: ProbeAttemptMapSchema.default({}),
  plan: ComponentReleasePlanSchema.nullable(),
  /**
   * Which node this release happened on, and on which surface.
   *
   * The compatibility verdict already refused a mismatch before any runtime
   * mutation, but the evidence never recorded the answer — so a month later,
   * reading a receipt, the first question about an incompatibility ("where was
   * this released, and what surface was there") had no answer in the document
   * written for exactly that purpose. Additive and nullable: historical receipts
   * read as "unknown" rather than acquiring a fabricated value.
   */
  node: z
    .strictObject({
      nodeId: z
        .string()
        .regex(/^[a-z0-9-]+$/)
        .nullable(),
      surface: z
        .strictObject({
          major: z.number().int().nonnegative(),
          minor: z.number().int().nonnegative(),
          minimumMajor: z.number().int().nonnegative(),
        })
        .nullable(),
    })
    .nullable()
    .default(null),
  /**
   * The artifact these bytes came from, when they were adopted rather than built.
   *
   * Without it the receipt says a release happened and not *which bytes* it
   * activated, which is the question the whole portable path exists to make
   * answerable. Absent means this candidate was built here, and that is a
   * different fact from "unknown".
   */
  artifact: z
    .strictObject({
      identityDigest: Sha256HexSchema,
      contentDigest: Sha256HexSchema,
      files: z.number().int().nonnegative(),
    })
    .nullable()
    .default(null),
  /**
   * The environment names each activated process carries that its generation did not declare,
   * by process; `{}` when none does. Absent when the supervisor cannot read a process's environment.
   */
  undeclaredEnvironment: z.record(z.string(), z.array(z.string())).optional(),
  operations: z.array(ReleaseVerificationOperationSchema),
});

export type ReleaseVerification = z.infer<typeof ReleaseVerificationSchema>;

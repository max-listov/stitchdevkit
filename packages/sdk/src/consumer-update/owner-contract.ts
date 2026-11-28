import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { ReleaseVersionSchema } from '../release-version.ts';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from '../wire-primitives.ts';
import { PENDING_LEASES_MAX } from './budgets.ts';
import type { OwnerProtocol } from './owner-protocol.ts';
import { ConsumerUpdateAuthoritySchema } from './update-authority.ts';

const AbsolutePath = z.string().startsWith('/').max(4096);
const CONTROL_DELIMITERS = ['\0', '\r', '\n'];
const CommandLinePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => !CONTROL_DELIMITERS.some((delimiter) => value.includes(delimiter)),
    'path contains control delimiters',
  );
/** Public CLI input and the independently observed native invocation share one grammar. */
export const ConsumerUpdateRunRequestSchema = z.strictObject({
  root: CommandLinePathSchema,
  /** The Wire node that issues authority; this machine's own node when omitted, because the issuer is a fact of the machine and not of a project. */
  issuer: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
    .optional(),
  check: z.boolean().optional(),
  /** Ownership declaration file of a first adoption; an update takes ownership from its installed receipt. */
  install: CommandLinePathSchema.optional(),
  /** Rewrite the manifests that disagree with the suite's exact pins, in the same transaction. */
  align: z.boolean().optional(),
  /**
   * The release to update to, when it is not the one the machine's origin currently serves. A consumer
   * of a layout the current updater no longer reads is moved first by the last release that does.
   */
  version: ReleaseVersionSchema.optional(),
});
export const ConsumerUpdateSuiteIdentitySchema = z.strictObject({
  version: ReleaseVersionSchema,
  sourceSha: GitShaSchema,
  suiteDigest: Sha256HexSchema,
});
const ConsumerUpdateFileIdentitySchema = z.strictObject({
  device: z.string().regex(/^\d+$/),
  inode: z.string().regex(/^\d+$/),
});
const ConsumerUpdateProcessSchema = z.strictObject({
  pid: z.number().int().positive(),
  instance: ProcessInstanceSchema,
});
export const ConsumerUpdateControllerSchema = z.strictObject({
  schema: z.literal('consumer-update-controller/v1'),
  executable: AbsolutePath,
  digest: Sha256HexSchema,
  version: ReleaseVersionSchema,
  workerExecutable: AbsolutePath,
  workerExecutableDigest: Sha256HexSchema,
});
export const ConsumerUpdateLaunchIntentSchema = z.strictObject({
  schema: z.literal('consumer-update-launch/v1'),
  launchId: z.uuid(),
  nodeId: z.string().min(1).max(128),
  consumerRoot: AbsolutePath,
  rootIdentity: ConsumerUpdateFileIdentitySchema,
  updaterRoot: AbsolutePath,
  updaterPath: AbsolutePath,
  updaterDigest: Sha256HexSchema,
  workerExecutable: AbsolutePath,
  workerExecutableDigest: Sha256HexSchema,
  originKeyId: Sha256HexSchema,
  suite: ConsumerUpdateSuiteIdentitySchema,
  issuerNode: z.string().min(1).max(128),
  controller: ConsumerUpdateProcessSchema,
  controllerExecutable: AbsolutePath,
  controllerExecutableDigest: Sha256HexSchema,
  controllerArgv: z.array(z.string().max(4096)).min(2).max(32),
  controllerCwd: AbsolutePath,
  createdAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
});
export const ConsumerUpdateLeaseSchema = z.strictObject({
  schema: z.literal('consumer-update-owner-lease/v1'),
  leaseId: z.uuid(),
  generation: z.uuid(),
  nonce: z.uuid(),
  launch: ConsumerUpdateLaunchIntentSchema,
  worker: ConsumerUpdateProcessSchema,
  lockIdentity: ConsumerUpdateFileIdentitySchema,
  phase: z.enum(['awaiting-admission', 'applying', 'settling', 'completed', 'refused']),
  createdAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
});
const OwnerProofMeasurement = {
  lease: ConsumerUpdateLeaseSchema,
  capturedAt: UtcInstantSchema,
  supportedMutatorRevision: Sha256HexSchema,
};
/**
 * What the controller measured of one native owner, in the form the target worker's strict reader
 * takes (`owner-protocol.ts`). Three forms exist because the proof changed twice and was renamed
 * once; a worker accepts the one of its own release.
 */
const OwnerProofV2Schema = z.strictObject({
  schema: z.literal('consumer-update-owner-proof/v2'),
  ...OwnerProofMeasurement,
});
const OwnerProofV1Schema = z.strictObject({
  schema: z.literal('consumer-update-owner-proof/v1'),
  ...OwnerProofMeasurement,
});
const OwnerProofV1InvocationsSchema = z.strictObject({
  schema: z.literal('consumer-update-owner-proof/v1'),
  ...OwnerProofMeasurement,
  legacyInvocationIds: z.array(z.string()).length(0),
});
export const ConsumerUpdateOwnerProofSchema = z.union([
  OwnerProofV2Schema,
  OwnerProofV1Schema,
  OwnerProofV1InvocationsSchema,
]);

/** The protocol a proof is written in; its schema name alone does not say (`v1` names two forms). */
export function ownerProofProtocolOf(
  proof: z.infer<typeof ConsumerUpdateOwnerProofSchema>,
): OwnerProtocol {
  if (proof.schema === 'consumer-update-owner-proof/v2') return 'v2';
  return 'legacyInvocationIds' in proof ? 'v1-invocations' : 'v1';
}

/** The proof of one measurement in the form a target of this protocol reads. */
export function ownerProofOf(
  protocol: OwnerProtocol,
  measurement: {
    lease: z.infer<typeof ConsumerUpdateLeaseSchema>;
    capturedAt: string;
    supportedMutatorRevision: string;
  },
) {
  const proof = {
    v2: { schema: 'consumer-update-owner-proof/v2', ...measurement },
    v1: { schema: 'consumer-update-owner-proof/v1', ...measurement },
    'v1-invocations': {
      schema: 'consumer-update-owner-proof/v1',
      ...measurement,
      legacyInvocationIds: [],
    },
  }[protocol];
  return ConsumerUpdateOwnerProofSchema.parse(proof);
}
export const ConsumerUpdateOwnerStatusSchema = z.strictObject({
  schema: z.literal('consumer-update-owner-status/v1'),
  capturedAt: UtcInstantSchema,
  proofs: z.array(ConsumerUpdateOwnerProofSchema).max(PENDING_LEASES_MAX),
  refusals: z
    .array(
      z.strictObject({
        leaseId: z.uuid(),
        reason: z.string().min(1).max(1024),
      }),
    )
    .max(PENDING_LEASES_MAX),
});
export const ConsumerUpdateAdmissionRequestSchema = z.strictObject({
  leaseId: z.uuid(),
  generation: z.uuid(),
  nonce: z.uuid(),
});
export const ConsumerUpdateAdmissionResponseSchema = z.strictObject({
  receipt: ConsumerUpdateAuthoritySchema,
  exactProof: ConsumerUpdateOwnerProofSchema,
});
export type ConsumerUpdateController = z.infer<typeof ConsumerUpdateControllerSchema>;
export type ConsumerUpdateLaunchIntent = z.infer<typeof ConsumerUpdateLaunchIntentSchema>;
export type ConsumerUpdateLease = z.infer<typeof ConsumerUpdateLeaseSchema>;
export type ConsumerUpdateOwnerProof = z.infer<typeof ConsumerUpdateOwnerProofSchema>;

export type ConsumerUpdateAdmissionRequest = z.infer<
  typeof ConsumerUpdateAdmissionRequestSchema
>;
export type ConsumerUpdateAdmissionResponse = z.infer<
  typeof ConsumerUpdateAdmissionResponseSchema
>;

export type ConsumerUpdateOwnerStatus = z.infer<typeof ConsumerUpdateOwnerStatusSchema>;

export type ConsumerUpdateRunRequest = z.infer<typeof ConsumerUpdateRunRequestSchema>;

export type ConsumerUpdateSuiteIdentity = z.infer<
  typeof ConsumerUpdateSuiteIdentitySchema
>;

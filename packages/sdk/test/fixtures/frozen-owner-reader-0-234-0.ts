import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../src/wire-primitives.ts';

/*
 * What the signed worker of release 0.234.0 reads of an admission, frozen. The forms are copied
 * from `packages/sdk/src/consumer-update/owner-contract.ts` and `update-authority.ts` at that
 * tag and are never edited to follow the source: the point of the file is that a release which
 * has already shipped keeps reading exactly this. Only the primitives (digest, instant, git
 * object) come from the current tree; their rules did not change.
 *
 * The strict reader is the cause of the bridge: a proof without `legacyInvocationIds` is refused
 * by this schema, and the refusal happens inside the worker, after the quiescence was issued.
 */

const AbsolutePath = z.string().startsWith('/').max(4096);
const FileIdentity = z.strictObject({
  device: z.string().regex(/^\d+$/),
  inode: z.string().regex(/^\d+$/),
});
const Process = z.strictObject({
  pid: z.number().int().positive(),
  instance: ProcessInstanceSchema,
});
const Launch = z.strictObject({
  schema: z.literal('consumer-update-launch/v1'),
  launchId: z.uuid(),
  nodeId: z.string().min(1).max(128),
  consumerRoot: AbsolutePath,
  rootIdentity: FileIdentity,
  updaterRoot: AbsolutePath,
  updaterPath: AbsolutePath,
  updaterDigest: Sha256HexSchema,
  workerExecutable: AbsolutePath,
  workerExecutableDigest: Sha256HexSchema,
  originKeyId: Sha256HexSchema,
  suite: z.strictObject({
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    sourceSha: GitShaSchema,
    suiteDigest: Sha256HexSchema,
  }),
  issuerNode: z.string().min(1).max(128),
  controller: Process,
  controllerExecutable: AbsolutePath,
  controllerExecutableDigest: Sha256HexSchema,
  controllerArgv: z.array(z.string().max(4096)).min(2).max(32),
  controllerCwd: AbsolutePath,
  createdAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
});
const Lease = z.strictObject({
  schema: z.literal('consumer-update-owner-lease/v1'),
  leaseId: z.uuid(),
  generation: z.uuid(),
  nonce: z.uuid(),
  launch: Launch,
  worker: Process,
  lockIdentity: FileIdentity,
  phase: z.enum(['awaiting-admission', 'applying', 'settling', 'completed', 'refused']),
  createdAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
});
const Proof = z.strictObject({
  schema: z.literal('consumer-update-owner-proof/v1'),
  lease: Lease,
  capturedAt: UtcInstantSchema,
  legacyInvocationIds: z.array(z.string()).length(0),
  supportedMutatorRevision: Sha256HexSchema,
});
const Authority = z.strictObject({
  schema: z.literal('consumer-update-authority/v2'),
  consumerRoot: z.string().startsWith('/'),
  updaterDigest: Sha256HexSchema,
  protocol: z.literal('owner-file/v1'),
  issuedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
  quiescenceEvidenceRef: z.string().min(1),
  signature: z.string().min(1),
});

/** `ConsumerUpdateAdmissionResponseSchema` of 0.234.0, with the worker's own check of the field. */
export const Frozen0234AdmissionResponseSchema = z
  .strictObject({ receipt: Authority, exactProof: Proof })
  .refine((response) => response.exactProof.legacyInvocationIds.length === 0);

/** `ConsumerUpdateOwnerStatusSchema` of 0.234.0: what an issuer of that release reads of a peer's status. */
export const Frozen0234OwnerStatusSchema = z.strictObject({
  schema: z.literal('consumer-update-owner-status/v1'),
  capturedAt: UtcInstantSchema,
  proofs: z.array(Proof),
  refusals: z.array(z.strictObject({ leaseId: z.uuid(), reason: z.string() })),
});

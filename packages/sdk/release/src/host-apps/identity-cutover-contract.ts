import { z } from 'zod';
import { AbsolutePathSchema, absolutePath } from '../../../src/absolute-path.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { DeploymentRepositoryKeySchema } from '../contract/runtime-manifest.ts';
import { ObservationCutoverHistorySchema } from '../node/observation/cutover/observation-cutover-history-contract.ts';

export const HostAppsIdentityCutoverRequestSchema = z.strictObject({
  schema: z.literal('host-apps-identity-cutover-request/v1'),
  sourceIdentity: ReleaseObservationIdentitySchema,
  targetRuntimeRoot: absolutePath('target runtime root must be absolute'),
  targetReleaseSha: GitShaSchema,
  expectedCatalogRevision: z.number().int().nonnegative(),
});
export type HostAppsIdentityCutoverRequest = z.infer<
  typeof HostAppsIdentityCutoverRequestSchema
>;

export const HostAppsIdentityCutoverExecuteRequestSchema =
  HostAppsIdentityCutoverRequestSchema.extend({
    requestId: z.uuid(),
    expectedPreviewDigest: Sha256HexSchema,
  }).strict();
export type HostAppsIdentityCutoverExecuteRequest = z.infer<
  typeof HostAppsIdentityCutoverExecuteRequestSchema
>;

const HostAppsIdentityCutoverRefusalReasonSchema = z.enum([
  'stale-catalog-revision',
  'source-deployment-not-found',
  'target-identity-unchanged',
  'target-deployment-exists',
  'source-root-ownership-missing',
  'target-root-owned',
  'target-release-not-serving',
  'target-manifest-missing',
  'target-manifest-invalid',
  'target-repository-missing',
  'source-active-manifest-missing',
  'target-active-manifest-exists',
  'source-runtime-transitioned',
  'target-runtime-transitioned',
  'target-reservation-exists',
]);
export type HostAppsIdentityCutoverRefusalReason = z.infer<
  typeof HostAppsIdentityCutoverRefusalReasonSchema
>;

const HostAppsIdentityCutoverPreviewBaseSchema = z.object({
  schema: z.literal('host-apps-identity-cutover-preview/v1'),
});

export const HostAppsIdentityCutoverPreviewSchema = z.discriminatedUnion('status', [
  HostAppsIdentityCutoverPreviewBaseSchema.extend({
    status: z.literal('ready'),
    request: HostAppsIdentityCutoverRequestSchema,
    digest: Sha256HexSchema,
    source: z.strictObject({
      catalogRevision: z.number().int().nonnegative(),
      rootRevision: z.number().int().nonnegative(),
      reservationRevision: z.number().int().nonnegative(),
      activeRegistrySha256: Sha256HexSchema,
    }),
    target: z.strictObject({
      identity: ReleaseObservationIdentitySchema,
      repositoryId: DeploymentRepositoryKeySchema,
      runtimeRoot: AbsolutePathSchema,
      releaseSha: GitShaSchema,
      manifestSha256: Sha256HexSchema,
      targets: z.number().int().nonnegative(),
      routes: z.number().int().nonnegative(),
      reservations: z.number().int().nonnegative(),
      /**
       * Retained releases sealed under the source identity. After the cutover
       * they stay on disk and in the catalog, marked with that identity, and
       * cannot be rolled back to: named here so the operator reads it before
       * executing, not after the first refused rollback.
       */
      releasesBeforeCutover: z.array(GitShaSchema),
    }),
  }).strict(),
  HostAppsIdentityCutoverPreviewBaseSchema.extend({
    status: z.literal('refused'),
    reason: HostAppsIdentityCutoverRefusalReasonSchema,
  }).strict(),
]);
export type HostAppsIdentityCutoverPreview = z.infer<
  typeof HostAppsIdentityCutoverPreviewSchema
>;

export const HostAppsIdentityCutoverReceiptSchema = z.strictObject({
  schema: z.literal('host-apps-identity-cutover-receipt/v1'),
  requestId: z.uuid(),
  previewDigest: Sha256HexSchema,
  committedAt: UtcInstantSchema,
  sourceIdentity: ReleaseObservationIdentitySchema,
  targetIdentity: ReleaseObservationIdentitySchema,
  targetRepositoryId: DeploymentRepositoryKeySchema,
  targetRuntimeRoot: AbsolutePathSchema,
  targetReleaseSha: GitShaSchema,
  catalogRevision: z.number().int().positive(),
  rootRevision: z.number().int().positive(),
  reservationRevision: z.number().int().positive(),
  observationHistory: ObservationCutoverHistorySchema.optional(),
});
export type HostAppsIdentityCutoverReceipt = z.infer<
  typeof HostAppsIdentityCutoverReceiptSchema
>;

const HostAppsIdentityCutoverExecuteBaseSchema = z.object({
  schema: z.literal('host-apps-identity-cutover-execute/v1'),
});

export const HostAppsIdentityCutoverExecuteResultSchema = z.discriminatedUnion('status', [
  HostAppsIdentityCutoverExecuteBaseSchema.extend({
    status: z.enum(['committed', 'replayed']),
    receipt: HostAppsIdentityCutoverReceiptSchema,
  }).strict(),
  HostAppsIdentityCutoverExecuteBaseSchema.extend({
    status: z.literal('stale-preview'),
  }).strict(),
  HostAppsIdentityCutoverExecuteBaseSchema.extend({
    status: z.literal('idempotency-conflict'),
  }).strict(),
  HostAppsIdentityCutoverExecuteBaseSchema.extend({
    status: z.literal('refused'),
    reason: HostAppsIdentityCutoverRefusalReasonSchema,
  }).strict(),
  HostAppsIdentityCutoverExecuteBaseSchema.extend({
    status: z.literal('failed'),
    reason: z.literal('rolled-back'),
  }).strict(),
]);
export type HostAppsIdentityCutoverExecuteResult = z.infer<
  typeof HostAppsIdentityCutoverExecuteResultSchema
>;

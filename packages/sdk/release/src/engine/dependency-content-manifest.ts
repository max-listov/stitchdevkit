import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ObjectFingerprintSchema } from './dependency-object-proof.ts';

export const RelativePathSchema = z
  .string()
  .min(1)
  .refine((value) => !path.isAbsolute(value) && !value.split(/[\\/]/u).includes('..'));

export const DependencyContentEntrySchema = z.strictObject({
  path: RelativePathSchema,
  objectId: Sha256HexSchema,
  contentSha256: Sha256HexSchema,
  mode: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  objectFingerprint: ObjectFingerprintSchema.nullable().default(null),
});

export const DependencyDirectoryEntrySchema = z.strictObject({
  path: RelativePathSchema,
  mode: z.number().int().nonnegative(),
  children: z.array(z.string().min(1)).max(1_000_000),
});

export const DependencySymlinkEntrySchema = z.strictObject({
  path: RelativePathSchema,
  target: z.string().min(1),
});

export const DependencyContentReuseIdentitySchema = z.strictObject({
  prepareCacheKey: Sha256HexSchema,
  runnerSha256: Sha256HexSchema,
  rootsDigest: Sha256HexSchema,
  policyDigest: Sha256HexSchema,
});

const DependencyContentOperationSchema = z.strictObject({
  id: z.enum([
    'topology-walk',
    'content-hashing',
    'object-publication',
    'manifest-publication',
  ]),
  durationMs: z.number().int().nonnegative(),
});

export const DependencyContentManifestSchema = z.strictObject({
  schema: z.literal('dependency-content-manifest/v1'),
  releaseSha: GitShaSchema,
  roots: z.array(RelativePathSchema),
  entries: z.array(DependencyContentEntrySchema).max(1_000_000),
  directories: z.array(DependencyDirectoryEntrySchema).max(1_000_000).default([]),
  symlinks: z.array(DependencySymlinkEntrySchema).max(1_000_000).default([]),
  reuseIdentity: DependencyContentReuseIdentitySchema.nullable().default(null),
  proof: z.enum(['measured', 'reused']).default('measured'),
  reuseDecision: z
    .enum([
      'not-requested',
      'evidence-missing',
      'evidence-invalid',
      'boundary-mismatch',
      'object-mismatch',
      'reused',
    ])
    .default('not-requested'),
  reuseRefusal: z
    .strictObject({
      code: z.enum([
        'evidence-missing',
        'evidence-invalid',
        'boundary-mismatch',
        'object-mismatch',
      ]),
      path: RelativePathSchema.nullable(),
      reason: z.string().min(1),
    })
    .nullable()
    .default(null),
  proofDurationMs: z.number().int().nonnegative().default(0),
  operations: z.array(DependencyContentOperationSchema).default([]),
  logicalBytes: z.number().int().nonnegative(),
  exclusiveBytes: z.literal(0),
  sharedBytes: z.number().int().nonnegative(),
  objectsCreated: z.number().int().nonnegative(),
  objectsReused: z.number().int().nonnegative(),
});

export type DependencyContentManifest = z.infer<typeof DependencyContentManifestSchema>;

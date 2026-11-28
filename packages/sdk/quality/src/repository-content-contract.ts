import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../src/wire-primitives.ts';
import { RepositoryInspectionLimitsSchema } from './repository-content-limits.ts';

export const RepositoryRelativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.includes('\\') &&
      !value.includes('\0') &&
      !value.includes(':') &&
      value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    'Expected a normalized repository-relative path',
  );
export const RepositoryIdSchema = z.string().min(1).max(200);

/**
 * What part a repository plays, and how far its content may travel.
 *
 * Both live here rather than beside the reader that happens to ask, because a
 * second spelling of a role is how two documents start disagreeing about one
 * repository — and this package holds more than one document about a
 * repository. Whoever adds a role adds it once.
 */
export const RepositoryRoleSchema = z.enum([
  'source',
  'private-workspace',
  /**
   * A repository that exists to prove the product's platform works, rather than
   * to hold the product.
   *
   * Neither of the first two fits and both were being stretched to hold it: as a
   * source it claims to be where the product lives, as a private workspace it
   * claims to be the product's internal half. It is neither — it is a stand the
   * product is checked against, and an aggregator listing products would show a
   * second source for one product and refuse the pair.
   */
  'acceptance-stand',
  /**
   * A repository the product uses without being where the product comes from.
   *
   * Same distinction, the other way round: a companion is shipped beside a
   * product — a bot, a site, a generator — and calling it a source of the product
   * makes the product look as though it has several.
   */
  'product-companion',
]);
type RepositoryRole = z.infer<typeof RepositoryRoleSchema>;
export const RepositoryPolicySchema = z.enum([
  'own-private',
  'public-source',
  'client-source',
]);
export type RepositoryPolicy = z.infer<typeof RepositoryPolicySchema>;

export const RepositorySurfaceSchema = z.strictObject({
  path: RepositoryRelativePathSchema,
  classification: z.enum(['deliverable', 'internal', 'unclassified']),
});
type RepositorySurface = z.infer<typeof RepositorySurfaceSchema>;

/**
 * What the content inspector is given, once a declaration has been read.
 *
 * There is no schema for this shape and that is the point. It used to be a
 * second declaration document, parsed from its own file, and its two rules —
 * that a private workspace keeps its content, and that one path is classified
 * once — were the only things that made it more than a type. When the reader
 * moved to the repository's single declaration, one of those rules was carried
 * across by hand and the other was left behind: `inspectRepositoryContent`
 * answered `conforms` for a declaration listing one path twice under two
 * classifications, because the finder takes whichever entry comes first. The
 * schema still existed, still exported, still green in its own tests, so every
 * signal said the rule was enforced while no live path could reach it.
 *
 * Both rules now live where the shape is built, in `repositoryContentFromDeclaration`,
 * because that is the only way in.
 */
export type RepositoryContentDeclaration = {
  schemaVersion: 1;
  repositoryId: string;
  role: RepositoryRole;
  policy: RepositoryPolicy;
  documentationRoots: string[];
  backlogRoots: string[];
  surfaces: RepositorySurface[];
};

export const RepositoryEvidenceOperationSchema = z.enum([
  'repository.build-independence/v1',
  'repository.publication-history/v1',
  'repository.backup/v1',
]);
const StatusSchema = z.enum(['conforms', 'violation', 'unknown']);
/** Attestations are supplied by a trusted caller; the reader never executes these operations. */
export const RepositoryOperationEvidenceSchema = z.strictObject({
  operation: RepositoryEvidenceOperationSchema,
  repositoryId: RepositoryIdSchema,
  inputDigest: Sha256HexSchema,
  status: StatusSchema,
  reason: z.string().min(1).max(1024),
  scope: z.string().min(1).max(512),
  validatorVersion: z.string().min(1).max(200),
  observedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
});
export type RepositoryOperationEvidence = z.infer<
  typeof RepositoryOperationEvidenceSchema
>;

const RepositoryObservationSchema = z.strictObject({
  status: StatusSchema,
  reason: z.string().min(1).max(1024),
  scope: z.string().min(1).max(512),
  provenance: z.enum(['inspection', 'caller-attestation', 'not-observed']),
  evidence: RepositoryOperationEvidenceSchema.nullable(),
});
export type RepositoryObservation = z.infer<typeof RepositoryObservationSchema>;
const RepositoryContentFindingSchema = z.strictObject({
  path: z.string().max(512),
  reason: z.enum([
    'symlink',
    'special-file',
    'internal-content',
    'unclassified',
    'missing-root',
    'not-directory',
    'unavailable',
    'limit',
    'changed',
  ]),
});
export type RepositoryContentFinding = z.infer<typeof RepositoryContentFindingSchema>;
export const RepositoryContentReceiptSchema = z.strictObject({
  schema: z.literal('repository-content-receipt/v1'),
  repositoryId: RepositoryIdSchema,
  validatorVersion: z.string().min(1).max(200),
  observedAt: UtcInstantSchema,
  inputRevision: z.string().min(1).max(200).nullable(),
  inputDigest: Sha256HexSchema,
  policyDigest: Sha256HexSchema,
  complete: z.boolean(),
  limits: RepositoryInspectionLimitsSchema.optional(),
  entries: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  findings: z.array(RepositoryContentFindingSchema).max(256),
  findingsTruncated: z.boolean(),
  observations: z.strictObject({
    identity: RepositoryObservationSchema,
    documentation: RepositoryObservationSchema,
    contentBoundary: RepositoryObservationSchema,
    buildIndependence: RepositoryObservationSchema,
    publicationHistory: RepositoryObservationSchema,
    backup: RepositoryObservationSchema,
  }),
  receiptDigest: Sha256HexSchema,
});
export type RepositoryContentReceipt = z.infer<typeof RepositoryContentReceiptSchema>;

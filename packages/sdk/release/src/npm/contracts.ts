import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { SemanticVersionSchema } from '../../../src/semantic-version.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';

/** Canonical public npm registry origin used for trusted OIDC publications. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

/**
 * Default upper bound for waiting until all three npm surfaces (version document + tarball,
 * abbreviated packument, and SLSA provenance attestation) serve a newly published version.
 * Real OIDC publishes on npm can take 10–15 minutes of asynchronous tarball CDN replication
 * and provenance indexing before all surfaces converge.
 */
export const DEFAULT_NPM_VISIBILITY_TIMEOUT_MS = 20 * 60_000;

/** Default interval between visibility polls. */
export const DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS = 5_000;

/** SLSA provenance v1 predicate type published by npm Trusted Publishing. */
export const SLSA_PROVENANCE_PREDICATE_TYPE = 'https://slsa.dev/provenance/v1';

/** In-toto statement envelope media type expected in npm DSSE attestation bundles. */
export const IN_TOTO_PAYLOAD_TYPE = 'application/vnd.in-toto+json';

/** GitHub-hosted Actions builder identity expected in npm SLSA provenance statements. */
export const GITHUB_HOSTED_BUILDER_ID = 'https://github.com/actions/runner/github-hosted';

export const NpmPublicationErrorCodeSchema = z.enum([
  'invalid-configuration',
  'invalid-package-archive',
  'registry-http-error',
  'registry-response-oversized',
  'registry-identity-mismatch',
  'registry-metadata-only',
  'registry-tarball-mismatch',
  'visibility-timeout',
  'oidc-context-invalid',
  'archive-changed',
  'npm-publish-failed',
  'npm-install-failed',
  'npm-audit-signatures-failed',
  'provenance-missing',
  'provenance-mismatch',
  'aborted',
]);
export type NpmPublicationErrorCode = z.infer<typeof NpmPublicationErrorCodeSchema>;

/** Typed failure thrown across npm trusted publication and provenance verification. */
export class NpmPublicationError extends CodedError<NpmPublicationErrorCode> {
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: NpmPublicationErrorCode,
    message: string,
    options?: ErrorOptions & { details?: Readonly<Record<string, unknown>> },
  ) {
    super(code, message, options);
    this.details = options?.details;
  }
}

export const NpmPackageNameSchema = z
  .string()
  .min(1)
  .max(214)
  .regex(/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
export type NpmPackageName = z.infer<typeof NpmPackageNameSchema>;

export const Sha512HexSchema = z.string().regex(/^[0-9a-f]{128}$/);
export type Sha512Hex = z.infer<typeof Sha512HexSchema>;

export const Sha512IntegritySchema = z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/);
export type Sha512Integrity = z.infer<typeof Sha512IntegritySchema>;

export const GithubRepositorySlugSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/);
export type GithubRepositorySlug = z.infer<typeof GithubRepositorySlugSchema>;

/** Whether `slug` is a strict GitHub `owner/repo` slug without `.` or `..` path segments. */
export function isValidGithubRepositorySlug(slug: string): boolean {
  if (!GithubRepositorySlugSchema.safeParse(slug).success) return false;
  const [owner, repo] = slug.split('/');
  return (
    owner !== undefined &&
    repo !== undefined &&
    owner !== '.' &&
    owner !== '..' &&
    repo !== '.' &&
    repo !== '..'
  );
}

export const WorkflowPathSchema = z
  .string()
  .regex(/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/);
export type WorkflowPath = z.infer<typeof WorkflowPathSchema>;

export const ReleaseTagSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine(
    (value) => !value.includes('..') && !value.endsWith('/'),
    'release tag must not contain parent segments or trailing slash',
  );
export type ReleaseTag = z.infer<typeof ReleaseTagSchema>;

export const GitWorkflowRefSchema = z
  .string()
  .regex(/^refs\/(?:tags|heads)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine(
    (value) => !value.includes('..') && !value.endsWith('/'),
    'workflow ref must not contain parent segments or trailing slash',
  );
export type GitWorkflowRef = z.infer<typeof GitWorkflowRefSchema>;

export const TrustedNpmSourceSchema = z.strictObject({
  repository: GithubRepositorySlugSchema,
  tag: ReleaseTagSchema,
  sha: GitShaSchema,
  workflowPath: WorkflowPathSchema,
  /**
   * Exact git ref recorded in GitHub OIDC (`GITHUB_REF`) and SLSA provenance (`workflow.ref`).
   * Defaults to `refs/tags/<tag>`. Supply `refs/heads/<branch>` only when verifying a
   * workflow_dispatch run triggered on a branch ref rather than `--ref <tag>`.
   */
  workflowRef: GitWorkflowRefSchema.optional(),
  registry: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  /** Allow loopback HTTP (`127.0.0.1`, `localhost`, `[::1]`) registries in tests. */
  allowLoopbackHttp: z.boolean().optional(),
});
export type TrustedNpmSource = z.infer<typeof TrustedNpmSourceSchema>;

export const TrustedNpmSourceOverrideSchema = z.strictObject({
  repository: GithubRepositorySlugSchema.optional(),
  tag: ReleaseTagSchema.optional(),
  sha: GitShaSchema.optional(),
  workflowPath: WorkflowPathSchema.optional(),
  workflowRef: GitWorkflowRefSchema.optional(),
});
export type TrustedNpmSourceOverride = z.infer<typeof TrustedNpmSourceOverrideSchema>;

export const TrustedNpmPackageSubjectSchema = z.strictObject({
  name: NpmPackageNameSchema,
  version: SemanticVersionSchema,
  archivePath: absolutePath('archivePath must be an absolute path'),
  bytes: z.number().int().positive(),
  sha256: Sha256HexSchema,
  sha512: Sha512HexSchema.optional(),
  integrity: Sha512IntegritySchema.optional(),
  /** Optional provenance source override for packages reused from an earlier tag/commit. */
  source: TrustedNpmSourceOverrideSchema.optional(),
});
export type TrustedNpmPackageSubject = z.infer<typeof TrustedNpmPackageSubjectSchema>;

export const RegistryPackageInspectionStatusSchema = z.enum([
  'missing',
  'metadata-only',
  'tarball-mismatch',
  'verified',
]);
export type RegistryPackageInspectionStatus = z.infer<
  typeof RegistryPackageInspectionStatusSchema
>;

export const RegistryPackageInspectionSchema = z.strictObject({
  status: RegistryPackageInspectionStatusSchema,
  name: NpmPackageNameSchema,
  version: SemanticVersionSchema,
  integrity: Sha512IntegritySchema.nullable(),
  tarballUrl: z.string().nullable(),
  detail: z.string().min(1),
});
export type RegistryPackageInspection = z.infer<typeof RegistryPackageInspectionSchema>;

export const NpmVisibilityResultSchema = z.strictObject({
  name: NpmPackageNameSchema,
  version: SemanticVersionSchema,
  integrity: Sha512IntegritySchema,
  tarballUrl: z.url({ protocol: /^https?$/ }),
  attestationUrl: z.url({ protocol: /^https?$/ }),
  attempts: z.number().int().positive(),
  elapsedMs: z.number().nonnegative(),
});
export type NpmVisibilityResult = z.infer<typeof NpmVisibilityResultSchema>;

export const VerifiedNpmPackageProvenanceSchema = z.strictObject({
  name: NpmPackageNameSchema,
  version: SemanticVersionSchema,
  integrity: Sha512IntegritySchema,
  sha512: Sha512HexSchema,
  invocationId: z.url({ protocol: /^https$/ }),
  attestationUrl: z.url({ protocol: /^https?$/ }),
  repository: GithubRepositorySlugSchema,
  workflowPath: WorkflowPathSchema,
  workflowRef: GitWorkflowRefSchema,
  sha: GitShaSchema,
});
export type VerifiedNpmPackageProvenance = z.infer<
  typeof VerifiedNpmPackageProvenanceSchema
>;

export const PublishTrustedNpmResultSchema = z.strictObject({
  published: z.array(z.string().min(1)),
  reused: z.array(z.string().min(1)),
  visibility: z.array(NpmVisibilityResultSchema),
});
export type PublishTrustedNpmResult = z.infer<typeof PublishTrustedNpmResultSchema>;

/** Neutral structural fetch contract compatible with both `@types/node` and `@types/bun`. */
export type NpmRegistryFetch = (
  url: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface NpmCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type NpmCommandRunner = (input: {
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}) => Promise<NpmCommandResult>;

export interface NpmPublicationDependencies {
  readonly fetch?: NpmRegistryFetch;
  readonly runCommand?: NpmCommandRunner;
  readonly pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly onProgress?: (line: string) => void;
  readonly scratchBase?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolvedPackageArchive {
  readonly subject: TrustedNpmPackageSubject;
  readonly sha256: string;
  readonly sha512Hex: string;
  readonly integrity: string;
  readonly bytes: number;
}

export interface ResolvedTrustedNpmSource {
  readonly repository: string;
  readonly tag: string;
  readonly sha: string;
  readonly workflowPath: string;
  readonly workflowRef: string;
  readonly registryUrl: URL;
  readonly allowLoopbackHttp: boolean;
}

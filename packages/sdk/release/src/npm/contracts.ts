import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { SemanticVersionSchema } from '../../../src/semantic-version.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';

/** Canonical public npm registry origin used for trusted OIDC publications. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

/**
 * Default upper bound for waiting until all three npm surfaces (version document + tarball,
 * abbreviated packument, and SLSA provenance attestation) serve a newly published version.
 * Real OIDC publishes on npm routinely experience 3–5 minutes of asynchronous provenance
 * indexing and CDN edge replication lag before all surfaces converge.
 */
export const DEFAULT_NPM_VISIBILITY_TIMEOUT_MS = 6 * 60_000;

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

/** Compute the canonical SRI `sha512-<base64>` string for raw archive bytes. */
export function sha512Integrity(bytes: Uint8Array): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

/** Compute lower-case 128-character hexadecimal SHA-512 digest for SLSA subject comparison. */
export function sha512Hex(bytes: Uint8Array): string {
  return createHash('sha512').update(bytes).digest('hex');
}

/** Validate a registry origin: HTTPS-only by default, loopback HTTP only when explicitly enabled. */
export function parseRegistryOrigin(
  rawRegistry: string | undefined,
  allowLoopbackHttp = false,
): URL {
  const value = rawRegistry ?? DEFAULT_NPM_REGISTRY;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (cause) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `invalid npm registry URL: ${value}`,
      { cause },
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `npm registry URL must not carry credentials, query or fragment: ${parsed.origin}`,
    );
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (normalizedPath !== '') {
    throw new NpmPublicationError(
      'invalid-configuration',
      `npm registry URL must be a bare origin without a path: ${parsed.origin}${parsed.pathname}`,
    );
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]' ||
    parsed.hostname === '::1';
  if (parsed.protocol === 'https:') {
    return new URL(parsed.origin);
  }
  if (parsed.protocol === 'http:' && allowLoopbackHttp && isLoopback) {
    return new URL(parsed.origin);
  }
  throw new NpmPublicationError(
    'invalid-configuration',
    `npm registry URL must use https: ${parsed.origin}`,
  );
}

/**
 * Encode a package name for npm registry path segments (`GET /<pkg>`, `GET /<pkg>/<ver>`,
 * `GET /-/npm/v1/attestations/<pkg>@<ver>`): keep literal `@` and percent-encode `/` as `%2F`.
 */
export function encodeRegistryPackageSegment(name: string): string {
  const valid = NpmPackageNameSchema.parse(name);
  return valid.replace('/', '%2F');
}

/**
 * Format the Package URL (purl) written into npm SLSA provenance statements:
 * scoped packages encode `@` as `%40` while keeping `/` literal (`pkg:npm/%40scope/pkg@ver`).
 */
export function formatNpmPurl(name: string, version: string): string {
  const validName = NpmPackageNameSchema.parse(name);
  const validVersion = SemanticVersionSchema.parse(version);
  return `pkg:npm/${validName.replace('@', '%40')}@${validVersion}`;
}

/**
 * Validate `dist.attestations.url` against the trusted registry origin and package identity.
 * Live npm returns lowercase `%2f` with a literal `@` for scoped packages
 * (`/-/npm/v1/attestations/@scope%2fpkg@1.0.0`), while proxies may return `%2F` or `%40`.
 */
export function assertAttestationUrlMatches(
  rawUrl: string,
  registryOrigin: string,
  name: string,
  version: string,
): URL {
  const validName = NpmPackageNameSchema.parse(name);
  const validVersion = SemanticVersionSchema.parse(version);
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (cause) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `invalid npm attestation URL for ${validName}@${validVersion}`,
      { cause },
    );
  }
  if (
    url.origin !== registryOrigin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `unexpected attestation URL origin or components for ${validName}@${validVersion}: ${url.origin}`,
    );
  }
  const expectedPrefix = '/-/npm/v1/attestations/';
  if (!url.pathname.startsWith(expectedPrefix)) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `unexpected attestation path prefix for ${validName}@${validVersion}: ${url.pathname}`,
    );
  }
  const tail = url.pathname.slice(expectedPrefix.length);
  const suffix = `@${validVersion}`;
  if (!tail.endsWith(suffix)) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `attestation URL version mismatch for ${validName}@${validVersion}: ${url.pathname}`,
    );
  }
  const encodedPkg = tail.slice(0, tail.length - suffix.length);
  let matchesPkg: boolean;
  if (validName.startsWith('@')) {
    const slash = validName.indexOf('/');
    const scope = validName.slice(1, slash);
    const pkg = validName.slice(slash + 1);
    const expectedVariants = new Set([
      `@${scope}%2f${pkg}`,
      `@${scope}%2F${pkg}`,
      `%40${scope}%2f${pkg}`,
      `%40${scope}%2F${pkg}`,
      `@${scope}/${pkg}`,
    ]);
    matchesPkg = expectedVariants.has(encodedPkg);
  } else {
    matchesPkg = encodedPkg === validName;
  }
  if (!matchesPkg) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `attestation URL package mismatch for ${validName}@${validVersion}: ${url.pathname}`,
    );
  }
  return url;
}

/** Resolve source defaults and per-package overrides into one canonical source descriptor. */
export function resolveTrustedNpmSource(
  base: TrustedNpmSource,
  override?: TrustedNpmSourceOverride,
): ResolvedTrustedNpmSource {
  const parsedBase = TrustedNpmSourceSchema.parse(base);
  const parsedOverride = override
    ? TrustedNpmSourceOverrideSchema.parse(override)
    : undefined;
  const repository = parsedOverride?.repository ?? parsedBase.repository;
  const tag = parsedOverride?.tag ?? parsedBase.tag;
  const sha = parsedOverride?.sha ?? parsedBase.sha;
  const workflowPath = parsedOverride?.workflowPath ?? parsedBase.workflowPath;
  const workflowRef =
    parsedOverride?.workflowRef ??
    (parsedOverride?.tag !== undefined
      ? `refs/tags/${parsedOverride.tag}`
      : (parsedBase.workflowRef ?? `refs/tags/${tag}`));
  const allowLoopbackHttp = parsedBase.allowLoopbackHttp ?? false;
  const registryUrl = parseRegistryOrigin(parsedBase.registry, allowLoopbackHttp);
  return {
    repository,
    tag,
    sha,
    workflowPath,
    workflowRef: GitWorkflowRefSchema.parse(workflowRef),
    registryUrl,
    allowLoopbackHttp,
  };
}

/** Reject duplicate package names within one publication or verification batch. */
export function assertUniqueSubjects(
  subjects: readonly TrustedNpmPackageSubject[],
): void {
  const seen = new Set<string>();
  for (const subject of subjects) {
    if (seen.has(subject.name)) {
      throw new NpmPublicationError(
        'invalid-configuration',
        `duplicate package subject in release set: ${subject.name}`,
      );
    }
    seen.add(subject.name);
  }
}

/**
 * Read a sealed local `.tgz` archive from disk and verify its declared size, SHA-256,
 * optional SHA-512 hex, and optional SRI integrity before contacting npm.
 */
export async function readSealedPackageArchive(
  rawSubject: TrustedNpmPackageSubject,
): Promise<ResolvedPackageArchive> {
  const subject = TrustedNpmPackageSubjectSchema.parse(rawSubject);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(subject.archivePath));
  } catch (cause) {
    throw new NpmPublicationError(
      'invalid-package-archive',
      `cannot read sealed archive for ${subject.name}@${subject.version}: ${subject.archivePath}`,
      { cause },
    );
  }
  if (bytes.byteLength !== subject.bytes) {
    throw new NpmPublicationError(
      'archive-changed',
      `archive size changed for ${subject.name}@${subject.version}: expected ${subject.bytes} bytes, observed ${bytes.byteLength}`,
    );
  }
  const actualSha256 = sha256Hex(bytes);
  if (actualSha256 !== subject.sha256) {
    throw new NpmPublicationError(
      'archive-changed',
      `archive SHA-256 changed for ${subject.name}@${subject.version}`,
    );
  }
  const actualSha512Hex = sha512Hex(bytes);
  const actualIntegrity = sha512Integrity(bytes);
  if (subject.sha512 !== undefined && subject.sha512 !== actualSha512Hex) {
    throw new NpmPublicationError(
      'invalid-package-archive',
      `declared sha512 does not match archive bytes for ${subject.name}@${subject.version}`,
    );
  }
  if (subject.integrity !== undefined && subject.integrity !== actualIntegrity) {
    throw new NpmPublicationError(
      'invalid-package-archive',
      `declared integrity does not match archive bytes for ${subject.name}@${subject.version}`,
    );
  }
  return {
    subject,
    sha256: actualSha256,
    sha512Hex: actualSha512Hex,
    integrity: actualIntegrity,
    bytes: bytes.byteLength,
  };
}

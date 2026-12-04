import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { SemanticVersionSchema } from '../../../src/semantic-version.ts';
import {
  DEFAULT_NPM_REGISTRY,
  GitWorkflowRefSchema,
  NpmPackageNameSchema,
  NpmPublicationError,
  type ResolvedPackageArchive,
  type ResolvedTrustedNpmSource,
  type TrustedNpmPackageSubject,
  TrustedNpmPackageSubjectSchema,
  type TrustedNpmSource,
  type TrustedNpmSourceOverride,
  TrustedNpmSourceOverrideSchema,
  TrustedNpmSourceSchema,
} from './contracts.ts';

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

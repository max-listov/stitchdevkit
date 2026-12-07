import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { compareSemanticVersions, SemanticVersionSchema } from '../semantic-version.ts';

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
export const REGISTRY_LATEST_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const REGISTRY_PACKUMENT_MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
const REGISTRY_HTTP_TIMEOUT_MS = 30_000;
const MAX_NPMRC_BYTES = 65_536;
const LATEST_FALLBACK_HTTP_STATUSES = new Set([400, 404, 405, 406, 501]);

export interface RegistryVersionMetadata {
  readonly deprecated?: string;
}

export interface RegistryPackageMetadata {
  readonly 'dist-tags'?: Readonly<Record<string, string | undefined>>;
  readonly versions?: Readonly<Record<string, RegistryVersionMetadata | undefined>>;
}

export interface RegistryConfig {
  readonly defaultRegistry: string;
  readonly scopedRegistries: Readonly<Record<string, string>>;
}

export interface RegistryFetchOptions {
  readonly registryUrl?: string;
  readonly signal?: AbortSignal;
  readonly maxLatestBytes?: number;
  readonly maxPackumentBytes?: number;
}

export type RegistryMetadataFetcher = (
  packageName: string,
  options?: RegistryFetchOptions,
) => Promise<RegistryPackageMetadata>;

const RegistryVersionMetadataSchema = z.object({
  deprecated: z.string().optional(),
});

const RegistryPackageMetadataSchema = z.object({
  'dist-tags': z.record(z.string(), z.string()).optional(),
  versions: z.record(z.string(), RegistryVersionMetadataSchema).optional(),
});

const RegistrySingleVersionSchema = z.object({
  name: z.string().optional(),
  version: z.string().min(1),
  deprecated: z.string().optional(),
});

function isNonEmptyDeprecation(deprecated: string | undefined): boolean {
  return typeof deprecated === 'string' && deprecated.trim().length > 0;
}

/** True only for a clean `X.Y.Z` semantic version without prerelease or build metadata. */
export function isStableSemanticVersion(version: string): boolean {
  if (version.includes('-') || version.includes('+')) return false;
  return SemanticVersionSchema.safeParse(version).success;
}

/** True when `version` in `metadata` carries a non-empty deprecation notice. */
export function isDeprecatedVersion(
  metadata: RegistryPackageMetadata,
  version: string,
): boolean {
  const versions = metadata.versions;
  if (versions === undefined || !Object.hasOwn(versions, version)) return false;
  return isNonEmptyDeprecation(versions[version]?.deprecated);
}

/**
 * Choose the latest stable non-deprecated version from npm package metadata.
 *
 * Prefers `dist-tags.latest` when it names a valid non-prerelease version present in `versions`
 * without a deprecation notice. Falls back to scanning `versions` for the highest non-prerelease,
 * non-deprecated SemVer only when `dist-tags.latest` is absent, prerelease, missing or deprecated.
 */
export function resolveLatestStableVersion(
  packageName: string,
  metadata: RegistryPackageMetadata,
): string {
  const latestTag = metadata['dist-tags']?.latest;
  const versions = metadata.versions;
  if (
    typeof latestTag === 'string' &&
    isStableSemanticVersion(latestTag) &&
    versions !== undefined &&
    Object.hasOwn(versions, latestTag) &&
    versions[latestTag] !== undefined &&
    !isDeprecatedVersion(metadata, latestTag)
  ) {
    return latestTag;
  }

  let best: string | null = null;
  if (versions !== undefined) {
    for (const [version, entry] of Object.entries(versions)) {
      if (entry === undefined) continue;
      if (!isStableSemanticVersion(version)) continue;
      if (isDeprecatedVersion(metadata, version)) continue;
      if (best === null || compareSemanticVersions(version, best) > 0) {
        best = version;
      }
    }
  }
  if (best === null) {
    throw new Error(
      `No non-deprecated stable version found in registry metadata for ${packageName}`,
    );
  }
  return best;
}

function normalizeRegistryUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["']|["']$/gu, '');
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // tolerates: malformed .npmrc registry entry; ignored here in favor of fallback registry.
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return parsed.toString().replace(/\/+$/u, '');
}

/** Read default and scoped registry URLs from `<root>/.npmrc` without reading credentials. */
export async function readNpmrcRegistryConfig(
  root: string,
  overrideRegistryUrl?: string,
): Promise<RegistryConfig> {
  let defaultRegistry = DEFAULT_NPM_REGISTRY;
  const scopedRegistries: Record<string, string> = {};
  const raw = await readBoundedRegularFileOrNull(
    path.join(root, '.npmrc'),
    MAX_NPMRC_BYTES,
  );
  if (raw !== null) {
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith(';')) {
        continue;
      }
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim();
      if (key === 'registry') {
        const normalized = normalizeRegistryUrl(value);
        if (normalized !== null) defaultRegistry = normalized;
      } else if (key.startsWith('@') && key.endsWith(':registry')) {
        const scope = key.slice(0, -':registry'.length);
        const normalized = normalizeRegistryUrl(value);
        if (normalized !== null) scopedRegistries[scope] = normalized;
      }
    }
  }
  if (overrideRegistryUrl !== undefined) {
    const normalized = normalizeRegistryUrl(overrideRegistryUrl);
    if (normalized === null) {
      throw new Error(`Invalid registry URL override: ${overrideRegistryUrl}`);
    }
    defaultRegistry = normalized;
  }
  return { defaultRegistry, scopedRegistries };
}

/** Resolve the registry base URL for one npm package name. */
export function registryUrlForPackage(
  packageName: string,
  config: RegistryConfig,
): string {
  if (packageName.startsWith('@')) {
    const slashIndex = packageName.indexOf('/');
    if (slashIndex > 1) {
      const scope = packageName.slice(0, slashIndex);
      const scoped = config.scopedRegistries[scope];
      if (scoped !== undefined) return scoped;
    }
  }
  return config.defaultRegistry;
}

function encodePackagePath(packageName: string): string {
  if (packageName.startsWith('@')) {
    return `@${encodeURIComponent(packageName.slice(1))}`;
  }
  return encodeURIComponent(packageName);
}

type BoundedResponseRead =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: 'oversized';
      readonly maxBytes: number;
      readonly declaredBytes?: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid-utf8';
      readonly cause: unknown;
    };

function decodeUtf8Bounded(bytes: Uint8Array): BoundedResponseRead {
  try {
    return {
      ok: true,
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    };
  } catch (cause) {
    return { ok: false, reason: 'invalid-utf8', cause };
  }
}

function assertPositiveByteBound(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}: expected a positive integer byte limit`);
  }
  return value;
}

function resolveResponseByteBounds(options?: RegistryFetchOptions): {
  readonly maxLatestBytes: number;
  readonly maxPackumentBytes: number;
} {
  const maxPackumentBytes =
    options?.maxPackumentBytes === undefined
      ? REGISTRY_PACKUMENT_MAX_RESPONSE_BYTES
      : assertPositiveByteBound('maxPackumentBytes', options.maxPackumentBytes);
  const requestedLatestBytes =
    options?.maxLatestBytes === undefined
      ? REGISTRY_LATEST_MAX_RESPONSE_BYTES
      : assertPositiveByteBound('maxLatestBytes', options.maxLatestBytes);
  return {
    maxLatestBytes: Math.min(requestedLatestBytes, maxPackumentBytes),
    maxPackumentBytes,
  };
}

/**
 * Read a UTF-8 HTTP body up to `maxBytes`, returning a typed overflow or UTF-8 failure outcome
 * instead of throwing while wrapping transport/abort read errors with package and URL context.
 */
async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  context: { readonly packageName: string; readonly url: string },
): Promise<BoundedResponseRead> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim())) {
    const declared = Number(contentLength.trim());
    if (declared > maxBytes) {
      // tolerates: draining oversized body stream after rejecting by Content-Length header.
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'oversized', maxBytes, declaredBytes: declared };
    }
  }
  if (!response.body) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (cause) {
      throw new Error(
        `Failed to fetch registry metadata for ${context.packageName} from ${context.url}`,
        { cause },
      );
    }
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: 'oversized', maxBytes };
    }
    return decodeUtf8Bounded(bytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let part: Awaited<ReturnType<typeof reader.read>>;
      try {
        part = await reader.read();
      } catch (cause) {
        throw new Error(
          `Failed to fetch registry metadata for ${context.packageName} from ${context.url}`,
          { cause },
        );
      }
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        return { ok: false, reason: 'oversized', maxBytes };
      }
      chunks.push(part.value);
    }
  } finally {
    // tolerates: stream reader cleanup after read completion or byte-budget abort.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  chunks.length = 0;
  return decodeUtf8Bounded(merged);
}

/**
 * Attempt the lightweight `/<pkg>/latest` single-version endpoint first.
 *
 * Returns synthesized `RegistryPackageMetadata` only when `latest` is a clean non-deprecated
 * stable SemVer matching `packageName`; returns `null` to fall back to the full packument when
 * `/latest` is unsupported, prerelease, deprecated, oversized, or non-standard; throws immediately
 * on network/abort errors or non-fallback HTTP errors (such as 401/403/429/5xx).
 */
async function fetchLatestVersionFastPath(input: {
  readonly packageName: string;
  readonly url: string;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
}): Promise<RegistryPackageMetadata | null> {
  let response: Response;
  try {
    response = await fetch(input.url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: input.signal,
    });
  } catch (cause) {
    throw new Error(
      `Failed to fetch registry metadata for ${input.packageName} from ${input.url}`,
      { cause },
    );
  }
  if (!response.ok) {
    // tolerates: draining non-OK HTTP body before fallback or refusing the registry lookup.
    await response.body?.cancel().catch(() => undefined);
    if (LATEST_FALLBACK_HTTP_STATUSES.has(response.status)) return null;
    throw new Error(
      `Registry lookup for ${input.packageName} returned HTTP ${response.status} (${input.url})`,
    );
  }
  const body = await readBoundedResponseText(response, input.maxBytes, {
    packageName: input.packageName,
    url: input.url,
  });
  if (!body.ok) return null;
  const parsed = RegistrySingleVersionSchema.safeParse(parseJsonOrNull(body.text));
  if (!parsed.success) return null;
  if (parsed.data.name !== undefined && parsed.data.name !== input.packageName) {
    return null;
  }
  if (
    !isStableSemanticVersion(parsed.data.version) ||
    isNonEmptyDeprecation(parsed.data.deprecated)
  ) {
    return null;
  }
  return {
    'dist-tags': { latest: parsed.data.version },
    versions: { [parsed.data.version]: {} },
  };
}

/** Fetch the bounded abbreviated npm packument (`/<pkg>`) when `/<pkg>/latest` is insufficient. */
async function fetchFullPackument(input: {
  readonly packageName: string;
  readonly url: string;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
}): Promise<RegistryPackageMetadata> {
  let response: Response;
  try {
    response = await fetch(input.url, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9',
      },
      signal: input.signal,
    });
  } catch (cause) {
    throw new Error(
      `Failed to fetch registry metadata for ${input.packageName} from ${input.url}`,
      { cause },
    );
  }
  if (!response.ok) {
    // tolerates: draining non-OK HTTP body before refusing the registry lookup.
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Registry lookup for ${input.packageName} returned HTTP ${response.status} (${input.url})`,
    );
  }
  const body = await readBoundedResponseText(response, input.maxBytes, {
    packageName: input.packageName,
    url: input.url,
  });
  if (!body.ok) {
    if (body.reason === 'invalid-utf8') {
      throw new Error(
        `Registry metadata for ${input.packageName} (${input.url}) is not valid UTF-8`,
        { cause: body.cause },
      );
    }
    const suffix =
      body.declaredBytes === undefined ? '' : ` (Content-Length: ${body.declaredBytes})`;
    throw new Error(
      `registry metadata for ${input.packageName} exceeded ${body.maxBytes} bytes${suffix}`,
    );
  }
  const parsed = RegistryPackageMetadataSchema.safeParse(parseJsonOrNull(body.text));
  if (!parsed.success) {
    throw new Error(
      `Registry metadata for ${input.packageName} (${input.url}) is not valid JSON`,
    );
  }
  return parsed.data;
}

/**
 * Fetch npm package metadata with bounded timeout and response size.
 *
 * Queries the single-version `/<pkg>/latest` manifest first so large packages with clean stable
 * `latest` tags avoid downloading multi-megabyte packuments, falling back to the bounded
 * abbreviated packument `/<pkg>` when `latest` is prerelease, deprecated, missing, or unsupported.
 */
export const fetchNpmRegistryMetadata: RegistryMetadataFetcher = async (
  packageName,
  options,
) => {
  const { maxLatestBytes, maxPackumentBytes } = resolveResponseByteBounds(options);
  const baseUrl = (options?.registryUrl ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/u, '');
  const encodedPackage = encodePackagePath(packageName);
  const timeoutSignal = AbortSignal.timeout(REGISTRY_HTTP_TIMEOUT_MS);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const fastPath = await fetchLatestVersionFastPath({
    packageName,
    url: `${baseUrl}/${encodedPackage}/latest`,
    signal,
    maxBytes: maxLatestBytes,
  });
  if (fastPath !== null) return fastPath;

  return await fetchFullPackument({
    packageName,
    url: `${baseUrl}/${encodedPackage}`,
    signal,
    maxBytes: maxPackumentBytes,
  });
};

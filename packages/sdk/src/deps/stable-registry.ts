import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { compareSemanticVersions, SemanticVersionSchema } from '../semantic-version.ts';

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
const REGISTRY_HTTP_TIMEOUT_MS = 30_000;
const REGISTRY_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_NPMRC_BYTES = 65_536;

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

export type RegistryMetadataFetcher = (
  packageName: string,
  options?: {
    readonly registryUrl?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<RegistryPackageMetadata>;

const RegistryVersionMetadataSchema = z.looseObject({
  deprecated: z.string().optional(),
});

const RegistryPackageMetadataSchema = z.looseObject({
  'dist-tags': z.record(z.string(), z.string()).optional(),
  versions: z.record(z.string(), RegistryVersionMetadataSchema).optional(),
});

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
  const deprecated = versions[version]?.deprecated;
  return typeof deprecated === 'string' && deprecated.trim().length > 0;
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

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim())) {
    const declared = Number(contentLength.trim());
    if (declared > maxBytes) {
      // tolerates: draining oversized body stream after rejecting by Content-Length header.
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `${label} exceeded ${maxBytes} bytes (Content-Length: ${declared})`,
      );
    }
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`${label} exceeded ${maxBytes} bytes`);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        throw new Error(`${label} exceeded ${maxBytes} bytes`);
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
  return new TextDecoder('utf-8', { fatal: true }).decode(merged);
}

/** Fetch abbreviated npm package metadata with bounded timeout and response size. */
export const fetchNpmRegistryMetadata: RegistryMetadataFetcher = async (
  packageName,
  options,
) => {
  const baseUrl = (options?.registryUrl ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/u, '');
  const url = `${baseUrl}/${encodePackagePath(packageName)}`;
  const timeoutSignal = AbortSignal.timeout(REGISTRY_HTTP_TIMEOUT_MS);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9',
      },
      signal,
    });
  } catch (cause) {
    throw new Error(`Failed to fetch registry metadata for ${packageName} from ${url}`, {
      cause,
    });
  }
  if (!response.ok) {
    // tolerates: draining non-OK HTTP body before refusing the registry lookup.
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Registry lookup for ${packageName} returned HTTP ${response.status} (${url})`,
    );
  }
  const text = await readBoundedResponseText(
    response,
    REGISTRY_MAX_RESPONSE_BYTES,
    `registry metadata for ${packageName}`,
  );
  const parsed = RegistryPackageMetadataSchema.safeParse(parseJsonOrNull(text));
  if (!parsed.success) {
    throw new Error(`Registry metadata for ${packageName} (${url}) is not valid JSON`);
  }
  return parsed.data;
};

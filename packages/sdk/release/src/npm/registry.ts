import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  NpmPublicationError,
  type NpmRegistryFetch,
  type RegistryPackageInspection,
  RegistryPackageInspectionSchema,
  type ResolvedPackageArchive,
  Sha512IntegritySchema,
  type TrustedNpmPackageSubject,
} from './contracts.ts';
import {
  encodeRegistryPackageSegment,
  parseRegistryOrigin,
  readSealedPackageArchive,
} from './package-archive.ts';
import {
  ATTEMPT_HTTP_TIMEOUT_MS,
  assertSameRegistryOriginUrl,
  combineSignals,
  defaultFetch,
  fetchRegistryJson,
  readBoundedResponseBytes,
  VERSION_DOC_MAX_BYTES,
} from './registry-http.ts';

const VersionDocumentSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  dist: z
    .object({
      tarball: z.url({ protocol: /^https?$/ }).optional(),
      integrity: z.string().min(1).optional(),
      attestations: z
        .object({
          url: z.url({ protocol: /^https?$/ }),
          provenance: z
            .object({
              predicateType: z.string().min(1),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

export type RegistryVersionMetadataInspection =
  | { readonly ready: false; readonly inspection: RegistryPackageInspection }
  | {
      readonly ready: true;
      readonly tarballUrl: URL;
      readonly integrity: string;
    };

/**
 * Inspect only the lightweight `GET /<pkg>/<version>` JSON document without downloading the
 * tarball bytes. Used by `waitForNpmVisibility` to avoid re-downloading an immutable tarball
 * across polling ticks once its bytes have been verified.
 */
export async function inspectResolvedRegistryVersionMetadata(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<RegistryVersionMetadataInspection> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const segment = encodeRegistryPackageSegment(subject.name);
  const versionUrl = `${input.registryUrl.origin}/${segment}/${encodeURIComponent(subject.version)}`;

  const metaResponse = await fetchRegistryJson({
    url: versionUrl,
    maxBytes: VERSION_DOC_MAX_BYTES,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    label: `npm version document for ${id}`,
  });
  if (metaResponse.status === 404) {
    return {
      ready: false,
      inspection: RegistryPackageInspectionSchema.parse({
        status: 'missing',
        name: subject.name,
        version: subject.version,
        integrity: null,
        tarballUrl: null,
        detail: `${id} is not present in ${input.registryUrl.origin}`,
      }),
    };
  }

  const parsedMeta = VersionDocumentSchema.safeParse(metaResponse.data);
  if (!parsedMeta.success) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `npm version document for ${id} failed schema validation`,
      { cause: parsedMeta.error },
    );
  }
  const meta = parsedMeta.data;
  if (meta.name !== subject.name || meta.version !== subject.version) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `npm version document returned ${meta.name}@${meta.version} instead of ${id}`,
    );
  }
  const tarballRaw = meta.dist?.tarball;
  const integrityRaw = meta.dist?.integrity;
  if (!tarballRaw || !integrityRaw) {
    return {
      ready: false,
      inspection: RegistryPackageInspectionSchema.parse({
        status: 'metadata-only',
        name: subject.name,
        version: subject.version,
        integrity: null,
        tarballUrl: tarballRaw ?? null,
        detail: `${id} metadata lacks dist.tarball or dist.integrity`,
      }),
    };
  }
  const tarballUrl = assertSameRegistryOriginUrl(
    tarballRaw,
    input.registryUrl.origin,
    `tarball for ${id}`,
  );
  const parsedIntegrity = Sha512IntegritySchema.safeParse(integrityRaw);
  if (!parsedIntegrity.success) {
    return {
      ready: false,
      inspection: RegistryPackageInspectionSchema.parse({
        status: 'tarball-mismatch',
        name: subject.name,
        version: subject.version,
        integrity: null,
        tarballUrl: tarballUrl.href,
        detail: `${id} registry dist.integrity is not canonical sha512 SRI`,
      }),
    };
  }
  if (parsedIntegrity.data !== input.archive.integrity) {
    return {
      ready: false,
      inspection: RegistryPackageInspectionSchema.parse({
        status: 'tarball-mismatch',
        name: subject.name,
        version: subject.version,
        integrity: parsedIntegrity.data,
        tarballUrl: tarballUrl.href,
        detail: `${id} registry integrity differs from sealed candidate archive`,
      }),
    };
  }
  return {
    ready: true,
    tarballUrl,
    integrity: parsedIntegrity.data,
  };
}

/**
 * Download and verify the exact tarball bytes at `tarballUrl` against the sealed candidate.
 */
export async function verifyResolvedRegistryTarball(input: {
  readonly archive: ResolvedPackageArchive;
  readonly tarballUrl: URL;
  readonly integrity: string;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<RegistryPackageInspection> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const { tarballUrl, integrity } = input;

  let archiveResponse: Response;
  try {
    archiveResponse = await input.fetchImpl(tarballUrl.href, {
      method: 'GET',
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
      signal: input.signal,
    });
  } catch (cause) {
    if (input.signal.aborted) {
      throw new NpmPublicationError('aborted', `tarball download for ${id} aborted`, {
        cause,
      });
    }
    throw new NpmPublicationError(
      'registry-http-error',
      `tarball download for ${id} failed`,
      { cause },
    );
  }
  if (archiveResponse.status === 404) {
    // tolerates: draining 404 tarball body before reporting metadata-only state.
    await archiveResponse.body?.cancel().catch(() => {});
    return RegistryPackageInspectionSchema.parse({
      status: 'metadata-only',
      name: subject.name,
      version: subject.version,
      integrity,
      tarballUrl: tarballUrl.href,
      detail: `${id} metadata exists but dist.tarball returned HTTP 404`,
    });
  }
  if (!archiveResponse.ok) {
    // tolerates: draining non-OK tarball body before reporting HTTP failure.
    await archiveResponse.body?.cancel().catch(() => {});
    throw new NpmPublicationError(
      'registry-http-error',
      `tarball download for ${id} returned HTTP ${archiveResponse.status}`,
      { details: { status: archiveResponse.status, url: tarballUrl.href } },
    );
  }

  let downloaded: Uint8Array;
  try {
    downloaded = await readBoundedResponseBytes(
      archiveResponse,
      input.archive.bytes,
      `tarball for ${id}`,
    );
  } catch (error) {
    if (
      error instanceof NpmPublicationError &&
      error.code === 'registry-response-oversized'
    ) {
      return RegistryPackageInspectionSchema.parse({
        status: 'tarball-mismatch',
        name: subject.name,
        version: subject.version,
        integrity,
        tarballUrl: tarballUrl.href,
        detail: `${id} registry tarball is larger than sealed candidate (${input.archive.bytes} bytes)`,
      });
    }
    throw error;
  }

  if (
    downloaded.byteLength !== input.archive.bytes ||
    sha256Hex(downloaded) !== input.archive.sha256
  ) {
    return RegistryPackageInspectionSchema.parse({
      status: 'tarball-mismatch',
      name: subject.name,
      version: subject.version,
      integrity,
      tarballUrl: tarballUrl.href,
      detail: `${id} registry tarball bytes differ from sealed candidate archive`,
    });
  }

  return RegistryPackageInspectionSchema.parse({
    status: 'verified',
    name: subject.name,
    version: subject.version,
    integrity,
    tarballUrl: tarballUrl.href,
    detail: `${id} matches sealed candidate archive bytes and integrity`,
  });
}

export async function inspectResolvedRegistryPackage(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<RegistryPackageInspection> {
  const metadata = await inspectResolvedRegistryVersionMetadata(input);
  if (!metadata.ready) {
    return metadata.inspection;
  }
  return await verifyResolvedRegistryTarball({
    archive: input.archive,
    tarballUrl: metadata.tarballUrl,
    integrity: metadata.integrity,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
  });
}

/**
 * Inspect whether a sealed package version exists in npm and whether its served tarball
 * matches the candidate archive byte-for-byte.
 */
export async function inspectRegistryPackage(input: {
  readonly subject: TrustedNpmPackageSubject;
  readonly registry?: string;
  readonly allowLoopbackHttp?: boolean;
  readonly signal?: AbortSignal;
  readonly fetch?: NpmRegistryFetch;
}): Promise<RegistryPackageInspection> {
  const archive = await readSealedPackageArchive(input.subject);
  const registryUrl = parseRegistryOrigin(
    input.registry,
    input.allowLoopbackHttp ?? false,
  );
  const signal = combineSignals(input.signal, ATTEMPT_HTTP_TIMEOUT_MS);
  return await inspectResolvedRegistryPackage({
    archive,
    registryUrl,
    fetchImpl: input.fetch ?? defaultFetch(),
    signal,
  });
}

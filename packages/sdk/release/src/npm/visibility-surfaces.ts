import { z } from 'zod';
import {
  IN_TOTO_PAYLOAD_TYPE,
  NpmPublicationError,
  type NpmRegistryFetch,
  type ResolvedPackageArchive,
  SLSA_PROVENANCE_PREDICATE_TYPE,
} from './contracts.ts';
import {
  assertAttestationUrlMatches,
  encodeRegistryPackageSegment,
} from './package-archive.ts';
import {
  inspectResolvedRegistryVersionMetadata,
  verifyResolvedRegistryTarball,
} from './registry.ts';
import { fetchRegistryJson } from './registry-http.ts';

/** Abbreviated packuments for packages with long histories exceed 1 MiB; bound at 16 MiB. */
const ABBREVIATED_PACKUMENT_MAX_BYTES = 16 * 1024 * 1024;
const ATTESTATIONS_MAX_BYTES = 4 * 1024 * 1024;
const ABBREVIATED_PACKUMENT_ACCEPT = 'application/vnd.npm.install-v1+json';

const AbbreviatedPackumentSchema = z.object({
  name: z.string().min(1),
  versions: z.record(
    z.string(),
    z.object({
      name: z.string().optional(),
      version: z.string().optional(),
      dist: z
        .object({
          integrity: z.string().optional(),
          tarball: z.string().optional(),
        })
        .optional(),
    }),
  ),
});

const AttestationBundleEnvelopeSchema = z.object({
  attestations: z.array(
    z.object({
      predicateType: z.string().min(1),
      bundle: z
        .object({
          dsseEnvelope: z
            .object({
              payloadType: z.string().min(1),
              payload: z.string().min(1),
              signatures: z.array(z.unknown()).min(1),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
});

function isTransientRegistryError(error: unknown): error is NpmPublicationError {
  return (
    error instanceof NpmPublicationError &&
    (error.code === 'registry-http-error' || error.code === 'aborted')
  );
}

async function checkAbbreviatedPackument(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<{ ready: true } | { ready: false; reason: string }> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const url = `${input.registryUrl.origin}/${encodeRegistryPackageSegment(subject.name)}`;
  const result = await fetchRegistryJson({
    url,
    maxBytes: ABBREVIATED_PACKUMENT_MAX_BYTES,
    accept: ABBREVIATED_PACKUMENT_ACCEPT,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    label: `abbreviated packument for ${subject.name}`,
  });
  if (result.status === 404) {
    return {
      ready: false,
      reason: `abbreviated packument for ${subject.name} returned HTTP 404`,
    };
  }
  const parsed = AbbreviatedPackumentSchema.safeParse(result.data);
  if (!parsed.success || parsed.data.name !== subject.name) {
    return {
      ready: false,
      reason: `abbreviated packument for ${subject.name} failed validation`,
    };
  }
  const entry = parsed.data.versions[subject.version];
  if (!entry) {
    return {
      ready: false,
      reason: `abbreviated packument for ${subject.name} does not list ${subject.version} yet`,
    };
  }
  if (entry.dist?.integrity !== input.archive.integrity) {
    throw new NpmPublicationError(
      'registry-tarball-mismatch',
      `abbreviated packument integrity for ${id} differs from sealed candidate archive`,
    );
  }
  return { ready: true };
}

async function checkSlsaAttestationSurface(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<{ ready: true; attestationUrl: string } | { ready: false; reason: string }> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const rawUrl = `${input.registryUrl.origin}/-/npm/v1/attestations/${encodeRegistryPackageSegment(subject.name)}@${encodeURIComponent(subject.version)}`;
  const attestationUrl = assertAttestationUrlMatches(
    rawUrl,
    input.registryUrl.origin,
    subject.name,
    subject.version,
  );
  const result = await fetchRegistryJson({
    url: attestationUrl.href,
    maxBytes: ATTESTATIONS_MAX_BYTES,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    label: `npm attestations for ${id}`,
  });
  if (result.status === 404) {
    return { ready: false, reason: `attestations endpoint for ${id} returned HTTP 404` };
  }
  const parsed = AttestationBundleEnvelopeSchema.safeParse(result.data);
  if (!parsed.success) {
    return { ready: false, reason: `attestations response for ${id} is incomplete` };
  }
  const slsaEntries = parsed.data.attestations.filter(
    (entry) =>
      entry.predicateType === SLSA_PROVENANCE_PREDICATE_TYPE &&
      entry.bundle?.dsseEnvelope?.payloadType === IN_TOTO_PAYLOAD_TYPE &&
      entry.bundle.dsseEnvelope.payload.length > 0 &&
      entry.bundle.dsseEnvelope.signatures.length >= 1,
  );
  if (slsaEntries.length === 0) {
    return {
      ready: false,
      reason: `attestations endpoint for ${id} does not serve SLSA provenance v1 yet`,
    };
  }
  if (slsaEntries.length !== 1) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `expected exactly one SLSA provenance statement for ${id}, observed ${slsaEntries.length}`,
    );
  }
  return { ready: true, attestationUrl: attestationUrl.href };
}

export type VisibilityTickOutcome =
  | {
      readonly ready: true;
      readonly acceptedByRegistry: true;
      readonly verifiedTarballUrl: string;
      readonly tarballUrl: string;
      readonly attestationUrl: string;
    }
  | {
      readonly ready: false;
      readonly acceptedByRegistry: boolean;
      readonly verifiedTarballUrl: string | null;
      readonly pendingSurfaces: readonly string[];
      readonly reason: string;
      readonly cause: unknown;
    };

/**
 * Probe all three npm surfaces concurrently without re-downloading an already-verified immutable
 * tarball, then evaluate pending and error states in deterministic surface order.
 */
export async function evaluateVisibilityTick(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly attemptSignal: AbortSignal;
  readonly outerSignal: AbortSignal | undefined;
  readonly id: string;
  readonly verifiedTarballUrl: string | null;
}): Promise<VisibilityTickOutcome> {
  const [metaSettled, packumentSettled, attestationSettled] = await Promise.allSettled([
    inspectResolvedRegistryVersionMetadata({
      archive: input.archive,
      registryUrl: input.registryUrl,
      fetchImpl: input.fetchImpl,
      signal: input.attemptSignal,
    }),
    checkAbbreviatedPackument({
      archive: input.archive,
      registryUrl: input.registryUrl,
      fetchImpl: input.fetchImpl,
      signal: input.attemptSignal,
    }),
    checkSlsaAttestationSurface({
      archive: input.archive,
      registryUrl: input.registryUrl,
      fetchImpl: input.fetchImpl,
      signal: input.attemptSignal,
    }),
  ]);

  if (input.outerSignal?.aborted) {
    const firstRejected = [metaSettled, packumentSettled, attestationSettled].find(
      (settled) => settled.status === 'rejected',
    );
    throw new NpmPublicationError('aborted', `visibility wait for ${input.id} aborted`, {
      cause:
        input.outerSignal.reason ??
        (firstRejected?.status === 'rejected' ? firstRejected.reason : undefined),
    });
  }

  let acceptedByRegistry = false;
  let verifiedTarballUrl = input.verifiedTarballUrl;
  let readyTarballUrl: string | null = null;
  const pending: {
    readonly surface: string;
    readonly reason: string;
    readonly cause?: unknown;
  }[] = [];

  if (metaSettled.status === 'rejected') {
    if (!isTransientRegistryError(metaSettled.reason)) {
      throw metaSettled.reason;
    }
    pending.push({
      surface: 'version-doc',
      reason: metaSettled.reason.message,
      cause: metaSettled.reason,
    });
  } else if (!metaSettled.value.ready) {
    const { inspection } = metaSettled.value;
    if (inspection.status === 'tarball-mismatch') {
      throw new NpmPublicationError('registry-tarball-mismatch', inspection.detail);
    }
    if (inspection.status === 'metadata-only') {
      acceptedByRegistry = true;
    }
    pending.push({ surface: 'version-doc', reason: inspection.detail });
  } else {
    acceptedByRegistry = true;
    const { tarballUrl, integrity } = metaSettled.value;
    if (verifiedTarballUrl === tarballUrl.href) {
      readyTarballUrl = tarballUrl.href;
    } else {
      try {
        const tarballInspection = await verifyResolvedRegistryTarball({
          archive: input.archive,
          tarballUrl,
          integrity,
          fetchImpl: input.fetchImpl,
          signal: input.attemptSignal,
        });
        if (tarballInspection.status === 'tarball-mismatch') {
          throw new NpmPublicationError(
            'registry-tarball-mismatch',
            tarballInspection.detail,
          );
        }
        if (tarballInspection.status === 'verified') {
          verifiedTarballUrl = tarballUrl.href;
          readyTarballUrl = tarballUrl.href;
        } else {
          pending.push({ surface: 'tarball', reason: tarballInspection.detail });
        }
      } catch (error) {
        if (input.outerSignal?.aborted) {
          throw new NpmPublicationError(
            'aborted',
            `visibility wait for ${input.id} aborted`,
            { cause: input.outerSignal.reason ?? error },
          );
        }
        if (!isTransientRegistryError(error)) {
          throw error;
        }
        pending.push({ surface: 'tarball', reason: error.message, cause: error });
      }
    }
  }

  if (packumentSettled.status === 'rejected') {
    if (!isTransientRegistryError(packumentSettled.reason)) {
      throw packumentSettled.reason;
    }
    pending.push({
      surface: 'abbreviated-packument',
      reason: packumentSettled.reason.message,
      cause: packumentSettled.reason,
    });
  } else if (!packumentSettled.value.ready) {
    pending.push({
      surface: 'abbreviated-packument',
      reason: packumentSettled.value.reason,
    });
  }

  let attestationUrl: string | null = null;
  if (attestationSettled.status === 'rejected') {
    if (!isTransientRegistryError(attestationSettled.reason)) {
      throw attestationSettled.reason;
    }
    pending.push({
      surface: 'slsa-attestation',
      reason: attestationSettled.reason.message,
      cause: attestationSettled.reason,
    });
  } else if (!attestationSettled.value.ready) {
    pending.push({
      surface: 'slsa-attestation',
      reason: attestationSettled.value.reason,
    });
  } else {
    attestationUrl = attestationSettled.value.attestationUrl;
  }

  if (pending.length === 0 && readyTarballUrl !== null && attestationUrl !== null) {
    return {
      ready: true,
      acceptedByRegistry: true,
      verifiedTarballUrl: readyTarballUrl,
      tarballUrl: readyTarballUrl,
      attestationUrl,
    };
  }
  const first = pending[0];
  return {
    ready: false,
    acceptedByRegistry,
    verifiedTarballUrl,
    pendingSurfaces: pending.map((item) => item.surface),
    reason: first?.reason ?? `visibility barrier for ${input.id} is still pending`,
    cause: first?.cause,
  };
}

import { z } from 'zod';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  GITHUB_HOSTED_BUILDER_ID,
  IN_TOTO_PAYLOAD_TYPE,
  NpmPublicationError,
  type NpmRegistryFetch,
  type ResolvedPackageArchive,
  type ResolvedTrustedNpmSource,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  type TrustedNpmSource,
  type VerifiedNpmPackageProvenance,
  VerifiedNpmPackageProvenanceSchema,
} from './contracts.ts';
import {
  assertAttestationUrlMatches,
  encodeRegistryPackageSegment,
  formatNpmPurl,
  resolveTrustedNpmSource,
} from './package-archive.ts';
import { fetchRegistryJson } from './registry-http.ts';

const PROVENANCE_MAX_BYTES = 4 * 1024 * 1024;
const PROVENANCE_HTTP_TIMEOUT_MS = 30_000;

const TrustedVersionMetadataSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  _npmUser: z.object({
    trustedPublisher: z.object({
      id: z.literal('github'),
    }),
  }),
  dist: z.object({
    integrity: z.string().min(1),
    attestations: z.object({
      url: z.url({ protocol: /^https?$/ }),
      provenance: z.object({
        predicateType: z.literal(SLSA_PROVENANCE_PREDICATE_TYPE),
      }),
    }),
  }),
});

const AttestationListSchema = z.object({
  attestations: z.array(
    z.object({
      predicateType: z.string().min(1),
      bundle: z.object({
        dsseEnvelope: z.object({
          payloadType: z.string().min(1),
          payload: z.string().min(1),
          signatures: z.array(z.unknown()).min(1),
        }),
      }),
    }),
  ),
});

const SlsaProvenanceStatementSchema = z.object({
  _type: z.literal('https://in-toto.io/Statement/v1'),
  predicateType: z.literal(SLSA_PROVENANCE_PREDICATE_TYPE),
  subject: z
    .array(
      z.object({
        name: z.string().min(1),
        digest: z.object({
          sha512: z.string().min(1),
        }),
      }),
    )
    .length(1),
  predicate: z.object({
    buildDefinition: z.object({
      externalParameters: z.object({
        workflow: z.object({
          ref: z.string().min(1),
          repository: z.string().min(1),
          path: z.string().min(1),
        }),
      }),
      resolvedDependencies: z.array(
        z.object({
          uri: z.string().min(1),
          digest: z.object({
            gitCommit: z.string().min(1),
          }),
        }),
      ),
    }),
    runDetails: z.object({
      builder: z.object({
        id: z.string().min(1),
      }),
      metadata: z.object({
        invocationId: z.url({ protocol: /^https$/ }),
      }),
    }),
  }),
});

/**
 * Verify a decoded in-toto SLSA v1 provenance statement against the exact package identity,
 * archive SHA-512 hex digest, GitHub repository, workflow path, ref, commit SHA, and builder.
 * Returns the verified GitHub Actions invocation URL.
 */
export function assertNpmProvenanceStatement(input: {
  readonly statement: unknown;
  readonly package: { readonly name: string; readonly version: string };
  readonly sha512Hex: string;
  readonly source: TrustedNpmSource;
}): string {
  const resolvedSource = resolveTrustedNpmSource(input.source);
  return assertResolvedNpmProvenanceStatement({
    statement: input.statement,
    pkg: input.package,
    sha512Hex: input.sha512Hex,
    source: resolvedSource,
  });
}

export function assertResolvedNpmProvenanceStatement(input: {
  readonly statement: unknown;
  readonly pkg: { readonly name: string; readonly version: string };
  readonly sha512Hex: string;
  readonly source: ResolvedTrustedNpmSource;
}): string {
  const id = `${input.pkg.name}@${input.pkg.version}`;
  const parsed = SlsaProvenanceStatementSchema.safeParse(input.statement);
  if (!parsed.success) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance statement for ${id} failed schema validation`,
      { cause: parsed.error },
    );
  }
  const proof = parsed.data;
  const repoUrl = `https://github.com/${input.source.repository}`;
  const expectedRef = input.source.workflowRef;
  const expectedPurl = formatNpmPurl(input.pkg.name, input.pkg.version);
  const subject = proof.subject[0];
  const { buildDefinition, runDetails } = proof.predicate;
  const workflow = buildDefinition.externalParameters.workflow;
  const invocationPrefix = `${repoUrl}/actions/runs/`;

  if (subject?.name !== expectedPurl) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance subject name for ${id} does not match ${expectedPurl}`,
    );
  }
  if (subject.digest.sha512 !== input.sha512Hex) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance sha512 digest for ${id} differs from sealed archive`,
    );
  }
  if (workflow.repository !== repoUrl) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance repository for ${id} does not match ${repoUrl}`,
    );
  }
  if (workflow.ref !== expectedRef) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance workflow ref for ${id} is ${workflow.ref}, expected ${expectedRef}`,
    );
  }
  if (workflow.path !== input.source.workflowPath) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance workflow path for ${id} is ${workflow.path}, expected ${input.source.workflowPath}`,
    );
  }
  const expectedDependencyUri = `git+${repoUrl}@${expectedRef}`;
  const hasMatchingCommit = buildDefinition.resolvedDependencies.some(
    (entry) =>
      entry.uri === expectedDependencyUri && entry.digest.gitCommit === input.source.sha,
  );
  if (!hasMatchingCommit) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance resolvedDependencies for ${id} do not bind ${expectedDependencyUri} to ${input.source.sha}`,
    );
  }
  if (runDetails.builder.id !== GITHUB_HOSTED_BUILDER_ID) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance builder for ${id} is not github-hosted: ${runDetails.builder.id}`,
    );
  }
  const invocationId = runDetails.metadata.invocationId;
  if (
    !invocationId.startsWith(invocationPrefix) ||
    !/^\d+\/attempts\/\d+$/.test(invocationId.slice(invocationPrefix.length))
  ) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `SLSA provenance invocationId for ${id} does not match ${repoUrl} run format`,
    );
  }
  return invocationId;
}

/**
 * Fetch the npm version document and attestation bundle for a sealed archive and verify
 * trusted publisher metadata plus the full SLSA v1 statement binding.
 */
export async function verifyNpmAttestationIdentity(input: {
  readonly archive: ResolvedPackageArchive;
  readonly source: ResolvedTrustedNpmSource;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal?: AbortSignal;
}): Promise<VerifiedNpmPackageProvenance> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const localTimeout = AbortSignal.timeout(PROVENANCE_HTTP_TIMEOUT_MS);
  const signal = input.signal
    ? AbortSignal.any([input.signal, localTimeout])
    : localTimeout;
  const versionUrl = `${input.source.registryUrl.origin}/${encodeRegistryPackageSegment(subject.name)}/${encodeURIComponent(subject.version)}`;

  const metaResponse = await fetchRegistryJson({
    url: versionUrl,
    maxBytes: PROVENANCE_MAX_BYTES,
    fetchImpl: input.fetchImpl,
    signal,
    label: `npm trusted version metadata for ${id}`,
  });
  if (metaResponse.status === 404) {
    throw new NpmPublicationError(
      'provenance-missing',
      `npm version metadata is missing for ${id}`,
    );
  }
  const parsedMeta = TrustedVersionMetadataSchema.safeParse(metaResponse.data);
  if (!parsedMeta.success) {
    throw new NpmPublicationError(
      'provenance-missing',
      `npm version metadata for ${id} lacks GitHub trustedPublisher or SLSA provenance attestation reference`,
      { cause: parsedMeta.error },
    );
  }
  const meta = parsedMeta.data;
  if (meta.name !== subject.name || meta.version !== subject.version) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `npm version metadata returned ${meta.name}@${meta.version} instead of ${id}`,
    );
  }
  if (meta.dist.integrity !== input.archive.integrity) {
    throw new NpmPublicationError(
      'registry-tarball-mismatch',
      `npm version metadata dist.integrity for ${id} differs from sealed archive`,
    );
  }
  const attestationUrl = assertAttestationUrlMatches(
    meta.dist.attestations.url,
    input.source.registryUrl.origin,
    subject.name,
    subject.version,
  );

  const attestationResponse = await fetchRegistryJson({
    url: attestationUrl.href,
    maxBytes: PROVENANCE_MAX_BYTES,
    fetchImpl: input.fetchImpl,
    signal,
    label: `npm attestation bundle for ${id}`,
  });
  if (attestationResponse.status === 404) {
    throw new NpmPublicationError(
      'provenance-missing',
      `npm attestation bundle returned HTTP 404 for ${id}`,
    );
  }
  const parsedAttestations = AttestationListSchema.safeParse(attestationResponse.data);
  if (!parsedAttestations.success) {
    throw new NpmPublicationError(
      'provenance-missing',
      `npm attestation bundle for ${id} failed schema validation`,
      { cause: parsedAttestations.error },
    );
  }
  const slsaEntries = parsedAttestations.data.attestations.filter(
    (entry) =>
      entry.predicateType === SLSA_PROVENANCE_PREDICATE_TYPE &&
      entry.bundle.dsseEnvelope.payloadType === IN_TOTO_PAYLOAD_TYPE,
  );
  if (slsaEntries.length === 0) {
    throw new NpmPublicationError(
      'provenance-missing',
      `npm attestation bundle for ${id} contains no SLSA v1 provenance statement`,
    );
  }
  if (slsaEntries.length !== 1 || !slsaEntries[0]) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `expected exactly one SLSA v1 provenance statement for ${id}, observed ${slsaEntries.length}`,
    );
  }
  const decodedPayload = Buffer.from(
    slsaEntries[0].bundle.dsseEnvelope.payload,
    'base64',
  ).toString('utf8');
  const statementJson = parseJsonOrNull(decodedPayload);
  if (statementJson === null) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `decoded DSSE provenance payload for ${id} is not valid JSON`,
    );
  }
  const invocationId = assertResolvedNpmProvenanceStatement({
    statement: statementJson,
    pkg: { name: subject.name, version: subject.version },
    sha512Hex: input.archive.sha512Hex,
    source: input.source,
  });

  return VerifiedNpmPackageProvenanceSchema.parse({
    name: subject.name,
    version: subject.version,
    integrity: input.archive.integrity,
    sha512: input.archive.sha512Hex,
    invocationId,
    attestationUrl: attestationUrl.href,
    repository: input.source.repository,
    workflowPath: input.source.workflowPath,
    workflowRef: input.source.workflowRef,
    sha: input.source.sha,
  });
}

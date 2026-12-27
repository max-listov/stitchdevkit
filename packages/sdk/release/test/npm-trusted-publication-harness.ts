import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  GITHUB_HOSTED_BUILDER_ID,
  IN_TOTO_PAYLOAD_TYPE,
  NpmPublicationError,
  type NpmPublicationErrorCode,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  type TrustedNpmPackageSubject,
  type TrustedNpmSource,
} from '../src/npm/contracts.ts';
import { formatNpmPurl, sha512Hex, sha512Integrity } from '../src/npm/package-archive.ts';

const temp = temporaryRoots();

export const TEST_SHA = '5a44d81d30760e6ce8a81c82207f4e43bd467b54';
export const PRIOR_SHA = '1b88186477665d68baf3674176f7f85b12a0d02a';
export const BASE_SOURCE: TrustedNpmSource = {
  repository: 'example-org/example-pkg',
  tag: 'v1.2.0',
  sha: TEST_SHA,
  workflowPath: '.github/workflows/release.yml',
};

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function bytesResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(new Uint8Array(bytes), {
    status,
    headers: { 'content-type': 'application/octet-stream' },
  });
}

export function buildSlsaStatement(input: {
  name: string;
  version: string;
  sha512: string;
  repository?: string;
  workflowPath?: string;
  workflowRef?: string;
  sha?: string;
  builderId?: string;
  invocationId?: string;
  extraSubject?: { name: string; digest: { sha512: string } };
  splitResolvedDependencies?: boolean;
}) {
  const repository = input.repository ?? BASE_SOURCE.repository;
  const workflowPath = input.workflowPath ?? BASE_SOURCE.workflowPath;
  const workflowRef = input.workflowRef ?? `refs/tags/${BASE_SOURCE.tag}`;
  const sha = input.sha ?? BASE_SOURCE.sha;
  const repoUrl = `https://github.com/${repository}`;
  const resolvedDependencies = input.splitResolvedDependencies
    ? [
        {
          uri: `git+${repoUrl}@${workflowRef}`,
          digest: { gitCommit: '0000000000000000000000000000000000000000' },
        },
        {
          uri: `git+${repoUrl}@refs/tags/other`,
          digest: { gitCommit: sha },
        },
      ]
    : [
        {
          uri: `git+${repoUrl}@${workflowRef}`,
          digest: { gitCommit: sha },
        },
      ];
  return {
    _type: 'https://in-toto.io/Statement/v1',
    predicateType: SLSA_PROVENANCE_PREDICATE_TYPE,
    subject: [
      {
        name: formatNpmPurl(input.name, input.version),
        digest: { sha512: input.sha512 },
      },
      ...(input.extraSubject ? [input.extraSubject] : []),
    ],
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: {
            ref: workflowRef,
            repository: repoUrl,
            path: workflowPath,
          },
        },
        resolvedDependencies,
      },
      runDetails: {
        builder: {
          id: input.builderId ?? GITHUB_HOSTED_BUILDER_ID,
        },
        metadata: {
          invocationId: input.invocationId ?? `${repoUrl}/actions/runs/424242/attempts/1`,
        },
      },
    },
  };
}

export function buildAttestationBundle(statement: unknown, includePublishRecord = true) {
  const payload = Buffer.from(JSON.stringify(statement), 'utf8').toString('base64');
  return {
    attestations: [
      ...(includePublishRecord
        ? [
            {
              predicateType:
                'https://github.com/npm/attestation/tree/main/specs/publish/v0.1',
              bundle: {
                dsseEnvelope: {
                  payloadType: IN_TOTO_PAYLOAD_TYPE,
                  payload: Buffer.from('{}', 'utf8').toString('base64'),
                  signatures: [{ sig: 'publish-sig' }],
                },
              },
            },
          ]
        : []),
      {
        predicateType: SLSA_PROVENANCE_PREDICATE_TYPE,
        bundle: {
          dsseEnvelope: {
            payloadType: IN_TOTO_PAYLOAD_TYPE,
            payload,
            signatures: [{ sig: 'slsa-sig' }],
          },
        },
      },
    ],
  };
}

export async function createSealedFixture(
  name: string,
  version: string,
  content: string,
  sourceOverride?: TrustedNpmPackageSubject['source'],
): Promise<{
  subject: TrustedNpmPackageSubject;
  bytes: Uint8Array;
  sha512: string;
  integrity: string;
}> {
  const root = await temp('devkit-npm-fixture-');
  const bytes = new TextEncoder().encode(content);
  const archivePath = path.join(root, `${name.replace('/', '__')}-${version}.tgz`);
  await writeFile(archivePath, bytes);
  const subject: TrustedNpmPackageSubject = {
    name,
    version,
    archivePath,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
    ...(sourceOverride ? { source: sourceOverride } : {}),
  };
  return {
    subject,
    bytes,
    sha512: sha512Hex(bytes),
    integrity: sha512Integrity(bytes),
  };
}

export async function expectErrorCode(
  action: () => Promise<unknown>,
  expectedCode: NpmPublicationErrorCode,
): Promise<NpmPublicationError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(NpmPublicationError);
    if (error instanceof NpmPublicationError) {
      expect(error.code).toBe(expectedCode);
      return error;
    }
  }
  throw new Error(`Expected NpmPublicationError(${expectedCode}), but resolved`);
}

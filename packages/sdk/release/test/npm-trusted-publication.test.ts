import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  assertAttestationUrlMatches,
  assertGithubOidcPublishContext,
  assertNpmProvenanceStatement,
  encodeRegistryPackageSegment,
  formatNpmPurl,
  GITHUB_HOSTED_BUILDER_ID,
  IN_TOTO_PAYLOAD_TYPE,
  inspectRegistryPackage,
  type NpmCommandRunner,
  NpmPublicationError,
  type NpmPublicationErrorCode,
  type NpmRegistryFetch,
  parseRegistryOrigin,
  publishTrustedNpmPackages,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  sha512Hex,
  sha512Integrity,
  type TrustedNpmPackageSubject,
  type TrustedNpmSource,
  verifyTrustedNpmPackages,
  waitForNpmVisibility,
} from '../src/npm/index.ts';

const temp = temporaryRoots();

const TEST_SHA = '5a44d81d30760e6ce8a81c82207f4e43bd467b54';
const PRIOR_SHA = '1b88186477665d68baf3674176f7f85b12a0d02a';
const BASE_SOURCE: TrustedNpmSource = {
  repository: 'example-org/example-pkg',
  tag: 'v1.2.0',
  sha: TEST_SHA,
  workflowPath: '.github/workflows/release.yml',
};

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function bytesResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(new Uint8Array(bytes), {
    status,
    headers: { 'content-type': 'application/octet-stream' },
  });
}

function buildSlsaStatement(input: {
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

function buildAttestationBundle(statement: unknown, includePublishRecord = true) {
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

async function createSealedFixture(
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

async function expectErrorCode(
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

describe('npm URL, PURL and registry origin contracts', () => {
  test('formats registry segments, PURLs and attestation URLs for unscoped and scoped packages', () => {
    expect(encodeRegistryPackageSegment('example-pkg')).toBe('example-pkg');
    expect(encodeRegistryPackageSegment('@example/client')).toBe('@example%2Fclient');

    expect(formatNpmPurl('example-pkg', '1.2.0')).toBe('pkg:npm/example-pkg@1.2.0');
    expect(formatNpmPurl('@example/client', '0.32.1')).toBe(
      'pkg:npm/%40example/client@0.32.1',
    );

    // Live npm serves lowercase %2f with literal @ in dist.attestations.url for scoped packages.
    expect(
      assertAttestationUrlMatches(
        'https://registry.npmjs.org/-/npm/v1/attestations/@example%2fclient@0.32.1',
        'https://registry.npmjs.org',
        '@example/client',
        '0.32.1',
      ).pathname,
    ).toBe('/-/npm/v1/attestations/@example%2fclient@0.32.1');

    expect(
      assertAttestationUrlMatches(
        'https://registry.npmjs.org/-/npm/v1/attestations/%40example%2Fclient@0.32.1',
        'https://registry.npmjs.org',
        '@example/client',
        '0.32.1',
      ).pathname,
    ).toBe('/-/npm/v1/attestations/%40example%2Fclient@0.32.1');

    expect(() =>
      assertAttestationUrlMatches(
        'https://evil.example/-/npm/v1/attestations/example-pkg@1.2.0',
        'https://registry.npmjs.org',
        'example-pkg',
        '1.2.0',
      ),
    ).toThrow(NpmPublicationError);

    expect(() =>
      assertAttestationUrlMatches(
        'https://registry.npmjs.org/-/npm/v1/attestations/other-pkg@1.2.0',
        'https://registry.npmjs.org',
        'example-pkg',
        '1.2.0',
      ),
    ).toThrow(NpmPublicationError);
  });

  test('enforces HTTPS-only registry origin unless loopback HTTP is explicitly allowed', () => {
    expect(parseRegistryOrigin(undefined).origin).toBe('https://registry.npmjs.org');
    expect(parseRegistryOrigin('http://127.0.0.1:4873', true).origin).toBe(
      'http://127.0.0.1:4873',
    );
    expect(() => parseRegistryOrigin('http://127.0.0.1:4873', false)).toThrow(
      NpmPublicationError,
    );
    expect(() => parseRegistryOrigin('http://registry.npmjs.org', true)).toThrow(
      NpmPublicationError,
    );
    expect(() =>
      parseRegistryOrigin('https://example-user:example-password@registry.npmjs.org'),
    ).toThrow(NpmPublicationError);
    expect(() => parseRegistryOrigin('https://registry.npmjs.org/subpath')).toThrow(
      NpmPublicationError,
    );
  });
});

describe('inspectRegistryPackage', () => {
  test('classifies missing, metadata-only, tarball-mismatch and verified states accurately', async () => {
    const fixture = await createSealedFixture(
      '@example/client',
      '0.32.1',
      'tarball-bytes-v1',
    );
    const tarballUrl = 'https://registry.npmjs.org/@example/client/-/client-0.32.1.tgz';
    const versionUrl = 'https://registry.npmjs.org/@example%2Fclient/0.32.1';

    const missing = await inspectRegistryPackage({
      subject: fixture.subject,
      fetch: async () => new Response('', { status: 404 }),
    });
    expect(missing.status).toBe('missing');

    const metadataOnly = await inspectRegistryPackage({
      subject: fixture.subject,
      fetch: async (url) => {
        const href = String(url);
        if (href === versionUrl) {
          return jsonResponse({
            name: '@example/client',
            version: '0.32.1',
            dist: { tarball: tarballUrl, integrity: fixture.integrity },
          });
        }
        return new Response('', { status: 404 });
      },
    });
    expect(metadataOnly.status).toBe('metadata-only');

    // Transient 503 on tarball must raise registry-http-error, NOT metadata-only.
    await expectErrorCode(
      () =>
        inspectRegistryPackage({
          subject: fixture.subject,
          fetch: async (url) => {
            const href = String(url);
            if (href === versionUrl) {
              return jsonResponse({
                name: '@example/client',
                version: '0.32.1',
                dist: { tarball: tarballUrl, integrity: fixture.integrity },
              });
            }
            return new Response('unavailable', { status: 503 });
          },
        }),
      'registry-http-error',
    );

    const wrongBytes = await inspectRegistryPackage({
      subject: fixture.subject,
      fetch: async (url) => {
        const href = String(url);
        if (href === versionUrl) {
          return jsonResponse({
            name: '@example/client',
            version: '0.32.1',
            dist: { tarball: tarballUrl, integrity: fixture.integrity },
          });
        }
        return bytesResponse(new TextEncoder().encode('tampered-bytes!!'));
      },
    });
    expect(wrongBytes.status).toBe('tarball-mismatch');

    const verified = await inspectRegistryPackage({
      subject: fixture.subject,
      fetch: async (url) => {
        const href = String(url);
        if (href === versionUrl) {
          return jsonResponse({
            name: '@example/client',
            version: '0.32.1',
            dist: { tarball: tarballUrl, integrity: fixture.integrity },
          });
        }
        return bytesResponse(fixture.bytes);
      },
    });
    expect(verified.status).toBe('verified');
    expect(verified.integrity).toBe(fixture.integrity);
  });
});

describe('waitForNpmVisibility', () => {
  test('waits until version doc + tarball, abbreviated packument and SLSA v1 attestation all converge', async () => {
    const fixture = await createSealedFixture(
      '@example/client',
      '0.32.1',
      'sealed-client-tgz',
    );
    const tarballUrl = 'https://registry.npmjs.org/@example/client/-/client-0.32.1.tgz';
    const versionUrl = 'https://registry.npmjs.org/@example%2Fclient/0.32.1';
    const packumentUrl = 'https://registry.npmjs.org/@example%2Fclient';
    const attestationUrl =
      'https://registry.npmjs.org/-/npm/v1/attestations/@example%2Fclient@0.32.1';

    let step = 0;
    let clock = 1000;
    const pauseCalls: number[] = [];
    const acceptHeaders: string[] = [];

    const mockFetch: NpmRegistryFetch = async (url, init) => {
      const href = String(url);
      if (href === versionUrl) {
        if (step === 0) return new Response('', { status: 404 });
        return jsonResponse({
          name: '@example/client',
          version: '0.32.1',
          dist: { tarball: tarballUrl, integrity: fixture.integrity },
        });
      }
      if (href === tarballUrl) {
        return bytesResponse(fixture.bytes);
      }
      if (href === packumentUrl) {
        const headers = new Headers(init?.headers);
        acceptHeaders.push(headers.get('accept') ?? '');
        if (step === 1) {
          // Version doc ready, abbreviated packument still lags behind!
          return jsonResponse({ name: '@example/client', versions: {} });
        }
        return jsonResponse({
          name: '@example/client',
          versions: {
            '0.32.1': {
              name: '@example/client',
              version: '0.32.1',
              dist: { integrity: fixture.integrity },
            },
          },
        });
      }
      if (href === attestationUrl) {
        if (step === 2) return new Response('', { status: 404 });
        if (step === 3) {
          // Only publish/v0.1 without SLSA v1 provenance must NOT clear the barrier.
          return jsonResponse({
            attestations: [
              {
                predicateType:
                  'https://github.com/npm/attestation/tree/main/specs/publish/v0.1',
                bundle: {
                  dsseEnvelope: {
                    payloadType: IN_TOTO_PAYLOAD_TYPE,
                    payload: Buffer.from('{}').toString('base64'),
                    signatures: [{ sig: 'only-publish' }],
                  },
                },
              },
            ],
          });
        }
        return jsonResponse(
          buildAttestationBundle(
            buildSlsaStatement({
              name: '@example/client',
              version: '0.32.1',
              sha512: fixture.sha512,
            }),
          ),
        );
      }
      return new Response('', { status: 404 });
    };

    const result = await waitForNpmVisibility({
      subject: fixture.subject,
      timeoutMs: 60_000,
      pollIntervalMs: 1_000,
      fetch: mockFetch,
      now: () => clock,
      pause: async (ms) => {
        pauseCalls.push(ms);
        clock += ms;
        step += 1;
      },
    });

    expect(result.attempts).toBe(5);
    expect(pauseCalls).toEqual([1_000, 1_000, 1_000, 1_000]);
    expect(
      acceptHeaders.every((header) => header === 'application/vnd.npm.install-v1+json'),
    ).toBe(true);
    expect(result.integrity).toBe(fixture.integrity);
  });

  test('preserves the last unmet surface cause when visibility deadline expires', async () => {
    const fixture = await createSealedFixture('example-pkg', '1.2.0', 'pkg-bytes');
    const tarballUrl = 'https://registry.npmjs.org/example-pkg/-/example-pkg-1.2.0.tgz';
    let clock = 0;

    const err = await expectErrorCode(
      () =>
        waitForNpmVisibility({
          subject: fixture.subject,
          timeoutMs: 2_000,
          pollIntervalMs: 1_000,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
          fetch: async (url) => {
            const href = String(url);
            if (href.endsWith('/example-pkg/1.2.0')) {
              return jsonResponse({
                name: 'example-pkg',
                version: '1.2.0',
                dist: { tarball: tarballUrl, integrity: fixture.integrity },
              });
            }
            if (href === tarballUrl) return bytesResponse(fixture.bytes);
            if (href.endsWith('/example-pkg')) {
              return jsonResponse({ name: 'example-pkg', versions: {} });
            }
            return new Response('', { status: 404 });
          },
        }),
      'visibility-timeout',
    );
    expect(err.cause).toBeInstanceOf(Error);
    expect(String(err.cause)).toContain('abbreviated packument');
  });
});

describe('assertNpmProvenanceStatement & OIDC context', () => {
  test('accepts tag-ref, scoped packages and explicit branch workflowRef while rejecting tampering', () => {
    const digest = sha512Hex(new TextEncoder().encode('archive'));
    const valid = buildSlsaStatement({
      name: '@example/client',
      version: '0.32.1',
      sha512: digest,
    });
    expect(
      assertNpmProvenanceStatement({
        statement: valid,
        package: { name: '@example/client', version: '0.32.1' },
        sha512Hex: digest,
        source: BASE_SOURCE,
      }),
    ).toBe('https://github.com/example-org/example-pkg/actions/runs/424242/attempts/1');

    // Explicit branch workflowRef matches workflow_dispatch triggered on main.
    const branchStatement = buildSlsaStatement({
      name: 'example-pkg',
      version: '1.2.0',
      sha512: digest,
      workflowRef: 'refs/heads/main',
      workflowPath: '.github/workflows/npm-publish.yml',
    });
    expect(
      assertNpmProvenanceStatement({
        statement: branchStatement,
        package: { name: 'example-pkg', version: '1.2.0' },
        sha512Hex: digest,
        source: {
          ...BASE_SOURCE,
          workflowPath: '.github/workflows/npm-publish.yml',
          workflowRef: 'refs/heads/main',
        },
      }),
    ).toBe('https://github.com/example-org/example-pkg/actions/runs/424242/attempts/1');

    const badStatements = [
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: 'f'.repeat(128),
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        repository: 'attacker/example-pkg',
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        workflowRef: 'refs/tags/v9.9.9',
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        workflowPath: '.github/workflows/other.yml',
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        sha: PRIOR_SHA,
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        splitResolvedDependencies: true,
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        builderId: 'https://self-hosted.example/runner',
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        invocationId: 'https://github.com/other/repo/actions/runs/1/attempts/1',
      }),
      buildSlsaStatement({
        name: 'example-pkg',
        version: '1.2.0',
        sha512: digest,
        extraSubject: { name: 'pkg:npm/smuggled@1.0.0', digest: { sha512: digest } },
      }),
    ];

    for (const bad of badStatements) {
      expect(() =>
        assertNpmProvenanceStatement({
          statement: bad,
          package: { name: 'example-pkg', version: '1.2.0' },
          sha512Hex: digest,
          source: BASE_SOURCE,
        }),
      ).toThrow(NpmPublicationError);
    }
  });

  test('validates GitHub Actions OIDC environment before publishing', () => {
    const validEnv = {
      GITHUB_ACTIONS: 'true',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token-fixture',
      GITHUB_REF: 'refs/tags/v1.2.0',
      GITHUB_WORKFLOW_REF:
        'example-org/example-pkg/.github/workflows/release.yml@refs/tags/v1.2.0',
    };
    expect(() =>
      assertGithubOidcPublishContext({ source: BASE_SOURCE, env: validEnv }),
    ).not.toThrow();

    expect(() =>
      assertGithubOidcPublishContext({
        source: BASE_SOURCE,
        env: { ...validEnv, GITHUB_ACTIONS: 'false' },
      }),
    ).toThrow(NpmPublicationError);

    expect(() =>
      assertGithubOidcPublishContext({
        source: BASE_SOURCE,
        env: { ...validEnv, ACTIONS_ID_TOKEN_REQUEST_URL: '' },
      }),
    ).toThrow(NpmPublicationError);

    expect(() =>
      assertGithubOidcPublishContext({
        source: BASE_SOURCE,
        env: { ...validEnv, ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' },
      }),
    ).toThrow(NpmPublicationError);

    expect(() =>
      assertGithubOidcPublishContext({
        source: BASE_SOURCE,
        env: { ...validEnv, NODE_AUTH_TOKEN: 'ambient-static-token' },
      }),
    ).toThrow(NpmPublicationError);

    expect(() =>
      assertGithubOidcPublishContext({
        source: BASE_SOURCE,
        env: { ...validEnv, NPM_TOKEN: 'ambient-npm-token' },
      }),
    ).toThrow(NpmPublicationError);

    expect(() =>
      assertGithubOidcPublishContext({
        source: BASE_SOURCE,
        env: { ...validEnv, GITHUB_REF: 'refs/heads/main' },
      }),
    ).toThrow(NpmPublicationError);
  });
});

describe('publishTrustedNpmPackages', () => {
  test('refuses tarball-mismatch or metadata-only sibling before publishing any package', async () => {
    const pkgA = await createSealedFixture('example-pkg', '1.2.0', 'pkg-a-bytes');
    const pkgB = await createSealedFixture('@example/client', '0.32.1', 'pkg-b-bytes');
    const publishCalls: string[][] = [];

    const runCommand: NpmCommandRunner = async (input) => {
      publishCalls.push([...input.argv]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const mockFetch: NpmRegistryFetch = async (url) => {
      const href = String(url);
      if (href.endsWith('/example-pkg/1.2.0')) return new Response('', { status: 404 });
      if (href.endsWith('/@example%2Fclient/0.32.1')) {
        return jsonResponse({
          name: '@example/client',
          version: '0.32.1',
          dist: {
            tarball: 'https://registry.npmjs.org/@example/client/-/client-0.32.1.tgz',
            integrity: pkgB.integrity,
          },
        });
      }
      return bytesResponse(new TextEncoder().encode('wrong-sibling-bytes'));
    };

    await expectErrorCode(
      () =>
        publishTrustedNpmPackages({
          packages: [pkgA.subject, pkgB.subject],
          source: BASE_SOURCE,
          dependencies: { fetch: mockFetch, runCommand },
        }),
      'registry-tarball-mismatch',
    );
    expect(publishCalls).toEqual([]);
  });

  test('publishes missing package, reuses verified sibling, recovers crash-after-write and waits on all subjects', async () => {
    const pkgA = await createSealedFixture('example-pkg', '1.2.0', 'pkg-a-bytes');
    const pkgB = await createSealedFixture('@example/client', '0.32.1', 'pkg-b-bytes');
    let pkgAUploaded = false;
    const publishedArgs: string[][] = [];

    const runCommand: NpmCommandRunner = async (input) => {
      publishedArgs.push([...input.argv]);
      // Simulate npm publish succeeding on the registry before the CLI exits non-zero.
      pkgAUploaded = true;
      return { exitCode: 1, stdout: '', stderr: 'socket hang up after write' };
    };

    const mockFetch: NpmRegistryFetch = async (url) => {
      const href = String(url);
      if (href.endsWith('/example-pkg/1.2.0')) {
        if (!pkgAUploaded) return new Response('', { status: 404 });
        return jsonResponse({
          name: 'example-pkg',
          version: '1.2.0',
          dist: {
            tarball: 'https://registry.npmjs.org/example-pkg/-/example-pkg-1.2.0.tgz',
            integrity: pkgA.integrity,
          },
        });
      }
      if (href.endsWith('/example-pkg-1.2.0.tgz')) return bytesResponse(pkgA.bytes);
      if (href.endsWith('/example-pkg')) {
        return jsonResponse({
          name: 'example-pkg',
          versions: { '1.2.0': { dist: { integrity: pkgA.integrity } } },
        });
      }
      if (href.endsWith('/-/npm/v1/attestations/example-pkg@1.2.0')) {
        return jsonResponse(
          buildAttestationBundle(
            buildSlsaStatement({
              name: 'example-pkg',
              version: '1.2.0',
              sha512: pkgA.sha512,
            }),
          ),
        );
      }

      if (href.endsWith('/@example%2Fclient/0.32.1')) {
        return jsonResponse({
          name: '@example/client',
          version: '0.32.1',
          dist: {
            tarball: 'https://registry.npmjs.org/@example/client/-/client-0.32.1.tgz',
            integrity: pkgB.integrity,
          },
        });
      }
      if (href.endsWith('/client-0.32.1.tgz')) return bytesResponse(pkgB.bytes);
      if (href.endsWith('/@example%2Fclient')) {
        return jsonResponse({
          name: '@example/client',
          versions: { '0.32.1': { dist: { integrity: pkgB.integrity } } },
        });
      }
      if (href.endsWith('/-/npm/v1/attestations/@example%2Fclient@0.32.1')) {
        return jsonResponse(
          buildAttestationBundle(
            buildSlsaStatement({
              name: '@example/client',
              version: '0.32.1',
              sha512: pkgB.sha512,
            }),
          ),
        );
      }
      return new Response('', { status: 404 });
    };

    const result = await publishTrustedNpmPackages({
      packages: [pkgA.subject, pkgB.subject],
      source: BASE_SOURCE,
      visibilityTimeoutMs: 5_000,
      visibilityPollIntervalMs: 100,
      dependencies: {
        fetch: mockFetch,
        runCommand,
        pause: async () => {},
        env: {
          GITHUB_ACTIONS: 'true',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token-fixture',
          GITHUB_REF: 'refs/tags/v1.2.0',
          GITHUB_WORKFLOW_REF:
            'example-org/example-pkg/.github/workflows/release.yml@refs/tags/v1.2.0',
        },
      },
    });

    expect(publishedArgs).toHaveLength(1);
    expect(publishedArgs[0]).toContain('--provenance');
    expect(publishedArgs[0]).toContain('--ignore-scripts');
    expect(result.published).toEqual(['example-pkg@1.2.0']);
    expect(result.reused).toEqual(['@example/client@0.32.1']);
    expect(result.visibility.map((entry) => entry.name)).toEqual([
      'example-pkg',
      '@example/client',
    ]);
  });
});

describe('verifyTrustedNpmPackages', () => {
  test('verifies multi-package release with per-package original source override and subject ETARGET retry', async () => {
    const pkgA = await createSealedFixture('example-pkg', '1.2.0', 'pkg-a-bytes');
    const pkgB = await createSealedFixture(
      '@example/client',
      '0.31.0',
      'pkg-b-reused-bytes',
      {
        tag: 'v1.1.0',
        sha: PRIOR_SHA,
      },
    );
    const scratchBase = await temp('devkit-npm-verify-base-');
    await mkdir(scratchBase, { recursive: true });

    const calls: { argv: string[]; cwd: string }[] = [];
    let installAttempt = 0;

    const runCommand: NpmCommandRunner = async (input) => {
      calls.push({ argv: [...input.argv], cwd: input.cwd });
      if (input.argv[1] === 'install') {
        installAttempt += 1;
        if (installAttempt === 1) {
          return {
            exitCode: 1,
            stdout: '',
            stderr:
              'npm error code ETARGET\nnpm error notarget No matching version found for example-pkg@1.2.0.\n',
          };
        }
        return { exitCode: 0, stdout: 'added 2 packages', stderr: '' };
      }
      if (input.argv[1] === 'audit') {
        return { exitCode: 0, stdout: 'verified 2 registry signatures', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
    };

    const mockFetch: NpmRegistryFetch = async (url) => {
      const href = String(url);
      if (href.endsWith('/example-pkg/1.2.0')) {
        return jsonResponse({
          name: 'example-pkg',
          version: '1.2.0',
          _npmUser: { trustedPublisher: { id: 'github' } },
          dist: {
            tarball: 'https://registry.npmjs.org/example-pkg/-/example-pkg-1.2.0.tgz',
            integrity: pkgA.integrity,
            attestations: {
              url: 'https://registry.npmjs.org/-/npm/v1/attestations/example-pkg@1.2.0',
              provenance: { predicateType: SLSA_PROVENANCE_PREDICATE_TYPE },
            },
          },
        });
      }
      if (href.endsWith('/example-pkg-1.2.0.tgz')) return bytesResponse(pkgA.bytes);
      if (href.endsWith('/example-pkg')) {
        return jsonResponse({
          name: 'example-pkg',
          versions: { '1.2.0': { dist: { integrity: pkgA.integrity } } },
        });
      }
      if (href.endsWith('/-/npm/v1/attestations/example-pkg@1.2.0')) {
        return jsonResponse(
          buildAttestationBundle(
            buildSlsaStatement({
              name: 'example-pkg',
              version: '1.2.0',
              sha512: pkgA.sha512,
            }),
          ),
        );
      }

      if (href.endsWith('/@example%2Fclient/0.31.0')) {
        return jsonResponse({
          name: '@example/client',
          version: '0.31.0',
          _npmUser: { trustedPublisher: { id: 'github' } },
          dist: {
            tarball: 'https://registry.npmjs.org/@example/client/-/client-0.31.0.tgz',
            integrity: pkgB.integrity,
            attestations: {
              // Real npm returns lowercase %2f with literal @.
              url: 'https://registry.npmjs.org/-/npm/v1/attestations/@example%2fclient@0.31.0',
              provenance: { predicateType: SLSA_PROVENANCE_PREDICATE_TYPE },
            },
          },
        });
      }
      if (href.endsWith('/client-0.31.0.tgz')) return bytesResponse(pkgB.bytes);
      if (href.endsWith('/@example%2Fclient')) {
        return jsonResponse({
          name: '@example/client',
          versions: { '0.31.0': { dist: { integrity: pkgB.integrity } } },
        });
      }
      if (
        href.endsWith('/-/npm/v1/attestations/@example%2Fclient@0.31.0') ||
        href.endsWith('/-/npm/v1/attestations/@example%2fclient@0.31.0')
      ) {
        return jsonResponse(
          buildAttestationBundle(
            buildSlsaStatement({
              name: '@example/client',
              version: '0.31.0',
              sha512: pkgB.sha512,
              workflowRef: 'refs/tags/v1.1.0',
              sha: PRIOR_SHA,
            }),
          ),
        );
      }
      return new Response('', { status: 404 });
    };

    const verified = await verifyTrustedNpmPackages({
      packages: [pkgA.subject, pkgB.subject],
      source: BASE_SOURCE,
      installMaxAttempts: 3,
      installRetryDelayMs: 500,
      dependencies: {
        fetch: mockFetch,
        runCommand,
        pause: async () => {},
        scratchBase,
      },
    });

    expect(verified).toHaveLength(2);
    expect(verified[0]?.workflowRef).toBe('refs/tags/v1.2.0');
    expect(verified[1]?.workflowRef).toBe('refs/tags/v1.1.0');
    expect(verified[1]?.sha).toBe(PRIOR_SHA);

    // 2 install calls (with rotated cache dirs) + exactly 1 audit signatures call.
    expect(calls).toHaveLength(3);
    const cache1 = calls[0]?.argv[calls[0].argv.indexOf('--cache') + 1];
    const cache2 = calls[1]?.argv[calls[1].argv.indexOf('--cache') + 1];
    const auditCache = calls[2]?.argv[calls[2].argv.indexOf('--cache') + 1];
    expect(cache1).toContain('npm-cache-1');
    expect(cache2).toContain('npm-cache-2');
    expect(auditCache).toBe(cache2);
    expect(calls[0]?.argv).toContain('--userconfig');
    expect(calls[2]?.argv).toContain('--userconfig');
    expect(calls[2]?.argv).toContain('--registry');
  });

  test('fails immediately without retry on foreign ETARGET and runs npm audit signatures strictly once', async () => {
    const pkg = await createSealedFixture('example-pkg', '1.2.0', 'pkg-bytes');
    const scratchBase = await temp('devkit-npm-verify-neg-');
    await mkdir(scratchBase, { recursive: true });

    let foreignInstallCalls = 0;
    await expectErrorCode(
      () =>
        verifyTrustedNpmPackages({
          packages: [pkg.subject],
          source: BASE_SOURCE,
          waitForVisibility: false,
          installMaxAttempts: 4,
          dependencies: {
            scratchBase,
            pause: async () => {},
            runCommand: async () => {
              foreignInstallCalls += 1;
              return {
                exitCode: 1,
                stdout: '',
                stderr:
                  'npm error code ETARGET\nnpm error notarget No matching version found for transitive-dep@9.9.9.\n',
              };
            },
          },
        }),
      'npm-install-failed',
    );
    expect(foreignInstallCalls).toBe(1);

    let auditCalls = 0;
    await expectErrorCode(
      () =>
        verifyTrustedNpmPackages({
          packages: [pkg.subject],
          source: BASE_SOURCE,
          waitForVisibility: false,
          dependencies: {
            scratchBase,
            pause: async () => {},
            runCommand: async (input) => {
              if (input.argv[1] === 'install') {
                return { exitCode: 0, stdout: '', stderr: '' };
              }
              auditCalls += 1;
              return { exitCode: 1, stdout: '', stderr: 'invalid registry signature' };
            },
          },
        }),
      'npm-audit-signatures-failed',
    );
    expect(auditCalls).toBe(1);
  });

  test('refuses missing trustedPublisher metadata with provenance-missing', async () => {
    const pkg = await createSealedFixture('example-pkg', '1.2.0', 'pkg-bytes');
    const scratchBase = await temp('devkit-npm-verify-notrusted-');
    await mkdir(scratchBase, { recursive: true });

    await expectErrorCode(
      () =>
        verifyTrustedNpmPackages({
          packages: [pkg.subject],
          source: BASE_SOURCE,
          waitForVisibility: false,
          dependencies: {
            scratchBase,
            runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
            fetch: async () =>
              jsonResponse({
                name: 'example-pkg',
                version: '1.2.0',
                _npmUser: { name: 'manual-token-user' },
                dist: {
                  integrity: pkg.integrity,
                  tarball:
                    'https://registry.npmjs.org/example-pkg/-/example-pkg-1.2.0.tgz',
                },
              }),
          },
        }),
      'provenance-missing',
    );
  });
});

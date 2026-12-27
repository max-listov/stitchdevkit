import { describe, expect, test } from 'bun:test';
import { NpmPublicationError } from '../src/npm/contracts.ts';
import {
  assertAttestationUrlMatches,
  encodeRegistryPackageSegment,
  formatNpmPurl,
  parseRegistryOrigin,
  sha512Hex,
} from '../src/npm/package-archive.ts';
import { assertNpmProvenanceStatement } from '../src/npm/provenance.ts';
import { assertGithubOidcPublishContext } from '../src/npm/publish.ts';
import { inspectRegistryPackage } from '../src/npm/registry.ts';
import {
  BASE_SOURCE,
  buildSlsaStatement,
  bytesResponse,
  createSealedFixture,
  expectErrorCode,
  jsonResponse,
  PRIOR_SHA,
} from './npm-trusted-publication-harness.ts';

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

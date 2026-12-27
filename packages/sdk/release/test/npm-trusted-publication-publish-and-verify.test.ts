import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type NpmCommandRunner,
  type NpmRegistryFetch,
  SLSA_PROVENANCE_PREDICATE_TYPE,
} from '../src/npm/contracts.ts';
import { publishTrustedNpmPackages } from '../src/npm/publish.ts';
import { verifyTrustedNpmPackages } from '../src/npm/verify.ts';
import {
  BASE_SOURCE,
  buildAttestationBundle,
  buildSlsaStatement,
  bytesResponse,
  createSealedFixture,
  expectErrorCode,
  jsonResponse,
  PRIOR_SHA,
} from './npm-trusted-publication-harness.ts';

const temp = temporaryRoots();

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

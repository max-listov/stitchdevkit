import { describe, expect, test } from 'bun:test';
import {
  IN_TOTO_PAYLOAD_TYPE,
  type NpmRegistryFetch,
  waitForNpmVisibility,
} from '../src/npm/index.ts';
import {
  buildAttestationBundle,
  buildSlsaStatement,
  bytesResponse,
  createSealedFixture,
  expectErrorCode,
  jsonResponse,
} from './npm-trusted-publication-harness.ts';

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

  test('waits past the former 6-minute window when metadata exists and tarball returns 404 before turning 200', async () => {
    const fixture = await createSealedFixture('delayed-tgz-pkg', '1.4.0', 'delayed-tgz');
    const tarballUrl =
      'https://registry.npmjs.org/delayed-tgz-pkg/-/delayed-tgz-pkg-1.4.0.tgz';
    const versionUrl = 'https://registry.npmjs.org/delayed-tgz-pkg/1.4.0';
    const packumentUrl = 'https://registry.npmjs.org/delayed-tgz-pkg';
    const attestationUrl =
      'https://registry.npmjs.org/-/npm/v1/attestations/delayed-tgz-pkg@1.4.0';
    let clock = 0;
    const tarballReadyAtMs = 11 * 60_000; // 11 minutes — past the old 6-minute ceiling.

    const result = await waitForNpmVisibility({
      subject: fixture.subject,
      pollIntervalMs: 60_000,
      now: () => clock,
      pause: async (ms) => {
        clock += ms;
      },
      fetch: async (url) => {
        const href = String(url);
        if (href === versionUrl) {
          return jsonResponse({
            name: 'delayed-tgz-pkg',
            version: '1.4.0',
            dist: { tarball: tarballUrl, integrity: fixture.integrity },
          });
        }
        if (href === tarballUrl) {
          return clock < tarballReadyAtMs
            ? new Response('', { status: 404 })
            : bytesResponse(fixture.bytes);
        }
        if (href === packumentUrl) {
          return jsonResponse({
            name: 'delayed-tgz-pkg',
            versions: {
              '1.4.0': {
                name: 'delayed-tgz-pkg',
                version: '1.4.0',
                dist: { integrity: fixture.integrity },
              },
            },
          });
        }
        if (href === attestationUrl) {
          return jsonResponse(
            buildAttestationBundle(
              buildSlsaStatement({
                name: 'delayed-tgz-pkg',
                version: '1.4.0',
                sha512: fixture.sha512,
              }),
            ),
          );
        }
        return new Response('', { status: 404 });
      },
    });
    expect(result.elapsedMs).toBe(tarballReadyAtMs);
    expect(result.attempts).toBe(12);
    expect(result.integrity).toBe(fixture.integrity);
  });

  test('negative control: when metadata exists but tarball stays 404 past timeout, refuses with visibility-timeout naming accepted version, elapsed time and re-run guidance', async () => {
    const fixture = await createSealedFixture('stuck-tgz-pkg', '2.0.0', 'stuck-tgz');
    const tarballUrl =
      'https://registry.npmjs.org/stuck-tgz-pkg/-/stuck-tgz-pkg-2.0.0.tgz';
    let clock = 0;

    const err = await expectErrorCode(
      () =>
        waitForNpmVisibility({
          subject: fixture.subject,
          timeoutMs: 120_000,
          pollIntervalMs: 30_000,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
          fetch: async (url) => {
            const href = String(url);
            if (href.endsWith('/stuck-tgz-pkg/2.0.0')) {
              return jsonResponse({
                name: 'stuck-tgz-pkg',
                version: '2.0.0',
                dist: { tarball: tarballUrl, integrity: fixture.integrity },
              });
            }
            return new Response('', { status: 404 });
          },
        }),
      'visibility-timeout',
    );
    expect(err.message).toContain('npm accepted stuck-tgz-pkg@2.0.0');
    expect(err.message).toContain('120000 ms');
    expect(err.message).toContain('re-run the release once the archive is served');
    expect(err.message).toContain('dist.tarball returned HTTP 404');
    expect(err.details).toMatchObject({
      timeoutMs: 120_000,
      elapsedMs: 120_000,
      acceptedByRegistry: true,
    });
  });
});

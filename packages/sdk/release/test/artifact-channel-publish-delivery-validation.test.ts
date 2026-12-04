import { describe, expect, test } from 'bun:test';
import type { CliBuildManifest } from 'stitchkit/cli';
import { artifactDeliveryProblems } from '../src/artifact-channel/delivery.ts';
import {
  createSignedManifest,
  createSigningPair,
  GZIP_PAYLOAD,
} from './artifact-channel-delivery-helpers.ts';

describe('artifactDeliveryProblems validation', () => {
  test('artifactDeliveryProblems validates schema, name, assets, signature/trust, status, content-type and gzip magic', () => {
    const signing = createSigningPair();
    const manifest = createSignedManifest(
      'https://api.example.com',
      '1.2.0',
      'a'.repeat(40),
      signing,
    );
    const firstAsset = manifest.assets[0];
    if (!firstAsset) throw new Error('Expected manifest asset');
    const assetUrl = firstAsset.url;

    // Valid signed manifest + valid gzip asset
    expect(
      artifactDeliveryProblems({
        manifest,
        expectedName: 'example-cli',
        measurements: new Map([
          [
            assetUrl,
            { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
          ],
        ]),
        trust: signing.trust,
      }),
    ).toEqual([]);

    // Missing signature rejected by default
    const unsigned = { ...manifest, signature: undefined };
    expect(
      artifactDeliveryProblems({
        manifest: unsigned,
        expectedName: 'example-cli',
        measurements: new Map([
          [
            assetUrl,
            { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
          ],
        ]),
      }),
    ).toContain('manifest has no signature');

    // Tampered signature rejected when trust root is supplied
    const tampered: CliBuildManifest = {
      ...manifest,
      version: '9.9.9',
    };
    const trustProblems = artifactDeliveryProblems({
      manifest: tampered,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
        ],
      ]),
      trust: signing.trust,
    });
    expect(trustProblems.some((line) => line.includes('signature rejected'))).toBe(true);

    // Empty, malformed and prototype-polluting trust roots fail closed via CliTrustRootSchema
    const emptyTrustTampered = artifactDeliveryProblems({
      manifest: tampered,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
        ],
      ]),
      trust: { keys: {} },
    });
    expect(emptyTrustTampered).toContain(
      'invalid trust root: trust.keys must contain at least one signing key',
    );

    const emptyTrustValid = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
        ],
      ]),
      trust: { keys: {} },
    });
    expect(emptyTrustValid).toContain(
      'invalid trust root: trust.keys must contain at least one signing key',
    );

    const malformedKeyProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
        ],
      ]),
      trust: { keys: { bad: 'not-an-ed25519-key' } },
    });
    expect(malformedKeyProblems).toContain(
      'invalid trust root: trust public key must be an Ed25519 SPKI PEM or 32-byte base64 key',
    );

    const protoKeyProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
        ],
      ]),
      trust: {
        keys: JSON.parse(
          `{"__proto__":${JSON.stringify(Object.values(signing.trust.keys)[0] ?? '')}}`,
        ),
      },
    });
    expect(protoKeyProblems.some((line) => line.includes('prototype'))).toBe(true);

    // Unknown keyId rejected strictly
    const otherSigning = createSigningPair();
    const unknownKeyProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
        ],
      ]),
      trust: { keys: { 'other-key': Object.values(otherSigning.trust.keys)[0] ?? '' } },
    });
    expect(unknownKeyProblems).toContain('manifest signature rejected (unknown-key)');

    // Contradictory requireSignature: false with trust fails closed
    expect(
      artifactDeliveryProblems({
        manifest,
        expectedName: 'example-cli',
        measurements: new Map([
          [
            assetUrl,
            { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
          ],
        ]),
        requireSignature: false,
        trust: signing.trust,
      }),
    ).toContain('trust cannot be provided when requireSignature is false');

    // Non-http(s) asset URL rejected
    const fileUrlManifest = createSignedManifest(
      'https://api.example.com',
      '1.2.0',
      'a'.repeat(40),
      signing,
      {
        assets: [
          {
            platform: 'linux',
            arch: 'x64',
            url: 'file:///etc/passwd',
            compression: 'gzip',
            size: GZIP_PAYLOAD.byteLength,
            sha256: '1'.repeat(64),
          },
        ],
      },
    );
    expect(
      artifactDeliveryProblems({
        manifest: fileUrlManifest,
        expectedName: 'example-cli',
        measurements: new Map(),
        trust: signing.trust,
      }),
    ).toContain(
      'linux-x64: asset URL must use http or https protocol (file:///etc/passwd)',
    );

    // Empty assets array rejected
    const noAssets = { ...manifest, assets: [] };
    expect(
      artifactDeliveryProblems({
        manifest: noAssets,
        expectedName: 'example-cli',
        measurements: new Map(),
      }),
    ).toContain('manifest lists no downloadable assets');

    // JSON 200 and non-gzip bytes both reported naming linux-x64
    const jsonAssetProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          {
            status: 200,
            contentType: 'application/json; charset=utf-8',
            headBytes: new Uint8Array([0x7b, 0x22]),
          },
        ],
      ]),
    });
    expect(
      jsonAssetProblems.some(
        (line) => line.includes('linux-x64') && line.includes('JSON'),
      ),
    ).toBe(true);
    expect(
      jsonAssetProblems.some(
        (line) => line.includes('linux-x64') && line.includes('7b 22'),
      ),
    ).toBe(true);

    // Empty body reports <empty>
    const emptyBodyProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          {
            status: 200,
            contentType: 'application/octet-stream',
            headBytes: new Uint8Array(),
          },
        ],
      ]),
    });
    expect(emptyBodyProblems.some((line) => line.includes('<empty>'))).toBe(true);

    // 404 asset reported naming linux-x64
    const notFoundProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 404, contentType: 'text/plain', headBytes: new Uint8Array() },
        ],
      ]),
    });
    expect(
      notFoundProblems.some((line) => line.includes('linux-x64') && line.includes('404')),
    ).toBe(true);

    const gzipMeasured = new Map([
      [
        assetUrl,
        { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
      ],
    ]);
    expect(
      artifactDeliveryProblems({
        manifest,
        expectedName: 'other-cli',
        measurements: gzipMeasured,
      }),
    ).toContain(
      'manifest artifact name mismatch: expected other-cli, received example-cli',
    );
    expect(
      artifactDeliveryProblems({
        manifest: {
          ...manifest,
          assets: manifest.assets.map((asset) => ({ ...asset, compression: 'none' })),
        },
        expectedName: 'example-cli',
        measurements: gzipMeasured,
      }),
    ).toContain('linux-x64: compression is none, expected gzip');
    expect(
      artifactDeliveryProblems({
        manifest,
        expectedName: 'example-cli',
        measurements: new Map(),
      }),
    ).toContain(`linux-x64: missing HTTP measurement for ${assetUrl}`);
    const invalid = artifactDeliveryProblems({
      manifest: { name: 'example-cli' },
      expectedName: 'example-cli',
      measurements: gzipMeasured,
    });
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toStartWith('invalid manifest:');
  });
});

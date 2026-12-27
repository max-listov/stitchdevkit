import { describe, expect, test } from 'bun:test';
import type { SuitePackage } from '../packages/sdk/src/suite.ts';
import {
  assertSuiteManifestIntact,
  createSuiteManifest,
} from '../scripts/suite-manifest.ts';

const sourceSha = '1'.repeat(40);
const digest = '2'.repeat(64);

function packages(version = '0.1.0'): SuitePackage[] {
  return [
    {
      name: 'stitchdevkit',
      version,
      archive: `stitchdevkit-${version}.tgz`,
      manifest: `stitchdevkit-${version}.tgz.manifest.json`,
      sha256: digest,
      manifestSha256: digest,
    },
  ];
}

describe('DevKit suite manifest', () => {
  test('is deterministic and integrity-protected', () => {
    const manifest = createSuiteManifest({
      version: '0.1.0',
      sourceSha,
      packages: packages().reverse(),
    });

    expect(manifest.packages.map((entry) => entry.name)).toEqual(['stitchdevkit']);
    expect(() => assertSuiteManifestIntact(manifest)).not.toThrow();

    const tampered = {
      ...manifest,
      packages: manifest.packages.map((entry) =>
        entry.name === 'stitchdevkit' ? { ...entry, sha256: '3'.repeat(64) } : entry,
      ),
    };
    expect(() => assertSuiteManifestIntact(tampered)).toThrow(
      'Suite manifest digest mismatch',
    );
  });

  test('rejects missing packages and version drift', () => {
    expect(() =>
      createSuiteManifest({
        version: '0.1.0',
        sourceSha,
        packages: [],
      }),
    ).toThrow('Suite package set is invalid');

    const drifted = packages();
    const sdk = drifted[0];
    if (!sdk) throw new Error('SDK fixture is unavailable');
    sdk.version = '0.2.0';
    expect(() =>
      createSuiteManifest({ version: '0.1.0', sourceSha, packages: drifted }),
    ).toThrow('stitchdevkit version 0.2.0 differs from suite 0.1.0');
  });
});

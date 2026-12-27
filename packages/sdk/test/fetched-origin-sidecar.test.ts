import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { ReleaseOriginEvidenceSchema } from '../src/release-origin-contract.ts';
import { releaseOriginSidecarPath } from '../src/suite.ts';

const tempRoot = temporaryRoots();

/**
 * The provenance travels with the bytes it describes.
 *
 * `consumer:fetch` verifies the signature and digest; a separate preview reads
 * the verified identity from beside the suite. Native apply carries the same
 * evidence into its transaction. Preview never silently infers unsigned origin.
 */
describe('a fetched suite carries the provenance it was verified under', () => {
  test('the sidecar sits beside the manifest, named after it', () => {
    expect(releaseOriginSidecarPath('/staging/stitchdevkit-0.31.0.manifest.json')).toBe(
      '/staging/stitchdevkit-0.31.0.origin.json',
    );
  });

  /* Beside rather than inside: the manifest is the release's own digest-bound artifact. */
  test('a path that is not a suite manifest is left alone', () => {
    expect(releaseOriginSidecarPath('/staging/other.json')).toBe('/staging/other.json');
  });

  test('the recorded evidence round-trips through the contract', async () => {
    const staging = await tempRoot('devkit-origin-sidecar-');
    const manifestPath = path.join(staging, 'stitchdevkit-0.31.0.manifest.json');
    const evidence = ReleaseOriginEvidenceSchema.parse({
      kind: 'internal',
      version: '0.31.0',
      sourceSha: 'a'.repeat(40),
      suiteDigest: 'b'.repeat(64),
      releaseDigest: 'c'.repeat(64),
      sourceArchiveSha256: 'd'.repeat(64),
      producerKeyId: 'e'.repeat(64),
    });

    await writeFile(
      releaseOriginSidecarPath(manifestPath),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
    const read = ReleaseOriginEvidenceSchema.parse(
      JSON.parse(await readFile(releaseOriginSidecarPath(manifestPath), 'utf8')),
    );

    expect(read).toEqual(evidence);
  });

  /**
   * A silent `null` is indistinguishable from "nobody checked", so the update
   * command refuses rather than writing one by accident — and `--without-origin`
   * is how an operator says the situation out loud.
   */
  test('the update command refuses a suite with no provenance beside it', async () => {
    const staging = await tempRoot('devkit-origin-missing-');
    const manifestPath = path.join(staging, 'stitchdevkit-0.31.0.manifest.json');
    await writeFile(manifestPath, '{}');

    const { exitCode, stderr } = await runProcess(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../../../scripts/consumer-update.ts'),
        staging,
        '--suite',
        manifestPath,
        '--dry-run',
      ],
      path.resolve(import.meta.dir, '../../..'),
    );

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('consumer-update-origin-unknown');
    expect(stderr).toContain('--without-origin');
  }, 60_000);

  test('maintainer apply points to the native owner before reading or changing a consumer', async () => {
    const root = await tempRoot('devkit-maintainer-owner-');
    const before = '{"name":"unchanged-consumer"}\n';
    await writeFile(path.join(root, 'package.json'), before);
    const { exitCode: exit, stderr } = await runProcess(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../../../scripts/consumer-update.ts'),
        root,
        '--suite',
        path.join(root, 'missing.manifest.json'),
      ],
      path.resolve(import.meta.dir, '../../..'),
    );
    expect(exit).toBe(1);
    expect(stderr).toContain('devkit consumer-update');
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(before);
    expect(await Bun.file(path.join(root, '.devkit/update.lock')).exists()).toBeFalse();
  });
});

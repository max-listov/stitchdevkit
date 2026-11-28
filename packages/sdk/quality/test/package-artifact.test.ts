import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildPackageArtifact, verifyPackageArtifact } from 'stitchdevkit';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

async function createCommittedPackage(): Promise<string> {
  const root = await tempRoot('devkit-quality-package-');
  await mkdir(path.join(root, 'configs'), { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({
      name: '@example/quality',
      version: '1.2.3',
      private: true,
      files: ['configs'],
    })}\n`,
  );
  await writeFile(path.join(root, 'configs/biome.json'), '{}\n');
  await requireProcess(['git', 'init', '-b', 'main'], root);
  await requireProcess(
    ['git', 'config', 'user.email', 'quality-test@example.invalid'],
    root,
  );
  await requireProcess(['git', 'config', 'user.name', 'Quality Test'], root);
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-m', 'fixture'], root);
  return root;
}

describe('package artifact', () => {
  test('binds an immutable archive to its committed source SHA', async () => {
    const packageRoot = await createCommittedPackage();
    const outputRoot = path.join(packageRoot, 'dist');
    const artifact = await buildPackageArtifact({ packageRoot, outputRoot });
    const manifest = await verifyPackageArtifact(artifact.manifestPath);

    expect(manifest.name).toBe('@example/quality');
    expect(manifest.version).toBe('1.2.3');
    expect(manifest.archive).toBe('example-quality-1.2.3.tgz');
    expect(manifest.sourceSha).toMatch(/^[a-f0-9]{40}$/);

    await Bun.write(artifact.archivePath, 'tampered');
    await expect(verifyPackageArtifact(artifact.manifestPath)).rejects.toThrow(
      'Package artifact checksum mismatch',
    );
  });

  test('refuses to package a dirty repository', async () => {
    const packageRoot = await createCommittedPackage();
    await writeFile(path.join(packageRoot, 'configs/biome.json'), '{"dirty":true}\n');

    await expect(
      buildPackageArtifact({
        packageRoot,
        outputRoot: path.join(packageRoot, 'dist'),
      }),
    ).rejects.toThrow('Package repository is not clean');
  });
});

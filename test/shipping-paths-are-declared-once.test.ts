import { describe, expect, test } from 'bun:test';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConsumerUpdateAdoptionRequirementSchema } from '../packages/sdk/src/consumer-update/schemas.ts';
import {
  CURRENT_PUBLICATION_PATHS,
  inspectPublicationPaths,
} from '../scripts/publication-privacy.ts';
import {
  packedRepositoryPaths,
  REPOSITORY_READABLE_PATHS,
  SHIPPING_PATHS,
} from '../scripts/shipping-paths.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const repositoryRoot = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

describe('what ships is declared once', () => {
  test('every path the package packs lies under a shipping root and exists', async () => {
    for (const relative of packedRepositoryPaths(repositoryRoot)) {
      expect(SHIPPING_PATHS.some((root) => relative.split('/')[0] === root)).toBe(true);
      await stat(path.join(repositoryRoot, relative));
    }
  });

  test('the privacy scan reads everything the package packs, templates included', () => {
    for (const relative of packedRepositoryPaths(repositoryRoot))
      expect(CURRENT_PUBLICATION_PATHS).toContain(relative);
    for (const relative of REPOSITORY_READABLE_PATHS)
      expect(CURRENT_PUBLICATION_PATHS).toContain(relative);
    expect(CURRENT_PUBLICATION_PATHS).toContain('packages/sdk/README.md');
    expect(CURRENT_PUBLICATION_PATHS).toContain('packages/sdk/release/templates');
  });

  test('a leak written into a template or a package README is found through the declared paths', async () => {
    const root = await tempRoot('shipping-leak-');
    const leak = `see ${'/'}${'home'}/someone/project/file.ts`;
    await mkdir(path.join(root, 'packages/sdk/release/templates/consumer'), {
      recursive: true,
    });
    await writeFile(
      path.join(root, 'packages/sdk/release/templates/consumer/README.md'),
      leak,
    );
    await writeFile(path.join(root, 'packages/sdk/release/README.md'), leak);
    const found = await inspectPublicationPaths({
      root,
      paths: CURRENT_PUBLICATION_PATHS.filter(
        (relative) =>
          relative === 'packages/sdk/release/templates' ||
          relative === 'packages/sdk/release/README.md',
      ),
    });
    expect(found.map((finding) => finding.file).sort()).toEqual([
      'packages/sdk/release/README.md',
      'packages/sdk/release/templates/consumer/README.md',
    ]);
  });

  test('the readiness gate imports the roots instead of declaring its own', async () => {
    const source = await Bun.file(
      path.join(repositoryRoot, 'scripts/release-readiness.ts'),
    ).text();
    expect(source).toContain("from './shipping-paths.ts'");
    expect(source).not.toMatch(/const SHIPPING_PATHS\b/);
    expect(SHIPPING_PATHS).toEqual(['packages']);
  });
});

test('every file a consumer-facing contract names is in the package the consumer installs', async () => {
  const named = [
    ConsumerUpdateAdoptionRequirementSchema.shape.nextAction.shape.documentation.value,
  ].map((reference) => reference.split('#')[0] ?? reference);
  const manifest: { files: string[] } = JSON.parse(
    await Bun.file(path.join(repositoryRoot, 'packages/sdk/package.json')).text(),
  );
  for (const file of named) {
    /* A contract's path is relative to the package root: the directory the tarball unpacks to. */
    expect(
      await Bun.file(path.join(repositoryRoot, 'packages/sdk', file)).exists(),
    ).toBeTrue();
    expect(
      manifest.files.some((entry) => file === entry || file.startsWith(`${entry}/`)),
    ).toBeTrue();
  }
});

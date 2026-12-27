import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import {
  assertPackagePreviewsIntact,
  inspectPackagePreviews,
} from '../src/package-preview.ts';
import { previewPackage } from '../src/package-preview-add.ts';
import { runPackagePreviewCli } from '../src/package-preview-cli.ts';
import { retirePackagePreview } from '../src/package-preview-retire.ts';

/*
 * A private consumer releases with a family package before the package publishes: the archive of
 * its tree is committed under vendor/, every manifest that declares it points there, and the
 * receipt says which bytes they are. The release paths take an intact preview and refuse a broken
 * one; retire pins the published version and removes the archive and the receipt.
 */

const tempRoot = temporaryRoots();
const NAME = '@sample/family-lib';
const SLUG = 'sample-family-lib';
const SOURCE = { commit: 'a'.repeat(40), dirty: false };

async function consumer(): Promise<{ root: string; member: string; library: string }> {
  const root = await tempRoot('package-preview-consumer-');
  const library = await tempRoot('package-preview-library-');
  await writeFile(
    path.join(library, 'package.json'),
    `${JSON.stringify({ name: NAME, version: '1.1.0' }, null, 2)}\n`,
  );
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'sample-consumer',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { [NAME]: '1.0.0', zod: '^4.6.7' },
      },
      null,
      2,
    )}\n`,
  );
  const member = path.join(root, 'packages/api/package.json');
  await mkdir(path.dirname(member), { recursive: true });
  await writeFile(
    member,
    `${JSON.stringify({ name: '@sample/api', dependencies: { [NAME]: '1.0.0' } }, null, 2)}\n`,
  );
  return { root, member, library };
}

const packing =
  (content: string) =>
  async (_packageRoot: string, destination: string): Promise<void> => {
    await writeFile(path.join(destination, 'sample-family-lib-1.1.0.tgz'), content);
  };
const installs: string[][] = [];
const noInstall = async (_root: string, files: readonly string[]) => {
  installs.push([...files]);
};

async function preview(root: string, library: string, content: string) {
  return previewPackage({
    consumerRoot: root,
    source: library,
    confirm: true,
    pack: packing(content),
    treeSource: SOURCE,
    install: noInstall,
  });
}

const dependencyOf = async (file: string) =>
  JSON.parse(await readFile(file, 'utf8')).dependencies[NAME];

describe('a family package preview', () => {
  test('is installed from the tree into every manifest that declares it, and read back intact', async () => {
    const { root, member, library } = await consumer();
    const dry = await previewPackage({
      consumerRoot: root,
      source: library,
      confirm: false,
      pack: packing('first'),
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(dry.status).toBe('dry-run');
    expect(await dependencyOf(path.join(root, 'package.json'))).toBe('1.0.0');
    expect(await inspectPackagePreviews(root)).toEqual([]);

    const { receipt } = await preview(root, library, 'first');
    expect(receipt).toMatchObject({ name: NAME, version: '1.1.0', npmVersion: '1.0.0' });
    expect(receipt.archive).toMatch(
      new RegExp(`^vendor/${SLUG}/${SLUG}-preview-[0-9a-f]{12}\\.tgz$`),
    );
    expect(await dependencyOf(path.join(root, 'package.json'))).toBe(
      `file:./${receipt.archive}`,
    );
    expect(await dependencyOf(member)).toBe(`file:../../${receipt.archive}`);
    expect(installs.at(-1)?.sort()).toEqual(
      [path.join(root, 'package.json'), member].sort(),
    );
    expect(await inspectPackagePreviews(root)).toEqual([{ status: 'intact', receipt }]);
    await assertPackagePreviewsIntact(root);
    await assertNoConsumerDevDeliveryForRelease(root);

    /* A second preview replaces the archive and keeps the npm version from before the first. */
    const second = await preview(root, library, 'second');
    expect(second.receipt.npmVersion).toBe('1.0.0');
    expect(second.receipt.archive).not.toBe(receipt.archive);
    expect(await Bun.file(path.join(root, receipt.archive)).exists()).toBe(false);
  });

  test('whose archive or pin disagrees with its receipt is refused by every release path', async () => {
    const { root, library } = await consumer();
    const { receipt } = await preview(root, library, 'first');
    await writeFile(path.join(root, receipt.archive), 'other bytes under the same name');
    expect(await inspectPackagePreviews(root)).toEqual([
      {
        status: 'invalid',
        name: NAME,
        reason: `${receipt.archive} is not the archive the receipt names (${receipt.sha256.slice(0, 12)})`,
      },
    ]);
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      'release-package-preview-invalid',
    );
    expect(await runPackagePreviewCli([root], { stdout: () => {} })).toBe(1);
  });

  test('is retired to the published version, never below the one before it', async () => {
    const { root, member, library } = await consumer();
    const { receipt } = await preview(root, library, 'first');
    await expect(
      retirePackagePreview({
        consumerRoot: root,
        name: NAME,
        version: '0.9.0',
        confirm: true,
      }),
    ).rejects.toThrow('package-preview-retire-downgrade');
    const retired = await retirePackagePreview({
      consumerRoot: root,
      name: NAME,
      version: '1.1.0',
      confirm: true,
      install: noInstall,
    });
    expect(retired.manifests.sort()).toEqual([
      'package.json',
      'packages/api/package.json',
    ]);
    expect(await dependencyOf(path.join(root, 'package.json'))).toBe('1.1.0');
    expect(await dependencyOf(member)).toBe('1.1.0');
    expect(await Bun.file(path.join(root, receipt.archive)).exists()).toBe(false);
    expect(await inspectPackagePreviews(root)).toEqual([]);
  });

  test('is retired without a version to the spec each manifest held before it', async () => {
    const { root, member, library } = await consumer();
    const memberBefore = (await readFile(member, 'utf8')).replace(
      `"${NAME}": "1.0.0"`,
      `"${NAME}": "^1.0.0"`,
    );
    await writeFile(member, memberBefore);
    const rootBefore = await readFile(path.join(root, 'package.json'), 'utf8');
    await preview(root, library, 'first');
    /* A second preview keeps the specs the first one replaced. */
    await preview(root, library, 'second');
    const lines: string[] = [];
    const retired = await retirePackagePreview({
      consumerRoot: root,
      name: NAME,
      confirm: true,
      install: noInstall,
    });
    expect(retired.pinned).toBe('the specs it replaced');
    expect(await readFile(member, 'utf8')).toBe(memberBefore);
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(rootBefore);
    expect(lines).toEqual([]);
  });

  test('keeps manifests, archive, and receipt intact when retire install fails', async () => {
    const { root, member, library } = await consumer();
    const { receipt } = await preview(root, library, 'first');
    const rootBefore = await readFile(path.join(root, 'package.json'), 'utf8');
    const memberBefore = await readFile(member, 'utf8');
    const archiveBefore = await readFile(path.join(root, receipt.archive), 'utf8');
    await expect(
      retirePackagePreview({
        consumerRoot: root,
        name: NAME,
        version: '1.1.0',
        confirm: true,
        install: async () => {
          throw new Error('simulated install failure');
        },
      }),
    ).rejects.toThrow('simulated install failure');
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(rootBefore);
    expect(await readFile(member, 'utf8')).toBe(memberBefore);
    expect(await readFile(path.join(root, receipt.archive), 'utf8')).toBe(archiveBefore);
    expect(await inspectPackagePreviews(root)).toEqual([{ status: 'intact', receipt }]);
  });

  test('of a workspace root, non-source DevKit directory, or undeclared package is refused before anything is written', async () => {
    const { root, library } = await consumer();
    await writeFile(
      path.join(library, 'package.json'),
      `${JSON.stringify({ name: 'stitchdevkit-workspace', version: '1.0.0' })}\n`,
    );
    await expect(preview(root, library, 'x')).rejects.toThrow(
      'package-preview-devkit-workspace',
    );
    await writeFile(
      path.join(library, 'package.json'),
      `${JSON.stringify({ name: 'stitchdevkit', version: '1.0.0' })}\n`,
    );
    await expect(
      previewPackage({
        consumerRoot: root,
        source: library,
        confirm: false,
        treeSource: SOURCE,
      }),
    ).rejects.toThrow('package-preview-devkit-source-invalid');
    await expect(preview(root, library, 'x')).rejects.toThrow(
      'package-preview-undeclared',
    );
    await writeFile(
      path.join(library, 'package.json'),
      `${JSON.stringify({ name: 'undeclared-lib', version: '1.0.0' })}\n`,
    );
    await expect(preview(root, library, 'x')).rejects.toThrow(
      'package-preview-undeclared',
    );
    await expect(runPackagePreviewCli(['add'])).rejects.toThrow('Usage: devkit preview');
    await expect(runPackagePreviewCli(['retire'])).rejects.toThrow(
      'Usage: devkit preview',
    );
    await expect(runPackagePreviewCli(['try'])).rejects.toThrow(
      'package-preview-command-removed',
    );
    await expect(runPackagePreviewCli(['restore'])).rejects.toThrow(
      'package-preview-command-removed',
    );
    await expect(runPackagePreviewCli(['restore', root, 'extra'])).rejects.toThrow(
      'package-preview-command-removed',
    );
  });

  test('preserves peerDependencies range alongside devDependencies through add and retire, while still refusing install-section duplicates', async () => {
    const library = await tempRoot('package-preview-peer-lib-');
    const consumerDir = await tempRoot('package-preview-peer-consumer-');
    await writeFile(
      path.join(library, 'package.json'),
      `${JSON.stringify({ name: 'stitchdevkit', version: '0.320.0' }, null, 2)}\n`,
    );
    const manifestPath = path.join(consumerDir, 'package.json');
    const peerRange = '>=0.320.0 <1';
    const initialManifest = `${JSON.stringify(
      {
        name: '@sample/ui-library',
        version: '0.1.0',
        peerDependencies: {
          stitchdevkit: peerRange,
          [NAME]: '>=1.0.0 <2',
        },
        devDependencies: {
          stitchdevkit: '0.320.0',
          [NAME]: '1.0.0',
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(manifestPath, initialManifest);

    /* Positive: peerDependencies + devDependencies succeeds for preview add, inspect, and retire. */
    const added = await previewPackage({
      consumerRoot: consumerDir,
      source: library,
      confirm: true,
      pack: async (_packageRoot, destination) => {
        await writeFile(
          path.join(destination, 'stitchdevkit-0.320.0.tgz'),
          'sdk-preview',
        );
      },
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(added.status).toBe('previewed');
    expect(added.receipt).toMatchObject({
      name: 'stitchdevkit',
      version: '0.320.0',
      npmVersion: '0.320.0',
      declaredSpecs: { 'package.json': '0.320.0' },
    });
    const afterAdd = JSON.parse(await readFile(manifestPath, 'utf8'));
    expect(afterAdd.peerDependencies.stitchdevkit).toBe(peerRange);
    expect(afterAdd.devDependencies.stitchdevkit).toBe(`file:./${added.receipt.archive}`);
    expect(afterAdd.overrides.stitchdevkit).toBe(`file:./${added.receipt.archive}`);
    expect(await inspectPackagePreviews(consumerDir)).toEqual([
      { status: 'intact', receipt: added.receipt },
    ]);
    await assertPackagePreviewsIntact(consumerDir);

    /* Retire without --version restores devDependencies, removes overrides, and never touches peerDependencies. */
    const retired = await retirePackagePreview({
      consumerRoot: consumerDir,
      name: 'stitchdevkit',
      confirm: true,
      install: noInstall,
    });
    expect(retired).toEqual({
      status: 'retired',
      manifests: ['package.json'],
      pinned: 'the specs it replaced',
      skipped: [],
      rules: null,
    });
    const afterRetire = JSON.parse(await readFile(manifestPath, 'utf8'));
    expect(afterRetire.peerDependencies.stitchdevkit).toBe(peerRange);
    expect(afterRetire.devDependencies.stitchdevkit).toBe('0.320.0');
    expect(afterRetire.overrides).toBeUndefined();
    expect(await inspectPackagePreviews(consumerDir)).toEqual([]);

    /* Re-add and retire with explicit --version updates devDependencies only, keeping peerDependencies intact. */
    await previewPackage({
      consumerRoot: consumerDir,
      source: library,
      confirm: true,
      pack: async (_packageRoot, destination) => {
        await writeFile(
          path.join(destination, 'stitchdevkit-0.320.0.tgz'),
          'sdk-preview-v2',
        );
      },
      treeSource: SOURCE,
      install: noInstall,
    });
    await retirePackagePreview({
      consumerRoot: consumerDir,
      name: 'stitchdevkit',
      version: '0.321.0',
      confirm: true,
      install: noInstall,
    });
    const afterVersionRetire = JSON.parse(await readFile(manifestPath, 'utf8'));
    expect(afterVersionRetire.peerDependencies.stitchdevkit).toBe(peerRange);
    expect(afterVersionRetire.devDependencies.stitchdevkit).toBe('0.321.0');
    expect(afterVersionRetire.overrides).toBeUndefined();

    /* Peer-only declaration (without an install section) is refused as undeclared and never rewritten. */
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          name: '@sample/peer-only',
          version: '0.1.0',
          peerDependencies: { stitchdevkit: peerRange },
        },
        null,
        2,
      )}\n`,
    );
    await expect(
      previewPackage({
        consumerRoot: consumerDir,
        source: library,
        confirm: true,
        pack: async (_packageRoot, destination) => {
          await writeFile(
            path.join(destination, 'stitchdevkit-0.320.0.tgz'),
            'sdk-preview',
          );
        },
        treeSource: SOURCE,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-undeclared');
    expect(
      JSON.parse(await readFile(manifestPath, 'utf8')).peerDependencies.stitchdevkit,
    ).toBe(peerRange);

    /* Negative: duplicating in dependencies and devDependencies (even with peerDependencies) still refuses. */
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          name: '@sample/conflict-lib',
          version: '0.1.0',
          dependencies: { stitchdevkit: '0.320.0' },
          devDependencies: { stitchdevkit: '0.320.0' },
          peerDependencies: { stitchdevkit: peerRange },
        },
        null,
        2,
      )}\n`,
    );
    await expect(
      previewPackage({
        consumerRoot: consumerDir,
        source: library,
        confirm: true,
        pack: async (_packageRoot, destination) => {
          await writeFile(
            path.join(destination, 'stitchdevkit-0.320.0.tgz'),
            'sdk-preview',
          );
        },
        treeSource: SOURCE,
        install: noInstall,
      }),
    ).rejects.toThrow(
      'package-preview-manifest-invalid: package.json declares stitchdevkit in multiple sections (dependencies, devDependencies)',
    );
  });
});

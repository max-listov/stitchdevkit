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
});

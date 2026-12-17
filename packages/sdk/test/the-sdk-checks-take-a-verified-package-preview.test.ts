import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { assertConsumerSdkTopology } from '../src/consumer-sdk-topology.ts';
import { findAlignment } from '../src/consumer-update/alignment.ts';
import { packagePreviewPins } from '../src/package-preview.ts';
import { previewPackage } from '../src/package-preview-add.ts';

/*
 * A consumer previews StitchKit, which the SDK installs at an exact version, in its root and in a
 * release runner with its own lockfile. The preview pins both through overrides. The SDK checks
 * (`devkit doctor`, an update's plan and install) take that pin of the verified archive and ask for
 * no alignment; an override to another archive, an archive whose bytes changed and a second build
 * of the same version in a lockfile are each refused with the reason.
 */

const temporaryRoot = temporaryRoots();
const KIT = 'stitchkit';
const SDK_PIN = '0.142.2';
const DEVKIT = '0.300.0';

/** The lockfile Bun writes for an install root whose copy of the kit resolves to `resolution`. */
const lock = (resolution: string) =>
  `${JSON.stringify({
    lockfileVersion: 1,
    workspaces: { '': { dependencies: { stitchdevkit: DEVKIT } } },
    packages: {
      stitchdevkit: [`stitchdevkit@${DEVKIT}`, '', {}, 'sha512-sdk'],
      [`stitchdevkit/${KIT}`]: [`${KIT}@${resolution}`, '', {}, 'sha512-kit'],
    },
  })}\n`;

async function previewedConsumer() {
  const root = await temporaryRoot('sdk-checks-preview-');
  const library = await temporaryRoot('sdk-checks-preview-kit-');
  const release = path.join(root, 'scripts/release');
  await mkdir(release, { recursive: true });
  await writeFile(
    path.join(library, 'package.json'),
    JSON.stringify({ name: KIT, version: SDK_PIN }),
  );
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'app', dependencies: { stitchdevkit: DEVKIT, [KIT]: SDK_PIN } }, null, 2)}\n`,
  );
  await writeFile(
    path.join(release, 'package.json'),
    `${JSON.stringify({ name: 'release', dependencies: { stitchdevkit: DEVKIT } }, null, 2)}\n`,
  );
  await writeFile(path.join(release, 'bun.lock'), lock(SDK_PIN));
  const { receipt } = await previewPackage({
    consumerRoot: root,
    source: library,
    confirm: true,
    treeSource: { commit: 'c'.repeat(40), dirty: false },
    pack: async (_packageRoot, destination) =>
      writeFile(path.join(destination, `${KIT}-${SDK_PIN}.tgz`), 'preview build'),
    /* What `bun install` leaves: every copy of the kit resolves to the archive the overrides name. */
    install: async () => {
      const { archive } = JSON.parse(
        await readFile(path.join(root, `.devkit/previews/${KIT}.json`), 'utf8'),
      );
      for (const installRoot of [root, release])
        await writeFile(
          path.join(installRoot, 'bun.lock'),
          lock(path.relative(installRoot, path.join(root, archive))),
        );
    },
  });
  return { root, release, receipt };
}

function checks(root: string, release: string) {
  const files = [path.join(root, 'package.json'), path.join(release, 'package.json')];
  return assertConsumerSdkTopology({
    consumerRoot: root,
    items: files.map((packageFile) => ({
      name: 'stitchdevkit',
      packageFile,
      nextSpec: DEVKIT,
    })),
    packageRoots: new Map([
      [files[0] ?? '', root],
      [files[1] ?? '', release],
    ]),
    packageContents: {},
    sdkDependencies: { [KIT]: SDK_PIN },
    sdkPeers: {},
  });
}

async function alignment(root: string) {
  const manifests: Record<string, string> = {};
  for (const file of ['package.json', 'scripts/release/package.json'])
    manifests[file] = await readFile(path.join(root, file), 'utf8');
  return findAlignment({
    manifests,
    boundaries: new Set(Object.keys(manifests)),
    pins: { [KIT]: SDK_PIN },
    consumerRoot: root,
    previews: await packagePreviewPins(root),
  }).map((finding) => `${finding.file} ${finding.at}`);
}

test('the SDK checks take the pin of a verified package preview in both install roots', async () => {
  const { root, release } = await previewedConsumer();
  expect(JSON.parse(await readFile(path.join(release, 'package.json'), 'utf8'))).toEqual(
    expect.objectContaining({ overrides: { [KIT]: expect.stringMatching(/^file:/) } }),
  );
  await expect(checks(root, release)).resolves.toBeUndefined();
  expect(await alignment(root)).toEqual([]);
});

test('an override to another archive is refused as a force, and is an alignment finding', async () => {
  const { root, release } = await previewedConsumer();
  const file = path.join(root, 'package.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.overrides[KIT] = 'file:./vendor/stitchkit/stitchkit-hand-made.tgz';
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
  await expect(checks(root, release)).rejects.toThrow(
    `${file} overrides["${KIT}"] forces ${KIT} to file:./vendor/stitchkit/stitchkit-hand-made.tgz, the SDK installs ${SDK_PIN} (not the archive of the preview of ${KIT})`,
  );
  expect(await alignment(root)).toEqual([`package.json overrides.${KIT}`]);
});

test('an archive whose bytes changed, or a second build of the version, is refused with the reason', async () => {
  const changed = await previewedConsumer();
  await writeFile(path.join(changed.root, changed.receipt.archive), 'another build');
  await expect(checks(changed.root, changed.release)).rejects.toThrow(
    `(the preview of ${KIT} is not intact: ${changed.receipt.archive} is not the archive the receipt names`,
  );

  const twice = await previewedConsumer();
  await writeFile(path.join(twice.release, 'bun.lock'), lock(SDK_PIN));
  await expect(checks(twice.root, twice.release)).rejects.toThrow(
    `(the preview of ${KIT} is not intact: scripts/release/bun.lock resolves stitchdevkit/${KIT} to ${SDK_PIN}, not to ${twice.receipt.archive}`,
  );
});

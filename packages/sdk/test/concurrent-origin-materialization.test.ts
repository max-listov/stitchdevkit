import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  releaseOriginFixture,
  stagedOrigin,
} from '../../../test/fixtures/release-origin-suite.ts';
import { fetchSuite } from '../src/consumer-update/fetch.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { materializeReleaseOriginSuite } from '../src/release-origin-materialize.ts';
import { promoteReleaseOrigin } from '../src/release-origin-publish.ts';
import { readReleaseOrigin } from '../src/release-origin-read.ts';
import { createSuiteManifest } from '../src/suite.ts';

async function fixture(sourceSha?: string, suiteManifestName?: string) {
  const value = await releaseOriginFixture();
  if (sourceSha) {
    const packages = [];
    for (const entry of value.suite.packages) {
      const file = path.join(value.suiteRoot, entry.manifest);
      const metadata = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, `${JSON.stringify({ ...metadata, sourceSha })}\n`);
      packages.push({ ...entry, manifestSha256: await fileSha256(file) });
    }
    await writeFile(
      value.suiteManifestPath,
      `${JSON.stringify(
        createSuiteManifest({
          version: value.suite.version,
          sourceSha,
          packages,
        }),
        null,
        2,
      )}\n`,
    );
  }
  if (suiteManifestName) {
    const previous = value.suiteManifestPath;
    value.suiteManifestPath = path.join(value.suiteRoot, suiteManifestName);
    await rename(previous, value.suiteManifestPath);
  }
  const staged = await stagedOrigin(value);
  await promoteReleaseOrigin({
    originRoot: value.originRoot,
    stagedManifestPath: staged.stagedManifestPath,
    publicKeyPem: value.publicKeyPem,
  });
  const origin = await readReleaseOrigin({
    originRoot: value.originRoot,
    publicKeyPem: value.publicKeyPem,
  });
  if (origin.status !== 'ok') throw new Error('The signed fixture must verify');
  return { ...value, ...origin, destination: path.join(value.root, 'shared-cache') };
}

test('concurrent signed-suite publishers share only a verified complete destination', async () => {
  const value = await fixture();
  const results = await Promise.all(
    Array.from({ length: 8 }, () => materializeReleaseOriginSuite(value)),
  );
  expect(new Set(results.map((result) => result.manifestPath)).size).toBe(1);
  expect(
    results.every(
      (result) =>
        result.evidence.kind === 'internal' &&
        result.evidence.suiteDigest === value.manifest.suiteDigest,
    ),
  ).toBeTrue();
  expect(await readdir(value.destination)).toHaveLength(3);
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('concurrent fetches preserve caller-created empty staging and share the signed cache', async () => {
  const value = await fixture();
  await mkdir(value.destination);
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      fetchSuite({
        tag: `v${value.manifest.version}`,
        staging: value.destination,
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        expectedSuiteDigest: value.manifest.suiteDigest,
      }),
    ),
  );
  expect(
    results.every((result) => result.suite.suiteDigest === value.manifest.suiteDigest),
  ).toBeTrue();
  expect(await readdir(value.destination)).toHaveLength(3);
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('a corrupt winning destination refuses without replacement and releases staging', async () => {
  const value = await fixture();
  const installed = await materializeReleaseOriginSuite(value);
  const before = '{}\n';
  await writeFile(installed.manifestPath, before);
  await expect(materializeReleaseOriginSuite(value)).rejects.toThrow();
  expect(await readFile(installed.manifestPath, 'utf8')).toBe(before);
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('a verified winning suite of another signed identity refuses without replacement', async () => {
  const value = await fixture();
  const other = await fixture('b'.repeat(40));
  await materializeReleaseOriginSuite(value);
  const before = await readFile(
    path.join(value.destination, value.manifest.suiteManifest.name),
  );
  await expect(
    materializeReleaseOriginSuite({ ...other, destination: value.destination }),
  ).rejects.toThrow('disagrees');
  expect(
    await readFile(path.join(value.destination, value.manifest.suiteManifest.name)),
  ).toEqual(before);
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('corrupt winning archive bytes refuse without replacing the winner', async () => {
  const value = await fixture();
  await materializeReleaseOriginSuite(value);
  const archive = value.manifest.suiteAssets.find((asset) => asset.name.endsWith('.tgz'));
  if (!archive) throw new Error('An archive is required');
  const file = path.join(value.destination, archive.name);
  await writeFile(file, 'corrupt archive');
  await expect(materializeReleaseOriginSuite(value)).rejects.toThrow();
  expect(await readFile(file, 'utf8')).toBe('corrupt archive');
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('a symlink destination is refused without changing its verified target', async () => {
  const value = await fixture();
  const target = path.join(value.root, 'verified-target');
  await materializeReleaseOriginSuite({ ...value, destination: target });
  await symlink(target, value.destination);
  const before = await readFile(path.join(target, value.manifest.suiteManifest.name));
  await expect(materializeReleaseOriginSuite(value)).rejects.toThrow();
  await expect(
    fetchSuite({
      tag: `v${value.manifest.version}`,
      staging: value.destination,
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      expectedSuiteDigest: value.manifest.suiteDigest,
    }),
  ).rejects.toThrow('direct directory');
  expect(await readFile(path.join(target, value.manifest.suiteManifest.name))).toEqual(
    before,
  );
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('a destination file keeps the filesystem refusal and its original bytes', async () => {
  const value = await fixture();
  await writeFile(value.destination, 'foreign file');
  await expect(materializeReleaseOriginSuite(value)).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
  expect(await readFile(value.destination, 'utf8')).toBe('foreign file');
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('raw manifest formatting must still match the signed object bytes', async () => {
  const value = await fixture();
  const installed = await materializeReleaseOriginSuite(value);
  const before = JSON.stringify(
    JSON.parse(await readFile(installed.manifestPath, 'utf8')),
  );
  await writeFile(installed.manifestPath, before);
  await expect(materializeReleaseOriginSuite(value)).rejects.toThrow('disagrees');
  await expect(
    fetchSuite({
      tag: `v${value.manifest.version}`,
      staging: value.destination,
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
    }),
  ).rejects.toThrow('disagrees');
  expect(await readFile(installed.manifestPath, 'utf8')).toBe(before);
});

test('a manifest symlink never moves verification outside the physical cache', async () => {
  const value = await fixture();
  await mkdir(value.destination);
  await symlink(
    value.suiteManifestPath,
    path.join(value.destination, value.manifest.suiteManifest.name),
  );
  await expect(materializeReleaseOriginSuite(value)).rejects.toThrow();
  await expect(
    fetchSuite({
      tag: `v${value.manifest.version}`,
      staging: value.destination,
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
    }),
  ).rejects.toThrow();
  expect(await readdir(value.destination)).toHaveLength(1);
});

test('reused signed-origin cache cannot substitute same-version identity without an explicit pin', async () => {
  const value = await fixture();
  const other = await fixture('b'.repeat(40));
  await materializeReleaseOriginSuite({ ...other, destination: value.destination });
  const before = await readFile(
    path.join(value.destination, value.manifest.suiteManifest.name),
  );
  await expect(
    fetchSuite({
      tag: `v${value.manifest.version}`,
      staging: value.destination,
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
    }),
  ).rejects.toThrow('disagrees');
  expect(
    await readFile(path.join(value.destination, value.manifest.suiteManifest.name)),
  ).toEqual(before);
});

test('object bytes changed after origin read refuse before cache publication', async () => {
  const value = await fixture();
  const archive = value.manifest.suiteAssets.find((asset) => asset.name.endsWith('.tgz'));
  if (!archive) throw new Error('An archive is required');
  const source = value.objectPaths[archive.name];
  if (!source) throw new Error('A signed archive source is required');
  await writeFile(source, 'changed after origin verification');
  await expect(materializeReleaseOriginSuite(value)).rejects.toThrow('disagrees');
  expect(await Bun.file(value.destination).exists()).toBeFalse();
  expect(
    (await readdir(value.root)).filter((name) => name.startsWith('.origin-suite-')),
  ).toEqual([]);
});

test('reused origin cache returns its signed manifest name and exact sidecar', async () => {
  const value = await fixture(undefined, 'custom-suite.manifest.json');
  const input = {
    tag: `v${value.manifest.version}`,
    staging: value.destination,
    originRoot: value.originRoot,
    publicKeyPem: value.publicKeyPem,
    recordOrigin: true,
  };
  const first = await fetchSuite(input);
  const replay = await fetchSuite(input);
  expect(first.manifestPath).toBe(
    path.join(value.destination, 'custom-suite.manifest.json'),
  );
  expect(replay.manifestPath).toBe(first.manifestPath);
  expect(await Bun.file(replay.manifestPath).exists()).toBeTrue();
  expect(
    await Bun.file(path.join(value.destination, 'custom-suite.origin.json')).exists(),
  ).toBeTrue();
  expect(
    await Bun.file(
      path.join(value.destination, 'stitchdevkit-1.2.3.manifest.json'),
    ).exists(),
  ).toBeFalse();
  expect(replay.suite.suiteDigest).toBe(value.manifest.suiteDigest);
});

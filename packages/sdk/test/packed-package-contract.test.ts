import { expect, test } from 'bun:test';
import { readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { writeSupplyPackage } from '../../../test/fixtures/supply-package.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { DEVKIT_PACKAGE_NAME } from '../src/package-identity.ts';
import { assertPackedPackageContract } from '../src/packed-package.ts';

const tempRoot = temporaryRoots();
const VERSION = '0.196.2';

/** A current-supply package, packed; `change` rewrites its manifest before the archive is made. */
async function packedSupply(
  change: (manifest: Record<string, unknown>) => Record<string, unknown> = (m) => m,
) {
  const root = await tempRoot('packed-contract-');
  const directory = path.join(root, 'package');
  await writeSupplyPackage({ directory, version: VERSION });
  const manifestFile = path.join(directory, 'package.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  const archivePath = path.join(root, 'fixture.tgz');
  const pack = async (next: Record<string, unknown> = manifest) => {
    await writeFile(manifestFile, JSON.stringify(change(next)));
    await requireProcess(['tar', '-czf', archivePath, 'package'], root);
  };
  await pack();
  return { root, directory, archivePath, manifest, pack };
}

test('completed archive proof stays bound to current regular bytes and the requested contract', async () => {
  const f = await packedSupply();
  const input = {
    archivePath: f.archivePath,
    expectedName: DEVKIT_PACKAGE_NAME,
    expectedVersion: VERSION,
  } satisfies Parameters<typeof assertPackedPackageContract>[0];
  await Promise.all([
    assertPackedPackageContract(input),
    assertPackedPackageContract(input),
  ]);
  const invalidPin = { ...input };
  Reflect.set(invalidPin, 'expectedStitchkitVersion', null);
  await expect(assertPackedPackageContract(invalidPin)).rejects.toThrow(
    'does not own its qualified dependency pins',
  );
  await expect(
    assertPackedPackageContract({ ...input, expectedStitchkitVersion: '0.109.1' }),
  ).rejects.toThrow('does not own its qualified dependency pins');
  const foreignExpected = { ...input };
  Reflect.set(foreignExpected, 'expectedName', 'foreign-package');
  await expect(assertPackedPackageContract(foreignExpected)).rejects.toThrow(
    'packed identity differs',
  );
  await rename(f.archivePath, `${f.archivePath}.saved`);
  await symlink(`${f.archivePath}.saved`, f.archivePath);
  await expect(assertPackedPackageContract(input)).rejects.toMatchObject({
    code: 'ELOOP',
  });
  await rm(f.archivePath);
  await rename(`${f.archivePath}.saved`, f.archivePath);
  await f.pack({ ...f.manifest, dependencies: { fixture: 'workspace:*' } });
  await expect(assertPackedPackageContract(input)).rejects.toThrow('workspace protocol');
  await expect(assertPackedPackageContract(input)).rejects.toThrow('workspace protocol');
});

test('the publication pin is the archive pin, and an archive without the pinned dependency is refused', async () => {
  const f = await packedSupply((m) => ({ ...m, dependencies: { stitchkit: '0.109.1' } }));
  const input = {
    archivePath: f.archivePath,
    expectedName: DEVKIT_PACKAGE_NAME,
    expectedVersion: VERSION,
  } satisfies Parameters<typeof assertPackedPackageContract>[0];
  await assertPackedPackageContract({ ...input, expectedStitchkitVersion: '0.109.1' });
  await expect(
    assertPackedPackageContract({ ...input, expectedStitchkitVersion: '0.109.0' }),
  ).rejects.toThrow('does not own its qualified dependency pins');
});

test('an archive that is not current supply is refused with the reason', async () => {
  const f = await packedSupply((m) => {
    const { devkitSupply: _supply, ...rest } = m;
    return {
      ...rest,
      name: DEVKIT_PACKAGE_NAME,
      peerDependencies: { stitchkit: '>=0.108.1 <0.109' },
    };
  });
  await expect(
    assertPackedPackageContract({
      archivePath: f.archivePath,
      expectedName: DEVKIT_PACKAGE_NAME,
      expectedVersion: VERSION,
      expectedStitchkitVersion: metadata.dependencies.stitchkit,
    }),
  ).rejects.toThrow('devkit-package-supply-missing');
});

test('an archive declaring a foreign package name is refused even with the supply marker', async () => {
  for (const name of ['@stitchdevkit/dist', '@stitchdevkit/release', 'foreign-devkit']) {
    const f = await packedSupply((m) => ({ ...m, name }));
    await expect(
      assertPackedPackageContract({
        archivePath: f.archivePath,
        expectedName: DEVKIT_PACKAGE_NAME,
        expectedVersion: VERSION,
      }),
    ).rejects.toThrow('Invalid input');
  }
});

test('an application StitchKit peer and a bundled graph are refused by the supply contract', async () => {
  for (const change of [
    { peerDependencies: { stitchkit: '>=0.108.1 <0.109' } },
    { bundledDependencies: ['stitchkit', 'zod', 'ky'] },
  ]) {
    const f = await packedSupply((m) => ({ ...m, ...change }));
    await expect(
      assertPackedPackageContract({
        archivePath: f.archivePath,
        expectedName: DEVKIT_PACKAGE_NAME,
        expectedVersion: VERSION,
      }),
    ).rejects.toThrow('devkit-package-supply-dependency-contract-invalid');
  }
});

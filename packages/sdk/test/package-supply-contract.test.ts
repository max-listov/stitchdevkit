import { expect, test } from 'bun:test';
import { chmod, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeNativeTaskResultSuite } from '../../../test/fixtures/native-task-result-suite.ts';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { writeSupplyPackage } from '../../../test/fixtures/supply-package.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createUpdaterRuntimeDigest } from '../src/consumer-update/updater-runtime-digest.ts';
import {
  assertInstalledSdkFiles,
  extractFrozenPackageArchive,
} from '../src/frozen-package-archive.ts';
import { assertInstalledSdkDependencyPins } from '../src/installed-sdk-provider.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../src/package-supply-contract.ts';
import { assertPackedPackageContract } from '../src/packed-package.ts';
import { SdkMetadataSchema } from '../src/sdk-provider-resolution.ts';

const roots = temporaryRoots();
const dependencies = { stitchkit: '0.109.1', zod: '4.6.5', ky: '2.1.0' };
const input = (archivePath: string) =>
  ({
    archivePath,
    expectedName: 'stitchdevkit',
    expectedVersion: '0.1.0',
  }) satisfies Parameters<typeof assertPackedPackageContract>[0];

async function fixture(
  files: Record<string, string> = { 'src/index.js': "import 'zod';" },
) {
  const root = await roots('ordinary-supply-');
  const owner = path.join(root, 'package');
  await writeSupplyPackage({ directory: owner, version: '0.1.0', dependencies, files });
  const manifest = path.join(owner, 'package.json');
  const identity = JSON.parse(await readFile(manifest, 'utf8'));
  const archive = path.join(root, 'ordinary.tgz');
  const pack = () => requireProcess(['tar', '-czf', archive, 'package'], root);
  await pack();
  return {
    root,
    owner,
    archive,
    pack,
    identity,
    rewriteManifest: (change: Record<string, unknown>) =>
      writeFile(manifest, JSON.stringify({ ...identity, ...change })),
  };
}

test('current supply admits ordinary pins and refuses missing or unknown identity', async () => {
  const f = await fixture();
  await assertPackedPackageContract(input(f.archive));
  const { devkitSupply: _supply, ...missing } = f.identity;
  await writeFile(path.join(f.owner, 'package.json'), JSON.stringify(missing));
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'supply-missing',
  );
  await f.rewriteManifest({
    devkitSupply: { ...CURRENT_PACKAGE_SUPPLY, schema: 'unknown' },
  });
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow();
  await f.rewriteManifest({ dependencies: { ...dependencies, zod: '^4.6.5' } });
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'pin-not-exact',
  );
  await f.rewriteManifest({ bundledDependencies: ['zod'] });
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'dependency-contract-invalid',
  );
});

test('an archive records the packages it imports, and every recorded package is declared', async () => {
  const f = await fixture();
  const inventory = path.join(f.owner, 'lib/package-imports.json');
  const recorded = await readFile(inventory, 'utf8');
  expect(JSON.parse(recorded)).toEqual({
    schema: 'devkit-package-imports/v1',
    imports: { zod: ['zod'] },
  });
  await rm(inventory);
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'package-import-inventory-unavailable',
  );
  await writeFile(
    inventory,
    JSON.stringify({
      schema: 'devkit-package-imports/v1',
      imports: { zod: ['zod'], left_pad: ['left_pad'] },
    }),
  );
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'package-import-inventory-undeclared: left_pad',
  );
});

test('ordinary archive extraction refuses bundled files and archive-owned symlinks', async () => {
  const f = await fixture();
  await mkdir(path.join(f.owner, 'node_modules'));
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'contains-node-modules',
  );
  await rm(path.join(f.owner, 'node_modules'), { recursive: true });
  await symlink('/etc/hostname', path.join(f.owner, 'lib/link'));
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'entry-not-regular',
  );
});

async function installDependencies(root: string, exportsOf: (name: string) => unknown) {
  for (const [name, version] of Object.entries(dependencies)) {
    const dependency = path.join(root, 'node_modules', name);
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, 'package.json'),
      JSON.stringify({ name, version, type: 'module', exports: exportsOf(name) }),
    );
    await writeFile(path.join(dependency, 'index.js'), 'export {};');
  }
}

test('installed SDK matches signed own bytes while external dependency pins resolve from its owner', async () => {
  const f = await fixture();
  const installed = path.join(f.root, 'installed');
  await cp(f.owner, installed, { recursive: true });
  await installDependencies(f.root, () => './index.js');
  const metadata = SdkMetadataSchema.parse(f.identity);
  await assertInstalledSdkFiles(installed, f.owner);
  await assertInstalledSdkDependencyPins(installed, metadata);
  const wrong = path.join(installed, 'node_modules/zod');
  await mkdir(wrong, { recursive: true });
  await writeFile(
    path.join(wrong, 'package.json'),
    JSON.stringify({ name: 'zod', version: '3.0.0', exports: './index.js' }),
  );
  await writeFile(path.join(wrong, 'index.js'), 'export {};');
  await expect(assertInstalledSdkDependencyPins(installed, metadata)).rejects.toThrow(
    'dependency-version-mismatch',
  );
  await rm(path.join(installed, 'node_modules'), { recursive: true });
  await writeFile(path.join(installed, 'src/index.js'), 'tampered');
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow(
    'owned-file-corrupt',
  );
});

test('a required peer is judged against its range and an optional one is not asked for', async () => {
  const f = await fixture();
  await installDependencies(f.root, () => './index.js');
  const { zod: _pinned, ...ordinary } = dependencies;
  const peer = { dependencies: ordinary, peerDependencies: { zod: '^4.6.7' } };
  await expect(
    assertInstalledSdkDependencyPins(
      f.owner,
      SdkMetadataSchema.parse({ ...f.identity, ...peer }),
    ),
  ).rejects.toThrow('peer-version-mismatch: zod@4.6.5 does not satisfy ^4.6.7');
  await assertInstalledSdkDependencyPins(
    f.owner,
    SdkMetadataSchema.parse({
      ...f.identity,
      ...peer,
      peerDependenciesMeta: { zod: { optional: true } },
    }),
  );
});

test('Bun integrity metadata does not hide extra, substituted or corrupted archive-owned files', async () => {
  const f = await fixture();
  const installed = path.join(f.root, 'installed');
  await cp(f.owner, installed, { recursive: true });
  const tag = path.join(installed, '.bun-tag');
  const integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
  await writeFile(tag, integrity);
  await assertInstalledSdkFiles(installed, f.owner);
  const extra = path.join(installed, 'extra.js');
  await writeFile(extra, 'export {};');
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow(
    'owned-file-set-mismatch',
  );
  await rm(extra);
  const nested = path.join(installed, 'src/.bun-tag');
  await writeFile(nested, integrity);
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow(
    'owned-file-set-mismatch',
  );
  await rm(nested);
  await writeFile(tag, 'not-integrity');
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow(
    'owned-file-set-mismatch',
  );
  await writeFile(tag, `${integrity}x`);
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow();
  await rm(tag);
  await symlink(path.join(f.owner, 'src/index.js'), tag);
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow(
    'owned-file-symlink',
  );
  await rm(tag);
  await writeFile(tag, integrity);
  await writeFile(path.join(installed, 'src/index.js'), 'tampered');
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow(
    'owned-file-corrupt',
  );
});

test('a tag owned by the archive is compared as ordinary signed bytes', async () => {
  const f = await fixture({ 'index.js': 'export {};', '.bun-tag': 'signed-file' });
  const installed = path.join(f.root, 'installed');
  await cp(f.owner, installed, { recursive: true });
  await assertInstalledSdkFiles(installed, f.owner);
  await writeFile(
    path.join(installed, '.bun-tag'),
    `sha512-${Buffer.alloc(64).toString('base64')}`,
  );
  await expect(assertInstalledSdkFiles(installed, f.owner)).rejects.toThrow(
    'owned-file-corrupt',
  );
});

test('ordinary updater admission covers companions and refuses removed entry despite external linker symlinks', async () => {
  const f = await fixture();
  await mkdir(path.join(f.owner, 'node_modules'));
  await symlink('/tmp', path.join(f.owner, 'node_modules/link'));
  const digest = createUpdaterRuntimeDigest();
  const initial = await digest(f.owner);
  await writeFile(path.join(f.owner, 'lib/entrypoints/darwin-arm64.node'), 'native');
  expect(await digest(f.owner)).not.toBe(initial);
  await rm(path.join(f.owner, 'lib/entrypoints/update.js'));
  await expect(digest(f.owner)).rejects.toThrow();
});

test('an updater root without the supply marker has no runtime digest', async () => {
  const f = await fixture();
  const { devkitSupply: _supply, ...missing } = f.identity;
  await writeFile(path.join(f.owner, 'package.json'), JSON.stringify(missing));
  await expect(createUpdaterRuntimeDigest()(f.owner)).rejects.toThrow('supply-missing');
});

test('ordinary dependency subpath exports resolve without requiring an unexported root', async () => {
  const f = await fixture({ 'src/index.js': "import 'ky/client'; import 'zod';" });
  await installDependencies(f.root, (name) =>
    name === 'ky' ? { './client': './index.js' } : './index.js',
  );
  const metadata = SdkMetadataSchema.parse(f.identity);
  await assertInstalledSdkDependencyPins(f.owner, metadata);
  await writeFile(path.join(f.owner, 'shadow.js'), 'export {};');
  await writeFile(
    path.join(f.owner, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { zod: ['./shadow.js'] } },
    }),
  );
  await expect(assertInstalledSdkDependencyPins(f.owner, metadata)).rejects.toThrow(
    'shadow-provider',
  );
});

test('every recorded specifier is resolved, and a package that stops exporting one is refused', async () => {
  const f = await fixture({ 'src/index.js': "import 'ky/client'; import 'zod';" });
  await installDependencies(f.root, () => './index.js');
  await expect(
    assertInstalledSdkDependencyPins(f.owner, SdkMetadataSchema.parse(f.identity)),
  ).rejects.toThrow('package-unavailable: ky/client');
});

test('a task-result protocol package is current supply with a real standalone executable', async () => {
  const root = await roots('native-task-result-supply-');
  const destination = path.join(root, 'suite');
  const packed = await writeNativeTaskResultSuite(
    root,
    destination,
    '0.1.0',
    'a'.repeat(40),
  );
  const [entry] = packed.manifest.packages;
  if (!entry) throw new Error('Protocol fixture package unavailable');
  const archivePath = path.join(destination, entry.archive);
  await assertPackedPackageContract({ ...input(archivePath) });
  const extracted = await extractFrozenPackageArchive({
    archivePath,
    expectedSha256: entry.sha256,
  });
  try {
    expect(
      await requireProcess(
        ['bun', '--no-install', path.join(extracted.root, 'lib/entrypoints/update.js')],
        root,
      ),
    ).toBe('task-result protocol fixture');
    expect(
      await requireProcess(
        [
          'bun',
          '--no-install',
          '-e',
          `import {accepts} from ${JSON.stringify(path.join(extracted.root, 'index.js'))}; console.log(JSON.stringify([accepts('short'),accepts('too-long')]));`,
        ],
        root,
      ),
    ).toBe('[true,false]');
  } finally {
    await extracted.scratch.release();
  }
});

test('the updater of a fixture stays executable once packed', async () => {
  const f = await fixture();
  await chmod(path.join(f.owner, 'lib/entrypoints/update.js'), 0o644);
  await f.pack();
  await expect(assertPackedPackageContract(input(f.archive))).rejects.toThrow(
    'must be one executable regular file',
  );
});

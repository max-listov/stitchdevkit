import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CURRENT_PACKAGE_SUPPLY } from '../../src/package-supply-contract.ts';

/** An installed `node_modules/stitchdevkit` of `version` at `boundaryDir`, with the peers it imports. */
export async function writeInstalledSdkBoundary(boundaryDir: string, version: string) {
  const devkitDir = path.join(boundaryDir, 'node_modules/stitchdevkit');
  await mkdir(path.join(devkitDir, 'lib'), { recursive: true });
  await mkdir(path.join(devkitDir, 'bin'), { recursive: true });
  await writeFile(
    path.join(devkitDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'stitchdevkit',
        version,
        type: 'module',
        exports: { '.': './index.js', './release': './release.js' },
        bin: { devkit: './bin/devkit.js' },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        dependencies: { 'sample-sdk-dep': '1.0.0' },
        peerDependencies: { zod: '^4.6.7' },
        entrypoints: { update: './lib/entrypoints/update.js' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(devkitDir, 'index.js'), 'export const ok = true;\n');
  await writeFile(path.join(devkitDir, 'release.js'), 'export const ok = true;\n');
  await writeFile(path.join(devkitDir, 'bin/devkit.js'), 'process.exit(0);\n');
  await writeFile(
    path.join(devkitDir, 'lib/package-imports.json'),
    `${JSON.stringify(
      {
        schema: 'devkit-package-imports/v1',
        imports: { 'sample-sdk-dep': ['sample-sdk-dep'], zod: ['zod'] },
      },
      null,
      2,
    )}\n`,
  );
  const supportDeps: readonly (readonly [string, string])[] = [
    ['sample-sdk-dep', '1.0.0'],
    ['zod', '4.6.7'],
  ];
  for (const [name, pkgVersion] of supportDeps) {
    const dir = path.join(boundaryDir, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'package.json'),
      `${JSON.stringify({ name, version: pkgVersion, type: 'module', exports: { '.': './index.js' } }, null, 2)}\n`,
    );
    await writeFile(path.join(dir, 'index.js'), 'export const ok = true;\n');
  }
}

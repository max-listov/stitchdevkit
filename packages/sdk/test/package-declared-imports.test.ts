import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { declaredPackageImports } from '../src/package-declared-imports.ts';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';

const tempRoot = temporaryRoots();

async function write(root: string, files: Record<string, string>) {
  for (const [relative, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), text);
  }
}

test('an import is declared when its package is a dependency, an optional dependency or a peer', async () => {
  const root = await tempRoot('declared-imports-');
  await write(root, {
    'src/a.js': [
      "import { z } from 'zod';",
      "import { readFile } from 'node:fs/promises';",
      "import { open } from 'fs/promises';",
      "import { Database } from 'bun:sqlite';",
      "import { sleep } from 'bun';",
      "import { local } from './b.js';",
      "export const lazy = () => import('@scope/pkg/deep/path.js');",
    ].join('\n'),
    'types/src/a.d.ts':
      "import type { Shape } from 'shape-types';\nexport type { Shape };",
  });
  const manifest = {
    dependencies: { zod: '4.6.5' },
    optionalDependencies: { '@scope/pkg': '1.0.0' },
    peerDependencies: { 'shape-types': '>=1' },
  };
  // Only the running JavaScript is recorded; a declaration's import is checked, not resolved at run time.
  expect(await declaredPackageImports(root, manifest)).toEqual({
    schema: 'devkit-package-imports/v1',
    imports: { '@scope/pkg': ['@scope/pkg/deep/path.js'], zod: ['zod'] },
  });
  const { 'shape-types': _peer, ...peers } = manifest.peerDependencies;
  await expect(
    declaredPackageImports(root, { ...manifest, peerDependencies: peers }),
  ).rejects.toThrow('devkit-package-undeclared-import: shape-types (types/src/a.d.ts)');
});

test('the packed SDK declares every package it imports, and dropping one declaration is refused', async () => {
  const root = await tempRoot('declared-imports-packed-');
  const artifact = await packDevkitArtifact(path.join(root, 'pack'));
  const extracted = path.join(root, 'extracted');
  await mkdir(extracted);
  await requireProcess(['tar', '-xzf', artifact.archivePath, '-C', extracted], root);
  const packageRoot = path.join(extracted, 'package');
  const manifest = JSON.parse(
    await readFile(path.join(packageRoot, 'package.json'), 'utf8'),
  );
  const inventory = await declaredPackageImports(packageRoot, manifest);
  expect(
    JSON.parse(
      await readFile(path.join(packageRoot, 'lib/package-imports.json'), 'utf8'),
    ),
  ).toEqual(inventory);
  expect(inventory.imports['@modelcontextprotocol/client']).toEqual([
    '@modelcontextprotocol/client',
  ]);
  expect(Object.keys(manifest.dependencies)).toContain('@modelcontextprotocol/client');
  expect(inventory.imports.dotenv).toBeUndefined();
  expect(Object.hasOwn(manifest.dependencies, 'dotenv')).toBe(false);
  expect(Object.hasOwn(metadata.dependencies, 'dotenv')).toBe(false);
  const { '@modelcontextprotocol/client': _mcp, ...rest } = manifest.dependencies;
  await expect(
    declaredPackageImports(packageRoot, { ...manifest, dependencies: rest }),
  ).rejects.toThrow(
    /devkit-package-undeclared-import: @modelcontextprotocol\/client \(release\/src\//,
  );
  expect(metadata.dependencies['@modelcontextprotocol/client']).toMatch(
    /^\d+\.\d+\.\d+$/,
  );
}, 120_000);

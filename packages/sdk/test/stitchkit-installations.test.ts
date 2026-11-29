import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { darwinProgramNativePackaging } from '../src/darwin-native-packaging.ts';
import { stitchkitInstallationsCheck } from '../src/doctor-project-checks.ts';
import {
  describeStitchkitInstallations,
  findStitchkitInstallations,
  programStitchkitImports,
} from '../src/stitchkit-installations.ts';

const tempRoot = temporaryRoots();

async function installation(directory: string, name: string): Promise<void> {
  const root = path.join(directory, 'node_modules', name);
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name,
      version: '0.109.4',
      type: 'module',
      main: 'index.js',
      exports: {
        '.': './index.js',
        './package.json': './package.json',
        './files/packaging': './index.js',
      },
    }),
  );
  await writeFile(path.join(root, 'index.js'), 'export const stitchkit = true;\n');
}

/** A project with its own release boundary, StitchKit in the root and in the boundary, and a shared file. */
async function project(sharedInsideBoundary: boolean) {
  const root = await tempRoot('devkit-stitchkit-graph-');
  const boundary = path.join(root, 'scripts/release');
  await mkdir(path.join(root, 'scripts/lib'), { recursive: true });
  await installation(root, 'stitchkit');
  await installation(boundary, 'stitchkit');
  await installation(boundary, 'stitchdevkit');
  await writeFile(path.join(root, 'package.json'), '{"name":"app","private":true}\n');
  await writeFile(
    path.join(boundary, 'package.json'),
    '{"name":"tool","private":true}\n',
  );
  const shared = sharedInsideBoundary
    ? path.join(boundary, 'command.ts')
    : path.join(root, 'scripts/lib/command.ts');
  await writeFile(shared, "import 'stitchkit';\nexport const run = 1;\n");
  await writeFile(
    path.join(boundary, 'runner.ts'),
    `import { run } from '${sharedInsideBoundary ? './command.ts' : '../lib/command.ts'}';\nvoid run;\n`,
  );
  return { root, boundary, entrypoint: path.join(boundary, 'runner.ts') };
}

test('explicit foreign installations are named with the first import that reaches each', async () => {
  const { root, boundary, entrypoint } = await project(false);
  await writeFile(
    path.join(root, 'scripts/lib/command.ts'),
    `import ${JSON.stringify(path.join(root, 'node_modules/stitchkit/index.js'))};\n`,
  );
  const installations = findStitchkitInstallations({
    entrypoint,
    devkitRoot: path.join(boundary, 'node_modules/stitchdevkit'),
  });
  expect(installations.map((entry) => entry.root).sort()).toEqual(
    [
      path.join(boundary, 'node_modules/stitchkit'),
      path.join(root, 'node_modules/stitchkit'),
    ].sort(),
  );
  const root_ = installations.find(
    (entry) => entry.root === path.join(root, 'node_modules/stitchkit'),
  );
  expect(root_?.chain).toEqual(['runner.ts:1', '../lib/command.ts:1']);

  const check = await stitchkitInstallationsCheck(root);
  expect(check).toMatchObject({ id: 'stitchkit-installations', status: 'failed' });
  expect(check?.detail).toContain('../lib/command.ts:1');
  expect(check?.detail).toContain('explicit paths');
});

test('bare shared imports outside the boundary use the program provider', async () => {
  const { root, boundary, entrypoint } = await project(false);
  const installations = findStitchkitInstallations({
    entrypoint,
    devkitRoot: path.join(boundary, 'node_modules/stitchdevkit'),
  });
  expect(installations).toHaveLength(1);
  expect(describeStitchkitInstallations(installations)).toBeNull();
  expect(await stitchkitInstallationsCheck(root)).toMatchObject({ status: 'passed' });
});

test('a project with no release program is not judged', async () => {
  const root = await tempRoot('devkit-stitchkit-none-');
  expect(await stitchkitInstallationsCheck(root)).toBeNull();
});

async function writePackagingStitchkit(
  directory: string,
  version: string,
  pluginName: string,
): Promise<string> {
  const root = path.join(directory, 'node_modules/stitchkit');
  await mkdir(path.join(root, 'files'), { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'stitchkit',
      version,
      type: 'module',
      main: 'index.js',
      exports: {
        '.': './index.js',
        './package.json': './package.json',
        './files/packaging': { import: './files/packaging.js' },
      },
    }),
  );
  await writeFile(path.join(root, 'index.js'), `export const version = '${version}';\n`);
  await writeFile(
    path.join(root, 'files/packaging.js'),
    `export function createNativePackaging(options) { return { state: 'ready', plugin: { name: '${pluginName}', setup() {} }, assets: [], options }; }\n`,
  );
  return root;
}

test('monorepo without root stitchkit resolves the unique workspace stitchkit consistently in doctor and darwinProgramNativePackaging', async () => {
  const root = await tempRoot('devkit-stitchkit-workspace-');
  const sharedDir = path.join(root, 'packages/shared');
  const runnerDir = path.join(root, 'scripts/release');
  await mkdir(path.join(sharedDir, 'src'), { recursive: true });
  await mkdir(runnerDir, { recursive: true });
  await mkdir(path.join(root, 'node_modules/@acme'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"name":"mono","private":true}\n');
  await writeFile(
    path.join(sharedDir, 'package.json'),
    JSON.stringify({ name: '@acme/shared', type: 'module', main: 'src/index.ts' }),
  );
  await writeFile(
    path.join(sharedDir, 'src/index.ts'),
    "import 'stitchkit';\nexport const shared = true;\n",
  );
  await symlink(sharedDir, path.join(root, 'node_modules/@acme/shared'), 'dir');

  const workspaceStitchkit = await writePackagingStitchkit(
    sharedDir,
    '0.134.0',
    'workspace-stitchkit-0.134',
  );
  const devkitDir = path.join(root, 'node_modules/stitchdevkit');
  await mkdir(devkitDir, { recursive: true });
  await writeFile(
    path.join(devkitDir, 'package.json'),
    '{"name":"stitchdevkit","version":"0.294.0"}\n',
  );
  await writePackagingStitchkit(devkitDir, '0.133.0', 'devkit-stitchkit-0.133');

  const entrypoint = path.join(runnerDir, 'runner.ts');
  await writeFile(entrypoint, "import { shared } from '@acme/shared';\nvoid shared;\n");

  const installations = findStitchkitInstallations({ entrypoint, devkitRoot: devkitDir });
  expect(installations.map((entry) => entry.root)).toEqual([workspaceStitchkit]);
  expect(await stitchkitInstallationsCheck(root)).toMatchObject({ status: 'passed' });

  const native = darwinProgramNativePackaging({
    entrypoint,
    entryPath: 'release-runner.js',
    directory: 'runtime-assets',
  });
  expect(native.plugin.name).toBe('workspace-stitchkit-0.134');
});

test('monorepo without root stitchkit refuses when workspace packages reach two different stitchkit installations', async () => {
  const root = await tempRoot('devkit-stitchkit-workspace-split-');
  const pkgA = path.join(root, 'packages/a');
  const pkgB = path.join(root, 'packages/b');
  const runnerDir = path.join(root, 'scripts/release');
  await mkdir(path.join(pkgA, 'src'), { recursive: true });
  await mkdir(path.join(pkgB, 'src'), { recursive: true });
  await mkdir(runnerDir, { recursive: true });
  await mkdir(path.join(root, 'node_modules/@acme'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"name":"mono","private":true}\n');
  const packages: readonly [string, string][] = [
    [pkgA, '@acme/a'],
    [pkgB, '@acme/b'],
  ];
  for (const [dir, name] of packages) {
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name, type: 'module', main: 'src/index.ts' }),
    );
    await writeFile(
      path.join(dir, 'src/index.ts'),
      "import 'stitchkit';\nexport const ok = 1;\n",
    );
  }
  await symlink(pkgA, path.join(root, 'node_modules/@acme/a'), 'dir');
  await symlink(pkgB, path.join(root, 'node_modules/@acme/b'), 'dir');
  const skA = await writePackagingStitchkit(pkgA, '0.133.0', 'a-stitchkit');
  const skB = await writePackagingStitchkit(pkgB, '0.134.0', 'b-stitchkit');

  const entrypoint = path.join(runnerDir, 'runner.ts');
  await writeFile(entrypoint, "import '@acme/a';\nimport '@acme/b';\n");

  const installations = findStitchkitInstallations({ entrypoint });
  expect(installations.map((entry) => entry.root).sort()).toEqual([skA, skB].sort());
  const check = await stitchkitInstallationsCheck(root);
  expect(check).toMatchObject({ id: 'stitchkit-installations', status: 'failed' });
  expect(check?.detail).toContain('Align workspace StitchKit versions');
});

test('shebang in runner.ts does not blind workspace StitchKit discovery, and explicit foreign paths are never promoted', async () => {
  const root = await tempRoot('devkit-stitchkit-shebang-');
  const sharedDir = path.join(root, 'packages/shared');
  const runnerDir = path.join(root, 'scripts/release');
  await mkdir(path.join(sharedDir, 'src'), { recursive: true });
  await mkdir(runnerDir, { recursive: true });
  await mkdir(path.join(root, 'node_modules/@acme'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"name":"mono","private":true}\n');
  await writeFile(
    path.join(sharedDir, 'package.json'),
    JSON.stringify({ name: '@acme/shared', type: 'module', main: 'src/index.ts' }),
  );
  await writeFile(
    path.join(sharedDir, 'src/index.ts'),
    "import 'stitchkit';\nexport const ok = 1;\n",
  );
  await symlink(sharedDir, path.join(root, 'node_modules/@acme/shared'), 'dir');
  await writePackagingStitchkit(sharedDir, '0.134.0', 'shebang-workspace');

  const runnerWithShebang = path.join(runnerDir, 'runner.ts');
  await writeFile(
    runnerWithShebang,
    "#!/usr/bin/env bun\nimport { ok } from '@acme/shared';\nvoid ok;\n",
  );
  const resolved = programStitchkitImports(runnerWithShebang);
  expect(resolved).not.toBeNull();

  /* Explicit foreign path without root stitchkit must NOT be promoted to program provider. */
  const foreignRoot = await tempRoot('devkit-stitchkit-foreign-');
  const foreignSk = await writePackagingStitchkit(foreignRoot, '0.134.0', 'foreign');
  const explicitEntry = path.join(runnerDir, 'explicit.ts');
  await writeFile(
    explicitEntry,
    `import ${JSON.stringify(path.join(foreignSk, 'index.js'))};\n`,
  );
  expect(programStitchkitImports(explicitEntry)).toBeNull();
});

test('isolated .bun symlink layout resolves devkit sibling stitchkit so doctor refuses an older workspace copy without packaging', async () => {
  const root = await tempRoot('devkit-stitchkit-bun-isolated-');
  const sharedDir = path.join(root, 'packages/shared');
  const runnerDir = path.join(root, 'scripts/release');
  const bunDevkitParent = path.join(
    root,
    'node_modules/.bun/stitchdevkit@0.294.0+abc123/node_modules',
  );
  const bunDevkitDir = path.join(bunDevkitParent, 'stitchdevkit');
  await mkdir(path.join(sharedDir, 'src'), { recursive: true });
  await mkdir(runnerDir, { recursive: true });
  await mkdir(bunDevkitDir, { recursive: true });
  await mkdir(path.join(root, 'node_modules/@acme'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"name":"mono","private":true}\n');
  await writeFile(
    path.join(bunDevkitDir, 'package.json'),
    '{"name":"stitchdevkit","version":"0.294.0"}\n',
  );
  /* DevKit's own stitchkit sits as a sibling inside .bun/.../node_modules/stitchkit. */
  const devkitSiblingStitchkit = await writePackagingStitchkit(
    path.dirname(bunDevkitParent),
    '0.134.0',
    'devkit-sibling',
  );
  await symlink(bunDevkitDir, path.join(root, 'node_modules/stitchdevkit'), 'dir');

  /* Workspace has an old stitchkit without ./files/packaging, so fallback provider stays null. */
  const oldSk = path.join(sharedDir, 'node_modules/stitchkit');
  await mkdir(oldSk, { recursive: true });
  await writeFile(
    path.join(oldSk, 'package.json'),
    JSON.stringify({
      name: 'stitchkit',
      version: '0.94.1',
      type: 'module',
      main: 'index.js',
      exports: { '.': './index.js', './package.json': './package.json' },
    }),
  );
  await writeFile(path.join(oldSk, 'index.js'), 'export const old = true;\n');
  await writeFile(
    path.join(sharedDir, 'package.json'),
    JSON.stringify({ name: '@acme/shared', type: 'module', main: 'src/index.ts' }),
  );
  await writeFile(
    path.join(sharedDir, 'src/index.ts'),
    "import 'stitchkit';\nexport const v = 1;\n",
  );
  await symlink(sharedDir, path.join(root, 'node_modules/@acme/shared'), 'dir');

  const entrypoint = path.join(runnerDir, 'runner.ts');
  await writeFile(entrypoint, "import { v } from '@acme/shared';\nvoid v;\n");

  const installations = findStitchkitInstallations({
    entrypoint,
    devkitRoot: path.join(root, 'node_modules/stitchdevkit'),
  });
  expect(installations.map((entry) => entry.root).sort()).toEqual(
    [devkitSiblingStitchkit, oldSk].sort(),
  );
  const check = await stitchkitInstallationsCheck(root);
  expect(check).toMatchObject({ id: 'stitchkit-installations', status: 'failed' });
});

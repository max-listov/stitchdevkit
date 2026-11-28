import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { stitchkitInstallationsCheck } from '../src/doctor-project-checks.ts';
import {
  describeStitchkitInstallations,
  findStitchkitInstallations,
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

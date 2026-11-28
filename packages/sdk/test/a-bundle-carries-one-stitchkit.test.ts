import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { programStitchkitProvider } from '../src/program-stitchkit.ts';

const tempRoot = temporaryRoots();

/*
 * A project that bundles a program importing this package beside its own StitchKit gets one
 * StitchKit in the bundle — its own — and the package's bare imports resolve from the entrypoint
 * too. Unbundled, the package keeps the exact StitchKit its tools were proven on.
 */
async function installStitchkit(directory: string, marker: string): Promise<void> {
  const installed = path.join(directory, 'node_modules/stitchkit');
  await mkdir(path.join(installed, 'files'), { recursive: true });
  await writeFile(
    path.join(installed, 'package.json'),
    JSON.stringify({
      name: 'stitchkit',
      version: '0.140.0',
      exports: {
        './package.json': './package.json',
        './files/packaging': { import: './files/packaging.js' },
        './marker': { import: './marker.js' },
      },
    }),
  );
  await writeFile(path.join(installed, 'files/packaging.js'), 'export {};\n');
  await writeFile(
    path.join(installed, 'marker.js'),
    `export const marker = '${marker}';\n`,
  );
}

/*
 * A program and, beside it, a package with a StitchKit of its own: the layout of an application
 * that installs this package, whose modules import StitchKit by name from their own installation.
 */
async function programBesidePackage() {
  const root = await tempRoot('bundle-one-stitchkit-');
  const entrypoint = path.join(root, 'app/src/main.ts');
  const sdkModule = path.join(root, 'sdk/module.ts');
  await mkdir(path.dirname(entrypoint), { recursive: true });
  await mkdir(path.dirname(sdkModule), { recursive: true });
  await installStitchkit(path.join(root, 'app'), 'program-copy');
  await installStitchkit(path.join(root, 'sdk'), 'package-copy');
  await writeFile(
    sdkModule,
    "import { marker } from 'stitchkit/marker';\nexport const sdkSees = marker;\n",
  );
  await writeFile(
    entrypoint,
    `import { marker } from 'stitchkit/marker';\nimport { sdkSees } from ${JSON.stringify(sdkModule)};\nconsole.log(marker, sdkSees);\n`,
  );
  return { entrypoint };
}

async function bundled(entrypoint: string, plugins: Bun.BunPlugin[]): Promise<string> {
  const built = await Bun.build({ entrypoints: [entrypoint], target: 'bun', plugins });
  expect(built.success).toBe(true);
  return (await built.outputs[0]?.text()) ?? '';
}

test('every bare StitchKit import of the bundle, the package’s included, comes from the program’s installation', async () => {
  const { entrypoint } = await programBesidePackage();
  /* Without it the bundle carries both copies: the program's and the package's. */
  const unguided = await bundled(entrypoint, []);
  expect(unguided).toContain('program-copy');
  expect(unguided).toContain('package-copy');
  const guided = await bundled(entrypoint, [programStitchkitProvider(entrypoint)]);
  expect(guided).toContain('program-copy');
  expect(guided).not.toContain('package-copy');
});

test('a program with no StitchKit of its own is built exactly as without the plugin', async () => {
  const root = await tempRoot('bundle-no-stitchkit-');
  const entrypoint = path.join(root, 'main.ts');
  await writeFile(entrypoint, "console.log('no stitchkit here');\n");
  expect(await bundled(entrypoint, [programStitchkitProvider(entrypoint)])).toBe(
    await bundled(entrypoint, []),
  );
});

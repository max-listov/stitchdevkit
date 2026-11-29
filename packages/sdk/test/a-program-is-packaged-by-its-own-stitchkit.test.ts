import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { failedReleaseResult } from '../release/src/release/result.ts';
import { buildRuntimeProgram } from '../release/src/runtime/artifact.ts';
import { ReleaseInvocationFailure } from '../release/src/transports/invocation-failure.ts';
import { darwinProgramNativePackaging } from '../src/darwin-native-packaging.ts';

const tempRoot = temporaryRoots();

/*
 * A packaging plugin intercepts the loader of the StitchKit it came from. A program built with
 * DevKit's plugin while it imports another copy ships its own loader unpackaged and reports its
 * process-owner backend unavailable on macOS, from a build that succeeded. The plugin comes from
 * the StitchKit that resolves from the program's entrypoint.
 */
async function program(stitchkit: { version: string; packaging: string | null } | null) {
  const root = await tempRoot('program-packaging-');
  const entrypoint = path.join(root, 'src/main.ts');
  await mkdir(path.dirname(entrypoint), { recursive: true });
  await writeFile(entrypoint, 'export {};\n');
  if (stitchkit !== null) {
    const installed = path.join(root, 'node_modules/stitchkit');
    await mkdir(path.join(installed, 'files'), { recursive: true });
    await writeFile(
      path.join(installed, 'package.json'),
      JSON.stringify({
        name: 'stitchkit',
        version: stitchkit.version,
        exports: {
          './package.json': './package.json',
          ...(stitchkit.packaging === null
            ? {}
            : { './files/packaging': { import: './files/packaging.js' } }),
        },
      }),
    );
    if (stitchkit.packaging !== null)
      await writeFile(path.join(installed, 'files/packaging.js'), stitchkit.packaging);
  }
  return { entrypoint, entryPath: 'main.js', directory: 'runtime-assets' };
}

const READY = `export function createNativePackaging(options) {
  return { state: 'ready', plugin: { name: 'program-copy-plugin', setup() {} }, assets: [], options };
}`;

test('the plugin comes from the StitchKit the program imports, not from DevKit’s copy', async () => {
  const native = darwinProgramNativePackaging(
    await program({ version: '0.99.0', packaging: READY }),
  );
  expect(native?.plugin.name).toBe('program-copy-plugin');
});

test('an entrypoint that resolves no StitchKit by name is packaged by DevKit’s copy', async () => {
  const native = darwinProgramNativePackaging(await program(null));
  expect(native.assets.map((asset) => asset.outputPath).sort()).toEqual(
    native.assets
      .map(
        (asset) =>
          `runtime-assets/darwin-${asset.architecture}-${asset.sha256.slice(0, 16)}.node`,
      )
      .sort(),
  );
});

test('a StitchKit older than its packaging entrypoint has no loader to package and is built as before', async () => {
  const native = darwinProgramNativePackaging(
    await program({ version: '0.94.1', packaging: null }),
  );
  expect(native.assets).toHaveLength(2);
});

test('a StitchKit that has a packaging entrypoint and cannot package is refused by name and version', async () => {
  const withoutFactory = await program({ version: '0.81.0', packaging: 'export {};' });
  expect(() => darwinProgramNativePackaging(withoutFactory)).toThrow('StitchKit 0.81.0');
  const otherOptions = await program({
    version: '0.82.0',
    packaging: 'export function createNativePackaging() { throw new Error("options"); }',
  });
  expect(() => darwinProgramNativePackaging(otherOptions)).toThrow(
    'runtime-program-native-packaging-unavailable: StitchKit 0.82.0 resolved from',
  );
});

test('a StitchKit that writes the [hash] template literally is refused by name and version', async () => {
  // StitchKit before 0.105.1 accepted `[hash]` as text and named its addons with it.
  const literal = await program({
    version: '0.105.0',
    packaging: `export function createNativePackaging(options) {
  return { state: 'ready', plugin: { name: 'literal', setup() {} },
    assets: Object.entries(options.assetPath).map(([architecture, outputPath]) => ({ architecture, outputPath, bytes: new Uint8Array([1]) })) };
}`,
  });
  expect(() => darwinProgramNativePackaging(literal)).toThrow(
    'runtime-program-native-packaging-unavailable: StitchKit 0.105.0 resolved from',
  );
  const cause = (() => {
    try {
      darwinProgramNativePackaging(literal);
    } catch (error) {
      return error instanceof Error ? error.cause : undefined;
    }
  })();
  expect(String(cause)).toContain('darwin-native-packaging-unnamed');
});

test('an SDK import missing from the selected program provider refuses without using the SDK pin', async () => {
  const input = await program({ version: '0.99.0', packaging: READY });
  // This module normally resolves the SDK's real files export. The selected toy
  // provider exposes packaging only, so a silent fallback would make it build.
  const sdkModule = path.resolve(
    import.meta.dir,
    '../release/test/fixtures/launcher-stitchkit-module.ts',
  );
  await writeFile(
    input.entrypoint,
    `import {launcherBoundaryFactory} from ${JSON.stringify(sdkModule)}; console.log(launcherBoundaryFactory());`,
  );
  const root = path.join(path.dirname(input.entrypoint), 'output');
  const refusal = await buildRuntimeProgram({
    entrypoint: input.entrypoint,
    root,
    entry: 'main.js',
  }).catch((error: unknown) => error);
  const reasons =
    refusal instanceof AggregateError
      ? refusal.errors.map(String).join('\n')
      : String(refusal);
  expect(reasons).toContain('stitchkit/files');
  expect(await Bun.file(path.join(root, 'main.js')).exists()).toBe(false);
});

test('buildRuntimeProgram surfaces concrete nested failure text in AggregateError message instead of bare Bundle failed', async () => {
  const root = await tempRoot('program-bundle-detail-');
  const entrypoint = path.join(root, 'src/main.ts');
  await mkdir(path.dirname(entrypoint), { recursive: true });
  await writeFile(
    entrypoint,
    "import { missing } from './does-not-exist.ts';\nconsole.log(missing);\n",
  );
  const error = await buildRuntimeProgram({
    entrypoint,
    entry: 'main.js',
    root: path.join(root, 'out'),
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(AggregateError);
  expect(error instanceof Error ? error.message : String(error)).toContain(
    'does-not-exist.ts',
  );

  /* Deploy error wrappers preserve the bundle AggregateError reason in detail output. */
  const invocation = new ReleaseInvocationFailure('launcher-not-invoked', error);
  expect(invocation.message).toContain('does-not-exist.ts');
  const result = failedReleaseResult({
    command: 'deploy',
    sha: '0'.repeat(40),
    transport: 'direct',
    startedAt: new Date(),
    error,
  });
  expect(result.failure?.detail).toContain('does-not-exist.ts');
});

import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

const LIGHTWEIGHT_ENTRYPOINTS: readonly string[] = [
  'release/src/host-apps/paths.ts',
  'release/src/read-only.ts',
  'src/fs-entry.ts',
  'src/primitives.ts',
];

const BROWSER_CONTRACT_ENTRYPOINTS: readonly string[] = [
  'release/src/release-contracts.ts',
];

const EntrypointBuildSchema = z.array(
  z.object({
    relative: z.string(),
    inputs: z.array(z.string()),
    specifiers: z.array(z.string()),
  }),
);

test('read-only and path entrypoints never pull src/index or stitchkit into a bundle', async () => {
  /* Build in a bounded subprocess so Bun.build never runs inside a test worker under coverage. */
  const probe = `
    import path from 'node:path';
    const root = process.argv[1];
    const entrypoints = JSON.parse(process.argv[2]);
    const results = [];
    for (const relative of entrypoints) {
      const built = await Bun.build({
        entrypoints: [path.join(root, relative)],
        target: 'bun',
        metafile: true,
      });
      if (!built.success) {
        throw new Error(relative + ': ' + built.logs.map((log) => log.message).join(' | '));
      }
      const inputs = Object.keys(built.metafile?.inputs ?? {});
      const specifiers = Object.values(built.metafile?.inputs ?? {}).flatMap((entry) =>
        entry.imports.flatMap((item) =>
          item.original ? [item.path, item.original] : [item.path],
        ),
      );
      results.push({ relative, inputs, specifiers });
    }
    console.log(JSON.stringify(results));
  `;
  const raw = await requireProcess(
    [
      process.execPath,
      '-e',
      probe,
      PACKAGE_ROOT,
      JSON.stringify([...LIGHTWEIGHT_ENTRYPOINTS, ...BROWSER_CONTRACT_ENTRYPOINTS]),
    ],
    PACKAGE_ROOT,
  );
  const results = EntrypointBuildSchema.parse(JSON.parse(raw));
  expect(results).toHaveLength(
    LIGHTWEIGHT_ENTRYPOINTS.length + BROWSER_CONTRACT_ENTRYPOINTS.length,
  );
  const browserContractSet = new Set(BROWSER_CONTRACT_ENTRYPOINTS);
  for (const { relative, inputs, specifiers } of results) {
    if (browserContractSet.has(relative)) {
      const forbiddenInputs = inputs.filter(
        (file) =>
          file.endsWith('packages/sdk/src/index.ts') ||
          file.includes('darwin-native.cjs') ||
          (/(?:^|\/)stitchkit(?:\/|@)/.test(file) &&
            /\/(?:process|files|cli|server|application|service-host)(?:\/|\.)/.test(
              file,
            )),
      );
      expect(forbiddenInputs).toEqual([]);
      const forbiddenSpecifiers = specifiers.filter(
        (specifier) =>
          specifier === 'stitchkit' ||
          (specifier.startsWith('stitchkit/') && specifier !== 'stitchkit/primitives'),
      );
      expect(forbiddenSpecifiers).toEqual([]);
      continue;
    }
    const forbiddenInputs = inputs.filter(
      (file) =>
        file.endsWith('packages/sdk/src/index.ts') ||
        /(?:^|\/)stitchkit(?:\/|@)/.test(file) ||
        file.includes('darwin-native.cjs'),
    );
    expect(forbiddenInputs).toEqual([]);
    const forbiddenSpecifiers = specifiers.filter(
      (specifier) => specifier === 'stitchkit' || specifier.startsWith('stitchkit/'),
    );
    expect(forbiddenSpecifiers).toEqual([]);
  }
});

test('a consumer bundle on another stitchkit minor with read-only/local keeps one native packaging and owner-loss guard', async () => {
  const root = await tempRoot('devkit-read-only-stitchkit-isolation-');
  const archives = path.join(root, 'archives');
  const packed = await packDevkitArtifact(archives, 'prepared');
  const devkitStitchkit = metadata.dependencies.stitchkit;
  const consumerStitchkit = devkitStitchkit === '0.127.0' ? '0.126.0' : '0.127.0';

  const consumer = path.join(root, 'consumer');
  await mkdir(consumer, { recursive: true });
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify(
      {
        name: 'read-only-consumer',
        private: true,
        type: 'module',
        dependencies: {
          stitchdevkit: `file:${packed.archivePath}`,
          stitchkit: consumerStitchkit,
        },
      },
      null,
      2,
    ),
  );
  await requireProcess(
    ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
    consumer,
  );

  const entry = path.join(consumer, 'entry.ts');
  await writeFile(
    entry,
    [
      "import assert from 'node:assert/strict';",
      "import { mkdirExactMode } from 'stitchdevkit/fs';",
      "import { createNodeReadOnlyClient } from 'stitchdevkit/release/read-only';",
      "import { readCompatibleResidentNodeResponse } from 'stitchdevkit/release/read-only';",
      "import { createLocalResidentNodeReadDelivery } from 'stitchdevkit/release/read-only';",
      "import { runNativeCommand } from 'stitchkit/process';",
      "import { bootstrapNativeCommandOwnerLoss } from 'stitchkit/process/owner-loss';",
      '',
      'if (!bootstrapNativeCommandOwnerLoss()) {',
      '  const delivery = createLocalResidentNodeReadDelivery();',
      "  assert.equal(typeof delivery, 'function');",
      "  assert.equal(typeof createNodeReadOnlyClient, 'function');",
      "  assert.equal(typeof readCompatibleResidentNodeResponse, 'function');",
      "  assert.equal(typeof mkdirExactMode, 'function');",
      '',
      '  const outcome = await runNativeCommand({',
      '    executable: process.execPath,',
      "    args: ['-e', 'console.log(\"owner-loss-ok\")'],",
      '    cwd: process.cwd(),',
      "    envPolicy: 'ambient',",
      '    capture: true,',
      "    ownerLoss: 'terminate',",
      '    timeoutMs: 10_000,',
      '    maxOutputBytes: 65_536,',
      '  });',
      '  assert.equal(outcome.exitCode, 0);',
      "  assert.equal(new TextDecoder().decode(outcome.stdout).trim(), 'owner-loss-ok');",
      "  console.log('read-only-consumer-verified');",
      '}',
      '',
    ].join('\n'),
  );

  const outDir = path.join(consumer, 'dist');
  const buildScript = path.join(consumer, 'build.ts');
  await writeFile(
    buildScript,
    [
      "import assert from 'node:assert/strict';",
      "import { readFile } from 'node:fs/promises';",
      "import path from 'node:path';",
      "import { createNativePackaging } from 'stitchkit/files/packaging';",
      '',
      `const outDir = ${JSON.stringify(outDir)};`,
      'const packaging = createNativePackaging({',
      "  platform: 'darwin',",
      "  architecture: ['arm64', 'x64'],",
      "  delivery: 'companion',",
      "  entryPath: 'bundle.js',",
      '  assetPath: {',
      "    arm64: 'native/darwin-arm64-[hash].node',",
      "    x64: 'native/darwin-x64-[hash].node',",
      '  },',
      '});',
      "assert.equal(packaging.state, 'ready');",
      'const built = await Bun.build({',
      `  entrypoints: [${JSON.stringify(entry)}],`,
      '  outdir: outDir,',
      "  naming: { entry: 'bundle.js' },",
      "  target: 'bun',",
      '  metafile: true,',
      '  plugins: [packaging.plugin],',
      '});',
      "assert.equal(built.success, true, built.logs.map((log) => log.message).join(' | '));",
      'const inputs = Object.keys(built.metafile?.inputs ?? {});',
      "const devkitStitchkitInputs = inputs.filter((file) => file.includes('stitchdevkit') && file.includes('stitchkit'));",
      'assert.deepEqual(devkitStitchkitInputs, []);',
      "const code = await readFile(path.join(outDir, 'bundle.js'), 'utf8');",
      'const guardMatches = code.match(/--stitchkit-owner-loss-guard-v1/g) ?? [];',
      'assert.equal(guardMatches.length, 1, "expected 1 owner-loss guard flag, got " + guardMatches.length);',
      "console.log('bundle-metafile-verified');",
      '',
    ].join('\n'),
  );

  const built = await requireProcess(['bun', '--no-install', buildScript], consumer);
  expect(built).toContain('bundle-metafile-verified');

  const ran = await requireProcess(
    ['bun', '--no-install', path.join(outDir, 'bundle.js')],
    consumer,
  );
  expect(ran).toContain('read-only-consumer-verified');
}, 120_000);

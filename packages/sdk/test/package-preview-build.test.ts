import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { TAR_EXECUTABLE } from '../src/command.ts';
import { previewPackage } from '../src/package-preview-add.ts';
import {
  extractDeclaredBuiltOutputs,
  inspectPreviewPackageBuildSpec,
} from '../src/package-preview-build.ts';

const tempRoot = temporaryRoots();
const SOURCE = { commit: 'b'.repeat(40), dirty: true };
const noInstall = async () => {};

async function makeConsumer(pkgName: string): Promise<string> {
  const root = await tempRoot('preview-build-consumer-');
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'sample-consumer',
        private: true,
        dependencies: { [pkgName]: '0.1.0' },
      },
      null,
      2,
    )}\n`,
  );
  return root;
}

async function readArchiveEntry(archivePath: string, entry: string): Promise<string> {
  const result = await runProcess(
    [TAR_EXECUTABLE, '-xzOf', archivePath, entry],
    path.dirname(archivePath),
  );
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
}

describe('preview add build and freshness guard', () => {
  test('rebuilds a package with scripts.build (no prepack) before packing so stale dist never ships', async () => {
    const pkgName = 'sample-ui-kit';
    const consumerRoot = await makeConsumer(pkgName);
    const pkgRoot = await tempRoot('preview-build-ui-');
    await mkdir(path.join(pkgRoot, 'src/document'), { recursive: true });
    await mkdir(path.join(pkgRoot, 'dist'), { recursive: true });
    await mkdir(path.join(pkgRoot, 'scripts'), { recursive: true });

    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.2.0',
          type: 'module',
          exports: {
            '.': {
              source: './src/index.ts',
              bun: './src/index.ts',
              types: './dist/index.d.ts',
              import: './dist/index.js',
            },
          },
          files: ['dist', 'src'],
          scripts: {
            build: 'bun scripts/build.ts',
            /* A release-only pack script that refuses dirty trees must not be invoked for previews. */
            pack: 'bun -e "process.exit(1)"',
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(pkgRoot, 'scripts/build.ts'),
      [
        "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "const src = readFileSync('src/document/DataBlocks.ts', 'utf8');",
        "mkdirSync('dist', { recursive: true });",
        "writeFileSync('dist/index.js', src);",
        "writeFileSync('dist/index.d.ts', 'export declare const props: string[];\\n');",
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(pkgRoot, 'src/index.ts'),
      "export * from './document/DataBlocks.ts';\n",
    );
    /* Pre-existing stale dist built before the latest src edit. */
    await writeFile(
      path.join(pkgRoot, 'dist/index.js'),
      "export const props = ['compact'];\n",
    );
    await writeFile(
      path.join(pkgRoot, 'dist/index.d.ts'),
      'export declare const props: string[];\n',
    );
    /* Edit src without running bun run build manually. */
    await writeFile(
      path.join(pkgRoot, 'src/document/DataBlocks.ts'),
      "export const props = ['compact', 'multiline'];\n",
    );

    const added = await previewPackage({
      consumerRoot,
      source: pkgRoot,
      confirm: true,
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(added.status).toBe('previewed');
    const archiveAbs = path.join(consumerRoot, added.receipt.archive);
    expect(
      await readArchiveEntry(archiveAbs, 'package/src/document/DataBlocks.ts'),
    ).toContain('multiline');
    expect(await readArchiveEntry(archiveAbs, 'package/dist/index.js')).toContain(
      'multiline',
    );
  });

  test('runs bun run build when prepare only installs git hooks, while leaving prepack and direct-build prepare untouched', async () => {
    expect(
      inspectPreviewPackageBuildSpec({
        scripts: { prepack: 'bun run build', build: 'bun scripts/build.ts' },
      }).plan,
    ).toBe('prepack');
    expect(
      inspectPreviewPackageBuildSpec({
        scripts: { prepare: 'bun run build', build: 'bun scripts/build.ts' },
      }).plan,
    ).toBe('prepare-build');
    expect(
      inspectPreviewPackageBuildSpec({
        scripts: {
          prepare: 'git config core.hooksPath .githooks || true',
          build: 'bun scripts/build.ts',
        },
      }).plan,
    ).toBe('run-build');

    /* prepack runs once via bun pm pack and does not trigger an extra standalone bun run build. */
    const pkgName = 'sample-prepack-kit';
    const consumerRoot = await makeConsumer(pkgName);
    const pkgRoot = await tempRoot('preview-build-prepack-');
    await mkdir(path.join(pkgRoot, 'src'), { recursive: true });
    await mkdir(path.join(pkgRoot, 'scripts'), { recursive: true });
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.1.0',
          exports: { '.': './dist/index.js' },
          files: ['dist'],
          scripts: {
            prepack: 'bun scripts/prepack.ts',
            build: 'bun scripts/build-fail-if-called.ts',
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(pkgRoot, 'src/index.ts'),
      'export const builtBy = "prepack";\n',
    );
    await writeFile(
      path.join(pkgRoot, 'scripts/prepack.ts'),
      [
        "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "appendFileSync('runs.log', 'prepack\\n');",
        "mkdirSync('dist', { recursive: true });",
        "writeFileSync('dist/index.js', readFileSync('src/index.ts', 'utf8'));",
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(pkgRoot, 'scripts/build-fail-if-called.ts'),
      "throw new Error('standalone build must not run when prepack is declared');\n",
    );

    const added = await previewPackage({
      consumerRoot,
      source: pkgRoot,
      confirm: true,
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(await readFile(path.join(pkgRoot, 'runs.log'), 'utf8')).toBe('prepack\n');
    expect(
      await readArchiveEntry(
        path.join(consumerRoot, added.receipt.archive),
        'package/dist/index.js',
      ),
    ).toContain('prepack');
  });

  test('allows prepack with postpack cleanup without falsely flagging missing dist', async () => {
    const pkgName = 'sample-postpack-cleanup';
    const consumerRoot = await makeConsumer(pkgName);
    const pkgRoot = await tempRoot('preview-build-postpack-');
    await mkdir(path.join(pkgRoot, 'src'), { recursive: true });
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.1.0',
          exports: { '.': './dist/index.js' },
          files: ['dist'],
          scripts: {
            prepack:
              "bun -e \"const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.js','export const v = 42;\\n')\"",
            postpack:
              "bun -e \"require('node:fs').rmSync('dist',{recursive:true,force:true})\"",
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(path.join(pkgRoot, 'src/index.ts'), 'export const v = 42;\n');

    const added = await previewPackage({
      consumerRoot,
      source: pkgRoot,
      confirm: true,
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(
      await readArchiveEntry(
        path.join(consumerRoot, added.receipt.archive),
        'package/dist/index.js',
      ),
    ).toContain('42');
  });

  test('refuses stale dist with package-preview-stale-build when no prepack or build script exists, while ignoring newer test files', async () => {
    const pkgName = 'sample-no-build-script';
    const consumerRoot = await makeConsumer(pkgName);
    const pkgRoot = await tempRoot('preview-build-stale-');
    await mkdir(path.join(pkgRoot, 'src'), { recursive: true });
    await mkdir(path.join(pkgRoot, 'dist'), { recursive: true });
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.3.0',
          exports: { '.': { import: './dist/index.js' } },
          files: ['dist', 'src'],
          scripts: { 'build:dist': 'bun scripts/build-dist.ts' },
        },
        null,
        2,
      )}\n`,
    );
    const srcFile = path.join(pkgRoot, 'src/index.ts');
    const distFile = path.join(pkgRoot, 'dist/index.js');
    await writeFile(srcFile, 'export const version = 2;\n');
    await writeFile(distFile, 'export const version = 1;\n');
    const older = new Date(Date.now() - 120_000);
    const newer = new Date(Date.now() - 10_000);
    await utimes(distFile, older, older);
    await utimes(srcFile, newer, newer);

    await expect(
      previewPackage({
        consumerRoot,
        source: pkgRoot,
        confirm: true,
        treeSource: SOURCE,
        install: noInstall,
      }),
    ).rejects.toThrow(
      /package-preview-stale-build:.*dist\/.*src\/index\.ts.*bun run build:dist/u,
    );
    expect(await Bun.file(path.join(consumerRoot, '.devkit/previews')).exists()).toBe(
      false,
    );

    /* Once dist is rebuilt newer than src/index.ts, a newer test file inside src/ does not trigger a false refusal. */
    const rebuilt = new Date(Date.now() - 5_000);
    await utimes(distFile, rebuilt, rebuilt);
    const testFile = path.join(pkgRoot, 'src/index.test.ts');
    await writeFile(testFile, 'export {};\n');
    const newest = new Date(Date.now());
    await utimes(testFile, newest, newest);

    const added = await previewPackage({
      consumerRoot,
      source: pkgRoot,
      confirm: true,
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(added.status).toBe('previewed');
  });

  test('refuses missing declared built outputs and failing build scripts without mutating the consumer', async () => {
    const pkgName = 'sample-broken-build';
    const consumerRoot = await makeConsumer(pkgName);
    const pkgRoot = await tempRoot('preview-build-missing-');
    await mkdir(path.join(pkgRoot, 'src'), { recursive: true });
    await writeFile(path.join(pkgRoot, 'src/index.ts'), 'export const ok = true;\n');

    /* No build script and missing dist/ fails with package-preview-build-missing naming dist/. */
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.1.0',
          exports: { '.': './dist/index.js', './styles.css': './dist/styles.css' },
          files: ['dist'],
        },
        null,
        2,
      )}\n`,
    );
    await expect(
      previewPackage({
        consumerRoot,
        source: pkgRoot,
        confirm: true,
        treeSource: SOURCE,
        install: noInstall,
      }),
    ).rejects.toThrow(/package-preview-build-missing:.*dist\//u);

    /* A build script that exits 0 but omits a declared built export fails naming the missing file. */
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.1.0',
          exports: { '.': './dist/index.js', './styles.css': './dist/styles.css' },
          files: ['dist'],
          scripts: {
            build:
              "bun -e \"const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.js','export {};\\n')\"",
          },
        },
        null,
        2,
      )}\n`,
    );
    await expect(
      previewPackage({
        consumerRoot,
        source: pkgRoot,
        confirm: true,
        treeSource: SOURCE,
        install: noInstall,
      }),
    ).rejects.toThrow(/package-preview-build-missing:.*dist\/styles\.css/u);

    /* A failing build script aborts preview add before packing. */
    await rm(path.join(pkgRoot, 'dist'), { recursive: true, force: true });
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.1.0',
          exports: { '.': './dist/index.js' },
          files: ['dist'],
          scripts: { build: 'bun -e "console.error(\'boom\'); process.exit(1)"' },
        },
        null,
        2,
      )}\n`,
    );
    await expect(
      previewPackage({
        consumerRoot,
        source: pkgRoot,
        confirm: true,
        treeSource: SOURCE,
        install: noInstall,
      }),
    ).rejects.toThrow(/bun run build/u);
  });

  test('packs source-only packages with no build step unchanged', async () => {
    const pkgName = 'sample-source-only';
    const consumerRoot = await makeConsumer(pkgName);
    const pkgRoot = await tempRoot('preview-build-source-only-');
    await mkdir(path.join(pkgRoot, 'src'), { recursive: true });
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version: '0.4.0',
          type: 'module',
          exports: { '.': './src/index.ts' },
          files: ['src'],
          scripts: { check: 'tsc --noEmit' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(pkgRoot, 'src/index.ts'),
      'export const directSource = "fresh";\n',
    );

    expect(
      extractDeclaredBuiltOutputs({
        exports: { '.': './src/index.ts', './package.json': './package.json' },
        files: ['src', '!dist/**'],
      }),
    ).toEqual({ dirs: [], files: [] });

    const added = await previewPackage({
      consumerRoot,
      source: pkgRoot,
      confirm: true,
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(added.status).toBe('previewed');
    expect(
      await readArchiveEntry(
        path.join(consumerRoot, added.receipt.archive),
        'package/src/index.ts',
      ),
    ).toContain('directSource');
  });
});

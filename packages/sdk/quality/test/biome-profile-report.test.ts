import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { inspectNextBiomeProfile } from '../src/biome-profile-report.ts';

const tempRoot = temporaryRoots();
const realBiomeBinary = resolve(devkitPackageRoot, '../../node_modules/.bin/biome');
const qualityPackageRoot = resolve(import.meta.dir, '..');

async function leftoverTempConfigs(root: string): Promise<string[]> {
  return (await readdir(root)).filter((entry) =>
    entry.startsWith('.devkit-policy-profile-'),
  );
}

test('the next-profile report measures strict debt without rewriting by default', async () => {
  const root = await tempRoot('devkit-biome-profile-');
  const source = join(root, 'fixture.ts');
  const original = 'export const value: any = 1;\n';
  await writeFile(source, original);
  const report = await inspectNextBiomeProfile({
    root,
    packageRoot: qualityPackageRoot,
    current: 'core',
    paths: ['fixture.ts'],
    write: false,
    biomeBinary: realBiomeBinary,
  });

  expect(report.next).toBe('strict');
  expect(report.addedRules).toContain('suspicious/noExplicitAny');
  expect(report.observedRules).toContain('suspicious/noExplicitAny');
  expect(report.files).toEqual([source]);
  expect(await readFile(source, 'utf8')).toBe(original);
  expect(await leftoverTempConfigs(root)).toEqual([]);
});

test('a project without a Biome configuration is read by one that stands in it, not in the package', async () => {
  const root = await tempRoot('devkit-biome-no-config-');
  const asked = join(root, 'asked.json');
  const biomeBinary = join(root, 'biome');
  /* Biome reads the project around the configuration it is given, so where that stands is the subject. */
  await writeFile(
    biomeBinary,
    `#!${process.execPath}
const config = Bun.argv.find((one) => one.startsWith('--config-path='))?.slice('--config-path='.length) ?? '';
await Bun.write(${JSON.stringify(asked)}, JSON.stringify({ config, holds: await Bun.file(config).json() }));
console.log(JSON.stringify({ summary: { errors: 0, warnings: 0 }, diagnostics: [] }));
`,
  );
  await chmod(biomeBinary, 0o755);
  await inspectNextBiomeProfile({
    root,
    packageRoot: qualityPackageRoot,
    current: 'core',
    paths: ['.'],
    write: false,
    biomeBinary,
  });
  const { config, holds } = JSON.parse(await readFile(asked, 'utf8'));
  expect(dirname(config)).toBe(root);
  expect(holds.root).toBe(true);
  expect(holds.extends.map((one: string) => resolve(root, one))).toEqual([
    join(qualityPackageRoot, 'configs/biome.json'),
  ]);
  expect(await leftoverTempConfigs(root)).toEqual([]);
});

test('resolves local node_modules/.bin/biome without PATH and refuses when absent everywhere', async () => {
  const root = await tempRoot('devkit-biome-local-bin-');
  const binDir = join(root, 'node_modules', '.bin');
  await mkdir(binDir, { recursive: true });
  await symlink(realBiomeBinary, join(binDir, 'biome'));
  await writeFile(join(root, 'fixture.ts'), 'export const value: any = 1;\n');

  const runnerScript = join(root, 'run-check.ts');
  await writeFile(
    runnerScript,
    [
      `import { inspectNextBiomeProfile } from ${JSON.stringify(resolve(qualityPackageRoot, 'src/biome-profile-report.ts'))};`,
      'const report = await inspectNextBiomeProfile({',
      `  root: ${JSON.stringify(root)},`,
      `  packageRoot: ${JSON.stringify(qualityPackageRoot)},`,
      `  current: 'core',`,
      `  paths: ['fixture.ts'],`,
      '  write: false,',
      '});',
      'console.log(JSON.stringify(report));',
    ].join('\n'),
  );

  /* Build a PATH directory containing only `node` (never `biome`) so `#!/usr/bin/env node` works while `Bun.which('biome')` is guaranteed null. */
  const nodeBinary = Bun.which('node') ?? process.execPath;
  const nodeOnlyPath = await tempRoot('devkit-biome-node-only-path-');
  await symlink(nodeBinary, join(nodeOnlyPath, 'node'));

  /* Positive control: PATH without biome still finds local <root>/node_modules/.bin/biome. */
  const found = await runProcess([process.execPath, runnerScript], root, {
    environment: { PATH: nodeOnlyPath },
  });
  expect(found.exitCode).toBe(0);
  const parsed = JSON.parse(found.stdout);
  expect(parsed.observedRules).toContain('suspicious/noExplicitAny');

  /* Positive control (precedence): local node_modules/.bin/biome wins over a broken biome on PATH. */
  const shadowedPath = await tempRoot('devkit-biome-shadowed-path-');
  await symlink(nodeBinary, join(shadowedPath, 'node'));
  await symlink('/bin/false', join(shadowedPath, 'biome'));
  const localWins = await runProcess([process.execPath, runnerScript], root, {
    environment: { PATH: shadowedPath },
  });
  expect(localWins.exitCode).toBe(0);
  expect(JSON.parse(localWins.stdout).observedRules).toContain(
    'suspicious/noExplicitAny',
  );

  /* Positive control (fallback): when no local binary exists, falls back to PATH biome. */
  const pathFallbackRoot = await tempRoot('devkit-biome-path-fallback-');
  await writeFile(join(pathFallbackRoot, 'fixture.ts'), 'export const value: any = 1;\n');
  const pathWithBiome = await tempRoot('devkit-biome-on-path-');
  await symlink(nodeBinary, join(pathWithBiome, 'node'));
  await symlink(realBiomeBinary, join(pathWithBiome, 'biome'));
  const fallbackScript = join(pathFallbackRoot, 'run-fallback.ts');
  await writeFile(
    fallbackScript,
    [
      `import { inspectNextBiomeProfile } from ${JSON.stringify(resolve(qualityPackageRoot, 'src/biome-profile-report.ts'))};`,
      'const report = await inspectNextBiomeProfile({',
      `  root: ${JSON.stringify(pathFallbackRoot)},`,
      `  packageRoot: ${JSON.stringify(qualityPackageRoot)},`,
      `  current: 'core',`,
      `  paths: ['fixture.ts'],`,
      '  write: false,',
      '});',
      'console.log(JSON.stringify(report));',
    ].join('\n'),
  );
  const fromPath = await runProcess(
    [process.execPath, fallbackScript],
    pathFallbackRoot,
    {
      environment: { PATH: pathWithBiome },
    },
  );
  expect(fromPath.exitCode).toBe(0);
  expect(JSON.parse(fromPath.stdout).observedRules).toContain('suspicious/noExplicitAny');

  /* Negative control: PATH without biome and no local binary fails naming both locations. */
  const emptyRoot = await tempRoot('devkit-biome-missing-bin-');
  await writeFile(join(emptyRoot, 'fixture.ts'), 'export const value: any = 1;\n');
  const missingScript = join(emptyRoot, 'run-missing.ts');
  await writeFile(
    missingScript,
    [
      `import { inspectNextBiomeProfile } from ${JSON.stringify(resolve(qualityPackageRoot, 'src/biome-profile-report.ts'))};`,
      'await inspectNextBiomeProfile({',
      `  root: ${JSON.stringify(emptyRoot)},`,
      `  packageRoot: ${JSON.stringify(qualityPackageRoot)},`,
      `  current: 'core',`,
      `  paths: ['fixture.ts'],`,
      '  write: false,',
      '});',
    ].join('\n'),
  );
  const missing = await runProcess([process.execPath, missingScript], emptyRoot, {
    environment: { PATH: nodeOnlyPath },
  });
  expect(missing.exitCode).not.toBe(0);
  expect(missing.stderr).toContain('node_modules/.bin/biome');
  expect(missing.stderr).toContain('PATH');
});

test('honors consumer files.includes, root-relative globs, and isolates consumer linter rules', async () => {
  const root = await tempRoot('devkit-biome-consumer-files-');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(root, '.next', 'types'), { recursive: true });
  await mkdir(join(root, 'dist'), { recursive: true });
  await mkdir(join(root, 'ignored-root'), { recursive: true });

  await writeFile(
    join(root, 'biome.json'),
    JSON.stringify(
      {
        files: {
          includes: ['**', '!**/node_modules', '!**/.next', '!!dist', '!ignored-root'],
        },
        linter: {
          rules: {
            suspicious: {
              noExplicitAny: 'off',
              noEmptyBlockStatements: 'error',
            },
          },
        },
      },
      null,
      2,
    ),
  );

  const srcFile = join(root, 'src', 'app.ts');
  await writeFile(srcFile, 'export const a: any = 1;\nexport function empty() {}\n');
  await writeFile(
    join(root, 'node_modules', 'pkg', 'bad.ts'),
    'export const b: any = 2;\n',
  );
  await writeFile(join(root, '.next', 'types', 'bad.ts'), 'export const c: any = 3;\n');
  await writeFile(join(root, 'dist', 'bad.ts'), 'export const d: any = 4;\n');
  await writeFile(join(root, 'ignored-root', 'bad.ts'), 'export const e: any = 5;\n');

  const report = await inspectNextBiomeProfile({
    root,
    packageRoot: qualityPackageRoot,
    current: 'core',
    paths: ['.'],
    write: false,
    biomeBinary: realBiomeBinary,
  });

  expect(report.files).toEqual([srcFile]);
  expect(report.observedRules).toContain('suspicious/noExplicitAny');
  expect(report.observedRules).not.toContain('suspicious/noEmptyBlockStatements');
  expect(await leftoverTempConfigs(root)).toEqual([]);
});

test('honors consumer vcs.useIgnoreFile with .gitignore and biome.jsonc comments', async () => {
  const root = await tempRoot('devkit-biome-vcs-jsonc-');
  const gitInit = await runProcess(['git', 'init', '-b', 'main'], root);
  expect(gitInit.exitCode).toBe(0);
  await writeFile(join(root, '.gitignore'), 'generated/\n');
  await writeFile(
    join(root, 'biome.jsonc'),
    [
      '{',
      '  // consumer JSONC with comments and trailing commas',
      '  "extends": ["stitchdevkit/quality/biome-tailwind"],',
      '  "vcs": {',
      '    "enabled": true,',
      '    "clientKind": "git",',
      '    "useIgnoreFile": true,',
      '  },',
      '}',
    ].join('\n'),
  );
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'generated'), { recursive: true });
  const srcFile = join(root, 'src', 'app.ts');
  await writeFile(srcFile, 'export const a: any = 1;\n');
  await writeFile(
    join(root, 'src', 'styles.css'),
    '@theme {\n  --color-brand: #000;\n}\n',
  );
  await writeFile(join(root, 'generated', 'skip.ts'), 'export const b: any = 2;\n');

  const report = await inspectNextBiomeProfile({
    root,
    packageRoot: qualityPackageRoot,
    current: 'core',
    paths: ['.'],
    write: false,
    biomeBinary: realBiomeBinary,
  });

  expect(report.files).toEqual([srcFile]);
  expect(report.observedRules).toContain('suspicious/noExplicitAny');
  expect(await leftoverTempConfigs(root)).toEqual([]);
});

test('fails closed on malformed consumer biome.json and cleans up temp config on Biome failure', async () => {
  const malformedRoot = await tempRoot('devkit-biome-malformed-');
  await writeFile(join(malformedRoot, 'biome.json'), '{ invalid json');
  await expect(
    inspectNextBiomeProfile({
      root: malformedRoot,
      packageRoot: qualityPackageRoot,
      current: 'core',
      paths: ['.'],
      write: false,
      biomeBinary: realBiomeBinary,
    }),
  ).rejects.toThrow('Consumer Biome configuration is malformed');
  expect(await leftoverTempConfigs(malformedRoot)).toEqual([]);

  const failingRoot = await tempRoot('devkit-biome-fail-cleanup-');
  await writeFile(
    join(failingRoot, 'biome.json'),
    JSON.stringify({ files: { includes: ['**'] } }),
  );
  await expect(
    inspectNextBiomeProfile({
      root: failingRoot,
      packageRoot: qualityPackageRoot,
      current: 'core',
      paths: ['.'],
      write: false,
      biomeBinary: '/bin/false',
    }),
  ).rejects.toThrow('Biome profile report was unreadable');
  expect(await leftoverTempConfigs(failingRoot)).toEqual([]);
});

test('follows local relative extends, rejects missing extends and invalid shape, and preserves empty includes', async () => {
  /* Valid local relative extends supplies ignores while consumer config overrides cleanly. */
  const extRoot = await tempRoot('devkit-biome-extends-');
  await mkdir(join(extRoot, 'src'), { recursive: true });
  await mkdir(join(extRoot, 'ignored'), { recursive: true });
  await writeFile(
    join(extRoot, 'biome.base.json'),
    JSON.stringify({ files: { includes: ['**', '!ignored'] } }),
  );
  await writeFile(
    join(extRoot, 'biome.json'),
    JSON.stringify({ extends: ['./biome.base.json'] }),
  );
  const srcFile = join(extRoot, 'src', 'app.ts');
  await writeFile(srcFile, 'export const a: any = 1;\n');
  await writeFile(join(extRoot, 'ignored', 'skip.ts'), 'export const b: any = 2;\n');

  const extReport = await inspectNextBiomeProfile({
    root: extRoot,
    packageRoot: qualityPackageRoot,
    current: 'core',
    paths: ['.'],
    write: false,
    biomeBinary: realBiomeBinary,
  });
  expect(extReport.files).toEqual([srcFile]);
  expect(await leftoverTempConfigs(extRoot)).toEqual([]);

  /* Missing relative extends fails closed instead of silently dropping ignores. */
  const missingExtRoot = await tempRoot('devkit-biome-missing-extends-');
  await writeFile(
    join(missingExtRoot, 'biome.json'),
    JSON.stringify({ extends: ['./missing-base.json'] }),
  );
  await expect(
    inspectNextBiomeProfile({
      root: missingExtRoot,
      packageRoot: qualityPackageRoot,
      current: 'core',
      paths: ['.'],
      write: false,
      biomeBinary: realBiomeBinary,
    }),
  ).rejects.toThrow('Consumer Biome configuration extends missing file');

  /* Invalid non-object consumer config fails closed. */
  const invalidShapeRoot = await tempRoot('devkit-biome-invalid-shape-');
  await writeFile(join(invalidShapeRoot, 'biome.json'), '["not-an-object"]');
  await expect(
    inspectNextBiomeProfile({
      root: invalidShapeRoot,
      packageRoot: qualityPackageRoot,
      current: 'core',
      paths: ['.'],
      write: false,
      biomeBinary: realBiomeBinary,
    }),
  ).rejects.toThrow('Consumer Biome configuration is invalid');

  /* Empty files.includes: [] stays empty instead of widening to '**'. */
  const emptyIncludesRoot = await tempRoot('devkit-biome-empty-includes-');
  await writeFile(
    join(emptyIncludesRoot, 'biome.json'),
    JSON.stringify({ files: { includes: [] } }),
  );
  await writeFile(join(emptyIncludesRoot, 'bad.ts'), 'export const a: any = 1;\n');
  const emptyReport = await inspectNextBiomeProfile({
    root: emptyIncludesRoot,
    packageRoot: qualityPackageRoot,
    current: 'core',
    paths: ['.'],
    write: false,
    biomeBinary: realBiomeBinary,
  });
  expect(emptyReport.files).toEqual([]);
  expect(emptyReport.violations).toBe(0);
  expect(await leftoverTempConfigs(emptyIncludesRoot)).toEqual([]);
});

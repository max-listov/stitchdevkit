import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  bindInstalledTestImports,
  bindSharedTestSupport,
} from '../scripts/installed-test-imports.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

async function moduleFiles(root: string, files: readonly string[]) {
  for (const file of files) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'export {};\n');
  }
}

test('installed tests import the packed source while filesystem directories remain directories', async () => {
  const installedSource = await tempRoot('installed-module-specifiers-');
  await moduleFiles(installedSource, [
    'consumer-update/owner-state.js',
    'consumer-update/owner-proof.js',
    'index.js',
    'transports/serving-runner.js',
  ]);
  const source = [
    "import { read } from '../src/consumer-update/owner-state';",
    'import type { Lease } from "../src";',
    "const lazy = import('../src/consumer-update/owner-proof');",
    "import '../src/index.ts';",
    "const runner = Bun.resolveSync('../src/transports/serving-runner.ts', import.meta.dir);",
    "const sourceRoot = path.resolve(import.meta.dir, '../../src');",
    "const workerFile = path.resolve(import.meta.dir, '../src/update-cli.ts');",
    "const dependencies = import('stitchkit/files');",
    "const packageEntry = Bun.resolveSync('stitchdevkit/release', import.meta.dir);",
  ].join('\n');
  const bound = bindInstalledTestImports(source, '/repository/package/test', [
    { source: '/repository/package/src', installed: installedSource },
  ]);
  expect(bound).toContain(`from '${installedSource}/consumer-update/owner-state.js'`);
  expect(bound).toContain(`from "${installedSource}/index.js"`);
  expect(bound).toContain(`import('${installedSource}/consumer-update/owner-proof.js')`);
  expect(bound).toContain(`import '${installedSource}/index.js'`);
  expect(bound).toContain(
    `Bun.resolveSync('${installedSource}/transports/serving-runner.js', import.meta.dir)`,
  );
  expect(bound).toContain("path.resolve(import.meta.dir, '../../src')");
  expect(bound).toContain("path.resolve(import.meta.dir, '../src/update-cli.ts')");
  expect(bound).toContain("import('stitchkit/files')");
  expect(bound).toContain("Bun.resolveSync('stitchdevkit/release', import.meta.dir)");
  expect(bound).not.toContain('src/index.ts/consumer-update');
});

test('emitted SDK tests share class identity with explicit JS library imports', async () => {
  const root = await tempRoot('installed-imports-');
  const installedSource = path.join(root, 'src');
  const originalDirectory = path.join(root, 'test');
  await mkdir(installedSource);
  await mkdir(originalDirectory);
  const definition = 'export class Value {}\n';
  await writeFile(path.join(installedSource, 'value.ts'), definition);
  await writeFile(path.join(installedSource, 'value.js'), definition);
  await writeFile(
    path.join(installedSource, 'consumer.js'),
    "import {Value} from './value.js'; export const matches = (value) => value instanceof Value;\n",
  );
  const source =
    "import {Value} from '../src/value'; import {matches} from '../src/consumer'; if(!matches(new Value())) throw Error('mixed physical module graph');\n";
  const probe = path.join(originalDirectory, 'probe.ts');
  await writeFile(probe, source);
  const mixed = await runProcess([process.execPath, '--no-install', probe], root);
  expect(mixed.exitCode).toBe(1);
  expect(mixed.stderr).toContain('mixed physical module graph');
  await writeFile(
    probe,
    bindInstalledTestImports(source, originalDirectory, [
      { source: installedSource, installed: installedSource },
    ]),
  );
  const emitted = await runProcess([process.execPath, '--no-install', probe], root);
  expect(emitted.exitCode).toBe(0);
});

test('installed directory imports execute their JavaScript index and refuse a missing entry', async () => {
  const root = await tempRoot('installed-directory-imports-');
  const installedSource = path.join(root, 'src');
  const originalDirectory = path.join(root, 'test');
  const directory = path.join(installedSource, 'adapters');
  await mkdir(directory, { recursive: true });
  await mkdir(originalDirectory);
  const entry = path.join(directory, 'index.js');
  await writeFile(entry, 'export const value = "packed-directory-entry";\n');
  const source = "import {value} from '../src/adapters'; console.log(value);\n";
  const probe = path.join(originalDirectory, 'probe.ts');
  await writeFile(
    probe,
    bindInstalledTestImports(source, originalDirectory, [
      { source: installedSource, installed: installedSource },
    ]),
  );
  expect(await Bun.file(path.join(installedSource, 'adapters.js')).exists()).toBe(false);
  const positive = await runProcess([process.execPath, '--no-install', probe], root);
  expect(positive.exitCode).toBe(0);
  expect(positive.stdout.trim()).toBe('packed-directory-entry');
  await rm(entry);
  const negative = await runProcess([process.execPath, '--no-install', probe], root);
  expect(negative.exitCode).toBe(1);
  expect(negative.stderr).toContain(entry);
  await writeFile(
    path.join(directory, 'index.ts'),
    'export const value = "source-fallback";\n',
  );
  expect(() =>
    bindInstalledTestImports(source, originalDirectory, [
      { source: installedSource, installed: installedSource },
    ]),
  ).toThrow(`Installed product module missing: ${entry}`);
});

test('library roots follow resolved package ownership at every fixture depth', async () => {
  const installed = await tempRoot('installed-package-ownership-');
  const sdk = path.join(installed, 'sdk/src');
  const release = path.join(installed, 'sdk/release/src');
  await moduleFiles(sdk, ['same.js', 'command-error.js']);
  await moduleFiles(release, ['same.js', 'node-control/read.js']);
  const roots = [
    { source: '/repository/packages/sdk/src', installed: sdk },
    {
      source: '/repository/packages/sdk/release/src',
      installed: release,
    },
  ];
  const bound = bindInstalledTestImports(
    [
      "import { Core } from '../../src/same.ts';",
      "import { Domain } from '../src/same.ts';",
      "const nested = import('../src/node-control/read.ts');",
      "const resolver = Bun.resolveSync('../../src/command-error.ts', import.meta.dir);",
    ].join('\n'),
    '/repository/packages/sdk/release/test',
    roots,
  );
  expect(bound).toContain(`from '${sdk}/same.js'`);
  expect(bound).toContain(`from '${release}/same.js'`);
  expect(bound).toContain(`import('${release}/node-control/read.js')`);
  expect(bound).toContain(`Bun.resolveSync('${sdk}/command-error.js', import.meta.dir)`);
  expect(
    bindInstalledTestImports(
      "import { Core } from '../../../src/same.ts'; import { Domain } from '../../src/same.ts';",
      '/repository/packages/sdk/release/test/fixtures',
      roots,
    ),
  ).toBe(
    `import { Core } from '${sdk}/same.js'; import { Domain } from '${release}/same.js';`,
  );

  const outside = [
    "import { x } from '../../src-sibling/same.ts';",
    "import { x } from '../src/../../quality/src/same.ts';",
    "import { x } from '../../../../src/same.ts';",
    "import { x } from './fixtures/same.ts';",
    "import { x } from 'stitchdevkit';",
  ].join('\n');
  expect(
    bindInstalledTestImports(outside, '/repository/packages/sdk/release/test', roots),
  ).toBe(outside);
});

test('a mapped file is required as emitted JavaScript and cannot fall back to a TypeScript copy', async () => {
  const root = await tempRoot('installed-module-required-');
  const originalDirectory = path.join(root, 'author/test');
  const originalSource = path.join(root, 'author/src');
  const installedSource = path.join(root, 'archive/src');
  await mkdir(originalDirectory, { recursive: true });
  await mkdir(installedSource, { recursive: true });
  await writeFile(
    path.join(installedSource, 'value.ts'),
    'export const value = "typed-fallback";\n',
  );
  const probe = path.join(originalDirectory, 'probe.ts');
  const source = "import { value } from '../src/value.ts'; console.log(value);\n";
  const roots = [{ source: originalSource, installed: installedSource }];
  expect(() => bindInstalledTestImports(source, originalDirectory, roots)).toThrow(
    `Installed product module missing: ${path.join(installedSource, 'value.js')}`,
  );
  await writeFile(
    path.join(installedSource, 'value.js'),
    'export const value = "packed-value";\n',
  );
  await writeFile(probe, bindInstalledTestImports(source, originalDirectory, roots));
  const positive = await runProcess([process.execPath, '--no-install', probe], root);
  expect(positive.exitCode).toBe(0);
  expect(positive.stdout.trim()).toBe('packed-value');
});

test('the shared test support is rebound by where a specifier resolves, at any depth', () => {
  const shared = [
    {
      source: '/repository/test/fixtures/temp-root',
      installed: '/consumer/test-support/temp-root',
    },
    {
      source: '/repository/test/fixtures/run-process',
      installed: '/consumer/test-support/run-process',
    },
  ];
  const test = bindSharedTestSupport(
    [
      "import { temporaryRoots } from '../../../../test/fixtures/temp-root';",
      "import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';",
      'const lazy = import("../../../../test/fixtures/temp-root");',
    ].join('\n'),
    '/repository/packages/sdk/release/test',
    shared,
  );
  expect(test).toContain("from '/consumer/test-support/temp-root'");
  expect(test).toContain(
    "import type { TemporaryRoot } from '/consumer/test-support/temp-root'",
  );
  expect(test).toContain('import("/consumer/test-support/temp-root")');
  const fixture = bindSharedTestSupport(
    "import { temporaryRoots } from '../../../../../test/fixtures/temp-root';",
    '/repository/packages/sdk/release/test/fixtures',
    shared,
  );
  expect(fixture).toBe(
    "import { temporaryRoots } from '/consumer/test-support/temp-root';",
  );
  /* The negative controls: a sibling of the same name, other modules and packages are left alone. */
  expect(
    bindSharedTestSupport(
      "import { x } from '../../../../test/fixtures/run-process';",
      '/repository/packages/sdk/release/test',
      shared,
    ),
  ).toBe("import { x } from '/consumer/test-support/run-process';");
  const untouched = [
    "import { temporaryRoots } from './fixtures/temp-root';",
    "import { x } from '../../../../test/fixtures/other-support';",
    "import { y } from '../src/temp-root';",
    "import { z } from 'stitchdevkit';",
  ].join('\n');
  expect(
    bindSharedTestSupport(untouched, '/repository/packages/sdk/release/test', shared),
  ).toBe(untouched);
});

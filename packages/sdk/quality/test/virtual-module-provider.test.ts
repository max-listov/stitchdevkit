import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findImportBoundaryViolations } from '../src/import-boundary.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import type { VirtualModuleDeclaration } from '../src/virtual-module-contract.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('virtual-module-provider-');
  await mkdir(path.join(root, 'web/src'), { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', workspaces: ['web', 'other'] }),
  );
  await writeFile(path.join(root, 'web/package.json'), JSON.stringify({ name: 'web' }));
  await writeFile(
    path.join(root, 'web/src/pages.ts'),
    'import { pages } from "virtual:pages"; export { pages };\n',
  );
  await writeFile(
    path.join(root, 'web/provider.ts'),
    'export default function pages() { return { name: "pages", resolveId(id: string) { if (id === "virtual:pages") return "\\0virtual:pages"; }, load(id: string) { if (id === "\\0virtual:pages") return "export const pages = [42];"; } }; }\n',
  );
  await writeFile(
    path.join(root, 'web/bundler.config.ts'),
    'import pages from "./provider"; export default { plugins: [pages()] };\n',
  );
  await writeFile(
    path.join(root, 'web/ambient.d.ts'),
    'declare module "virtual:pages" { export const pages: number[]; }\n',
  );
  const entry: VirtualModuleDeclaration = {
    specifier: 'virtual:pages',
    provider: 'web/provider.ts',
    bundlerConfig: 'web/bundler.config.ts',
    declaration: 'web/ambient.d.ts',
  };
  const declare = async () =>
    writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'fixture/virtual',
          project: 'virtual',
          productName: 'Virtual',
        },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['web/src'] },
          virtualModules: [entry],
        },
      }),
    );
  await declare();
  const check = () =>
    findImportBoundaryViolations([path.join(root, 'web/src')], {
      root,
      virtualModules: [entry],
    });
  return { root, entry, check };
}

test('public API, imports and shared check use the same exact declaration', async () => {
  const { root, check } = await fixture();
  expect(await check()).toEqual([]);
  await typecheckedBy(root, ['web/src/**/*.ts', 'web/ambient.d.ts']);
  const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
  for (const args of [['imports', 'web/src'], ['check']]) {
    const result = await runProcess(['bun', cli, ...args], root);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('import boundary');
  }
});

test('unknown virtual and npm imports refuse despite fake dependencies or TS paths', async () => {
  const { root, check } = await fixture();
  await writeFile(
    path.join(root, 'web/src/unknown.ts'),
    'import x from "virtual:unknown"; import y from "missing-package"; export { x, y };',
  );
  await writeFile(
    path.join(root, 'web/package.json'),
    JSON.stringify({ name: 'web', dependencies: { 'virtual:unknown': '1.0.0' } }),
  );
  await writeFile(
    path.join(root, 'web/tsconfig.json'),
    JSON.stringify({ compilerOptions: { paths: { 'virtual:*': ['./src/pages.ts'] } } }),
  );
  expect((await check()).map((v) => v.specifier)).toEqual([
    'virtual:unknown',
    'missing-package',
  ]);
});

test('a sibling package never inherits the virtual grant', async () => {
  const { root, entry } = await fixture();
  await mkdir(path.join(root, 'other/src'), { recursive: true });
  await writeFile(path.join(root, 'other/package.json'), '{"name":"other"}');
  await writeFile(
    path.join(root, 'other/src/use.ts'),
    'import { pages } from "virtual:pages"; export { pages };',
  );
  const result = await findImportBoundaryViolations([path.join(root, 'other/src')], {
    root,
    virtualModules: [entry],
  });
  expect(result.map((v) => v.specifier)).toEqual(['virtual:pages']);
});

for (const field of ['provider', 'bundlerConfig', 'declaration'])
  test(`missing ${field} refuses even when no imports use the declaration`, async () => {
    const { root, entry } = await fixture();
    await expect(
      findImportBoundaryViolations([], {
        root,
        virtualModules: [
          {
            ...entry,
            [field]: field === 'declaration' ? 'web/absent.d.ts' : 'web/absent.ts',
          },
        ],
      }),
    ).rejects.toThrow();
  });

for (const config of [
  'const x = import("./provider");',
  'const x = require("./provider");',
  'export { default } from "./provider";',
  'import type p from "./provider";',
  'import { type P } from "./provider";',
])
  test(`runtime wiring refuses ${config}`, async () => {
    const { root, check } = await fixture();
    await writeFile(path.join(root, 'web/bundler.config.ts'), config);
    await expect(check()).rejects.toThrow('statically import');
  });

for (const declaration of [
  '// declare module "virtual:pages" {}',
  'declare module "virtual:*" {}',
  'export {}; declare module "virtual:pages" {}',
  'import x = require("node:fs"); declare module "virtual:pages" {}',
  'export = 1; declare module "virtual:pages" {}',
  'export as namespace Global; declare module "virtual:pages" {}',
  'declare namespace X { module "virtual:pages" {} }',
])
  test(`ambient proof refuses ${declaration}`, async () => {
    const { root, check } = await fixture();
    await writeFile(path.join(root, 'web/ambient.d.ts'), declaration);
    await expect(check()).rejects.toThrow('ambient module');
  });

test('duplicates, unsafe paths, symlink file and parent cannot grant imports', async () => {
  const { root, entry } = await fixture();
  await expect(
    findImportBoundaryViolations([], { root, virtualModules: [entry, entry] }),
  ).rejects.toThrow('duplicate');
  for (const provider of ['/tmp/provider.ts', '../provider.ts'])
    await expect(
      findImportBoundaryViolations([], {
        root,
        virtualModules: [{ ...entry, provider }],
      }),
    ).rejects.toThrow();
  await symlink(path.join(root, 'web/provider.ts'), path.join(root, 'web/link.ts'));
  await expect(
    findImportBoundaryViolations([], {
      root,
      virtualModules: [{ ...entry, provider: 'web/link.ts' }],
    }),
  ).rejects.toThrow('not-regular');
  await symlink(path.join(root, 'web'), path.join(root, 'alias'));
  await expect(
    findImportBoundaryViolations([], {
      root,
      virtualModules: [{ ...entry, declaration: 'alias/ambient.d.ts' }],
    }),
  ).rejects.toThrow('not-regular');
});

test('passport accepts exact declaration and refuses npm and wildcard waivers', async () => {
  const { entry } = await fixture();
  const parse = (specifier: string) =>
    PassportSchema.safeParse({
      schemaVersion: 1,
      identity: {
        repositoryId: 'fixture/virtual',
        project: 'virtual',
        productName: 'Virtual',
      },
      rules: { virtualModules: [{ ...entry, specifier }] },
    });
  expect(parse('virtual:pages').success).toBe(true);
  expect(parse('virtual:*').success).toBe(false);
  expect(parse('npm-package').success).toBe(false);
});

test('extensionless directory resolves its real index provider, not the directory', async () => {
  const { root, entry } = await fixture();
  await mkdir(path.join(root, 'web/directory'));
  await writeFile(
    path.join(root, 'web/directory/index.ts'),
    'export default function pages() {}',
  );
  await writeFile(
    path.join(root, 'web/bundler.config.ts'),
    'import pages from "./directory"; export default {plugins: [pages()]};',
  );
  expect(
    await findImportBoundaryViolations([path.join(root, 'web/src')], {
      root,
      virtualModules: [{ ...entry, provider: 'web/directory/index.ts' }],
    }),
  ).toEqual([]);
  await writeFile(
    path.join(root, 'web/directory.ts'),
    'export default function other() {}',
  );
  await expect(
    findImportBoundaryViolations([], {
      root,
      virtualModules: [{ ...entry, provider: 'web/directory/index.ts' }],
    }),
  ).rejects.toThrow('statically import');
});

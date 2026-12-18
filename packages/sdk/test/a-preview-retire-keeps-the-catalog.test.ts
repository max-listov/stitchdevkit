import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { parseBunLockText } from '../src/bun-lockfile.ts';
import { previewPackage } from '../src/package-preview-add.ts';
import { retirePackagePreview } from '../src/package-preview-retire.ts';
import { nextCatalogRange } from '../src/package-preview-retire-catalog.ts';

/*
 * A workspace takes a package from its catalog: the root declares the range once and six manifests
 * say `catalog:`. A preview points them at an archive; retiring it with a version returns every one
 * of them to `catalog:` and moves the catalog entry to the version in the form it had, so the
 * project keeps its shape and the lockfile holds one copy from the registry.
 */

const temporaryRoot = temporaryRoots({ lifetime: 'file' });
const KIT = 'fixture-kit';
const SOURCE = { commit: 'c'.repeat(40), dirty: false };
const WORKSPACES = ['a', 'b', 'c', 'd', 'e'];

let registry: ReturnType<typeof Bun.serve> | undefined;
let work = '';
const tarballs = new Map<string, Uint8Array>();

async function packageTree(version: string, build: string) {
  const directory = path.join(work, `tree-${version}-${build}`);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({ name: KIT, version }),
  );
  await writeFile(path.join(directory, 'index.js'), `export const build = '${build}';\n`);
  return directory;
}

async function pack(directory: string, destination: string): Promise<Uint8Array> {
  await mkdir(destination, { recursive: true });
  const packed = await runProcess(
    ['bun', 'pm', 'pack', '--destination', destination, '--quiet'],
    directory,
  );
  expect(packed.exitCode).toBe(0);
  const [archive] = (await readdir(destination)).filter((entry) =>
    entry.endsWith('.tgz'),
  );
  return new Uint8Array(await readFile(path.join(destination, archive ?? '')));
}

const integrity = (bytes: Uint8Array) =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

beforeAll(async () => {
  work = await temporaryRoot('preview-retire-catalog-');
  for (const version of ['0.1.0', '0.2.0'])
    tarballs.set(
      version,
      await pack(await packageTree(version, 'registry'), path.join(work, `r-${version}`)),
    );
  registry = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === `/${KIT}`)
        return Response.json({
          name: KIT,
          'dist-tags': { latest: '0.2.0' },
          versions: Object.fromEntries(
            [...tarballs].map(([version, bytes]) => [
              version,
              {
                name: KIT,
                version,
                dist: {
                  tarball: `${url.origin}/${KIT}/-/${KIT}-${version}.tgz`,
                  integrity: integrity(bytes),
                },
              },
            ]),
          ),
        });
      const version = /-(\d+\.\d+\.\d+)\.tgz$/u.exec(url.pathname)?.[1];
      const bytes = version === undefined ? undefined : tarballs.get(version);
      if (bytes !== undefined) return new Response(new Blob([new Uint8Array(bytes)]));
      return new Response('not found', { status: 404 });
    },
  });
});
afterAll(() => registry?.stop(true));

/** A workspace whose six manifests say `spec`, served by the default catalog or by `catalogName`. */
async function catalogConsumer(
  range: string,
  options: { catalogName?: string; spec?: string } = {},
): Promise<string> {
  const spec =
    options.spec ??
    (options.catalogName === undefined ? 'catalog:' : `catalog:${options.catalogName}`);
  const catalogs =
    options.catalogName === undefined
      ? { catalog: { [KIT]: range } }
      : { catalogs: { [options.catalogName]: { [KIT]: range } } };
  const root = await temporaryRoot('preview-retire-catalog-consumer-');
  await writeFile(
    path.join(root, 'bunfig.toml'),
    `[install]\nregistry = "http://127.0.0.1:${registry?.port}/"\n\n[install.cache]\ndir = "${path.join(root, '.bun-cache')}"\n`,
  );
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'consumer',
        private: true,
        workspaces: { packages: ['packages/*'], ...catalogs },
        dependencies: { [KIT]: spec },
      },
      null,
      2,
    )}\n`,
  );
  for (const name of WORKSPACES) {
    await mkdir(path.join(root, 'packages', name), { recursive: true });
    await writeFile(
      path.join(root, 'packages', name, 'package.json'),
      `${JSON.stringify({ name: `ws-${name}`, dependencies: { [KIT]: spec } }, null, 2)}\n`,
    );
  }
  expect((await runProcess(['bun', 'install'], root)).exitCode).toBe(0);
  return root;
}

const manifestFiles = (root: string) => [
  path.join(root, 'package.json'),
  ...WORKSPACES.map((name) => path.join(root, 'packages', name, 'package.json')),
];

async function declaredSpecs(root: string) {
  return Promise.all(
    manifestFiles(root).map(
      async (file) => JSON.parse(await readFile(file, 'utf8')).dependencies[KIT],
    ),
  );
}

async function catalogRange(root: string, catalogName?: string) {
  const { workspaces } = JSON.parse(
    await readFile(path.join(root, 'package.json'), 'utf8'),
  );
  return (
    catalogName === undefined ? workspaces.catalog : workspaces.catalogs[catalogName]
  )[KIT];
}

async function previewed(root: string) {
  await previewPackage({
    consumerRoot: root,
    source: await packageTree('0.2.0', 'preview'),
    confirm: true,
    treeSource: SOURCE,
  });
  expect((await declaredSpecs(root)).every((spec) => spec.startsWith('file:'))).toBe(
    true,
  );
  return root;
}

async function kitCopies(root: string) {
  const parsed = parseBunLockText(await readFile(path.join(root, 'bun.lock'), 'utf8'));
  if (!parsed.ok) throw new Error('bun.lock does not parse');
  return Object.entries(parsed.lock.packages)
    .filter(([key]) => key === KIT || key.endsWith(`/${KIT}`))
    .map(([, entry]) => entry[0]);
}

describe('a preview retired with a version keeps the catalog', () => {
  test('six catalog: manifests come back as catalog:, and the catalog takes the version in its form', async () => {
    const root = await previewed(await catalogConsumer('^0.1.0'));
    const retired = await retirePackagePreview({
      consumerRoot: root,
      name: KIT,
      version: '0.2.0',
      confirm: true,
    });
    expect(retired.status).toBe('retired');
    expect(await declaredSpecs(root)).toEqual(Array(6).fill('catalog:'));
    expect(await catalogRange(root)).toBe('^0.2.0');
    expect(await kitCopies(root)).toEqual([`${KIT}@0.2.0`]);
  });

  test('a named catalog with an exact version, and catalog:default, keep their form', async () => {
    const named = await previewed(await catalogConsumer('0.1.0', { catalogName: 'kit' }));
    await retirePackagePreview({
      consumerRoot: named,
      name: KIT,
      version: '0.2.0',
      confirm: true,
    });
    expect(await declaredSpecs(named)).toEqual(Array(6).fill('catalog:kit'));
    expect(await catalogRange(named, 'kit')).toBe('0.2.0');
    expect(await kitCopies(named)).toEqual([`${KIT}@0.2.0`]);

    const byName = await previewed(
      await catalogConsumer('~0.1.0', { spec: 'catalog:default' }),
    );
    await retirePackagePreview({
      consumerRoot: byName,
      name: KIT,
      version: '0.2.0',
      confirm: true,
    });
    expect(await declaredSpecs(byName)).toEqual(Array(6).fill('catalog:default'));
    expect(await catalogRange(byName)).toBe('~0.2.0');
  });

  test('a version below the one the catalog names is refused as a downgrade, and nothing moves', async () => {
    const root = await previewed(await catalogConsumer('^0.2.0'));
    const before = await declaredSpecs(root);
    await expect(
      retirePackagePreview({
        consumerRoot: root,
        name: KIT,
        version: '0.1.0',
        confirm: true,
      }),
    ).rejects.toThrow(
      'package-preview-retire-downgrade: package.json workspaces.catalog.fixture-kit names 0.2.0, above 0.1.0',
    );
    expect(await declaredSpecs(root)).toEqual(before);
    expect(await catalogRange(root)).toBe('^0.2.0');
  });

  test('a catalog range that names no single version is refused, and nothing moves', async () => {
    const root = await previewed(await catalogConsumer('>=0.1.0 <1'));
    const before = await declaredSpecs(root);
    await expect(
      retirePackagePreview({
        consumerRoot: root,
        name: KIT,
        version: '0.2.0',
        confirm: true,
      }),
    ).rejects.toThrow(
      'package-preview-retire-catalog-range: package.json workspaces.catalog.fixture-kit is ">=0.1.0 <1", which names no single version',
    );
    expect(await declaredSpecs(root)).toEqual(before);
    expect(await catalogRange(root)).toBe('>=0.1.0 <1');
  });

  test('the next range keeps the form of the current one', () => {
    const next = (current: string) =>
      nextCatalogRange({ current, version: '0.147.0', where: 'catalog' });
    expect(next('^0.146.0')).toBe('^0.147.0');
    expect(next('~0.146.0')).toBe('~0.147.0');
    expect(next('0.146.0')).toBe('0.147.0');
    expect(next('=0.146.0')).toBe('=0.147.0');
    expect(() => next('>=0.146.0 <1')).toThrow('package-preview-retire-catalog-range');
    expect(() => next('^0.148.0')).toThrow('package-preview-retire-downgrade');
  });
});

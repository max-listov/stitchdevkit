import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { parseBunLockText } from '../src/bun-lockfile.ts';
import { readdirOrEmpty } from '../src/fs-presence.ts';
import { inspectPackagePreviews } from '../src/package-preview.ts';
import { previewPackage } from '../src/package-preview-add.ts';
import { runPackagePreviewCli } from '../src/package-preview-cli.ts';
import { retirePackagePreview } from '../src/package-preview-retire.ts';

/*
 * A previewed package reaches a consumer directly and through a package that depends on it at an
 * exact registry version, in two install roots. The registry is a local one serving a build of the
 * same version, so a copy that escapes the preview is two builds under one semver. The preview pins
 * every copy to its archive in both lockfiles, a stray copy is named, an override the preview did
 * not write is never written over, and retire leaves lockfiles a frozen install accepts.
 */

const temporaryRoot = temporaryRoots({ lifetime: 'file' });
const KIT = 'fixture-kit';
const SDK = 'fixture-sdk';
const SOURCE = { commit: 'b'.repeat(40), dirty: false };

let registry: ReturnType<typeof Bun.serve> | undefined;
let work = '';
let registryTarball: Uint8Array<ArrayBufferLike> = new Uint8Array();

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

async function packageTree(
  name: string,
  build: string,
  dependencies = {},
  version = name === KIT ? '0.1.0' : '1.0.0',
) {
  const directory = path.join(work, `tree-${name}-${build}`);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({ name, version, dependencies }),
  );
  await writeFile(path.join(directory, 'index.js'), `export const build = '${build}';\n`);
  return directory;
}

const integrity = (bytes: Uint8Array) =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

beforeAll(async () => {
  work = await temporaryRoot('package-preview-pins-');
  registryTarball = await pack(
    await packageTree(KIT, 'registry'),
    path.join(work, 'registry'),
  );
  registry = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === `/${KIT}`)
        return Response.json({
          name: KIT,
          'dist-tags': { latest: '0.1.0' },
          versions: {
            '0.1.0': {
              name: KIT,
              version: '0.1.0',
              dist: {
                tarball: `${url.origin}/${KIT}/-/${KIT}-0.1.0.tgz`,
                integrity: integrity(registryTarball),
              },
            },
          },
        });
      if (url.pathname === `/${KIT}/-/${KIT}-0.1.0.tgz`)
        return new Response(new Blob([new Uint8Array(registryTarball)]));
      return new Response('not found', { status: 404 });
    },
  });
});
afterAll(() => registry?.stop(true));

async function consumer(): Promise<string> {
  const root = await temporaryRoot('package-preview-pins-consumer-');
  const release = path.join(root, 'scripts/release');
  await mkdir(release, { recursive: true });
  await mkdir(path.join(root, 'vendor'), { recursive: true });
  await pack(
    await packageTree(SDK, 'sdk', { [KIT]: '0.1.0' }),
    path.join(root, 'vendor'),
  );
  const bunfig = `[install]\nregistry = "http://127.0.0.1:${registry?.port}/"\n\n[install.cache]\ndir = "${path.join(root, '.bun-cache')}"\n`;
  const manifest = (dependencies: Record<string, string>) =>
    `${JSON.stringify({ name: 'consumer', private: true, dependencies }, null, 2)}\n`;
  await writeFile(path.join(root, 'bunfig.toml'), bunfig);
  await writeFile(path.join(release, 'bunfig.toml'), bunfig);
  await writeFile(
    path.join(root, 'package.json'),
    manifest({ [KIT]: '0.1.0', [SDK]: `file:./vendor/${SDK}-1.0.0.tgz` }),
  );
  /* The release runner names only the SDK: its copy of the kit is transitive. */
  await writeFile(
    path.join(release, 'package.json'),
    manifest({ [SDK]: `file:../../vendor/${SDK}-1.0.0.tgz` }),
  );
  for (const cwd of [root, release])
    expect((await runProcess(['bun', 'install'], cwd)).exitCode).toBe(0);
  return root;
}

/** Every copy of the kit in the lockfile of `installRoot`: where it resolves and its SRI. */
async function kitCopies(installRoot: string) {
  const parsed = parseBunLockText(
    await readFile(path.join(installRoot, 'bun.lock'), 'utf8'),
  );
  if (!parsed.ok) throw new Error(`${installRoot}/bun.lock does not parse`);
  return Object.entries(parsed.lock.packages)
    .filter(([key]) => key === KIT || key.endsWith(`/${KIT}`))
    .map(([key, entry]) => ({ key, resolved: entry[0], sri: entry.at(-1) }));
}

async function previewKit(root: string, build: string) {
  return previewPackage({
    consumerRoot: root,
    source: await packageTree(KIT, build),
    confirm: true,
    treeSource: SOURCE,
  });
}

describe('a package preview pins every copy of its package', () => {
  test('and leaves alone a folder Git ignores and a template nothing installs, while a package with a lockfile is updated', async () => {
    const root = await consumer();
    await requireProcess(['git', 'init', '--quiet'], root);
    await writeFile(
      path.join(root, '.gitignore'),
      'node_modules/\n.bun-cache/\nrehearsals/\n',
    );
    const kept = path.join(root, 'rehearsals/1.0.0');
    const seen = path.join(root, 'tools/helper');
    const manifest = `${JSON.stringify({ name: 'apart', private: true, dependencies: { [KIT]: '0.1.0' } }, null, 2)}\n`;
    for (const directory of [kept, seen]) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'package.json'), manifest);
    }
    /* A template: it declares the kit and a package no registry has, and nothing installs it. */
    const template = path.join(root, 'scripts/template');
    const templateManifest = manifest.replace(
      '"dependencies": {',
      '"dependencies": {\n    "not-published-yet": "1.0.0",',
    );
    await mkdir(template, { recursive: true });
    await writeFile(path.join(template, 'package.json'), templateManifest);
    await writeFile(
      path.join(seen, 'bunfig.toml'),
      await readFile(path.join(root, 'bunfig.toml'), 'utf8'),
    );

    /* The lockfile is what says a standalone folder is installed. */
    await requireProcess(['bun', 'install'], seen);

    const { receipt, skipped } = await previewKit(root, 'ignored-folder');
    expect(skipped).toEqual(['scripts/template/package.json']);
    expect(await readdir(template)).toEqual(['package.json']);
    expect(await readFile(path.join(template, 'package.json'), 'utf8')).toBe(
      templateManifest,
    );
    expect(await readdir(kept)).toEqual(['package.json']);
    expect(await readFile(path.join(kept, 'package.json'), 'utf8')).toBe(manifest);
    expect(await readFile(path.join(seen, 'package.json'), 'utf8')).toContain(
      path.basename(receipt.archive),
    );
    expect(await inspectPackagePreviews(root)).toEqual([{ status: 'intact', receipt }]);
    let said = '';
    expect(await runPackagePreviewCli([root], { stdout: (line) => (said += line) })).toBe(
      0,
    );
    expect(said).not.toContain('rehearsals');

    let retired = '';
    expect(
      await runPackagePreviewCli(
        ['retire', KIT, '--version', '0.1.0', root, '--confirm'],
        { stdout: (line) => (retired += line) },
      ),
    ).toBe(0);
    expect(retired).toContain('skipped scripts/template/package.json');
    expect(await readFile(path.join(template, 'package.json'), 'utf8')).toBe(
      templateManifest,
    );
    expect(await readdir(kept)).toEqual(['package.json']);
    expect(await readFile(path.join(kept, 'package.json'), 'utf8')).toBe(manifest);
  });

  test('a package a test keeps as its input is left as it is, and an unreadable lockfile elsewhere is named before the install', async () => {
    const root = await consumer();
    const fixture = path.join(root, 'tests/fixtures/app-a');
    await mkdir(fixture, { recursive: true });
    await writeFile(
      path.join(fixture, 'package.json'),
      JSON.stringify({ name: 'app-a', dependencies: { zod: '4.0.0' } }),
    );
    await writeFile(
      path.join(fixture, 'bun.lock'),
      '{"lockfileVersion":1,"packages":{}}',
    );
    const { receipt } = await previewKit(root, 'beside-a-fixture');
    expect(await inspectPackagePreviews(root)).toEqual([{ status: 'intact', receipt }]);

    /* It declares the kit now, and it is still only what a test reads. */
    const declared = JSON.stringify({ name: 'app-a', dependencies: { [KIT]: '0.1.0' } });
    await writeFile(path.join(fixture, 'package.json'), declared);
    const lock = await readFile(path.join(fixture, 'bun.lock'), 'utf8');
    const { skipped } = await previewKit(root, 'beside-a-declaring-fixture');
    expect(skipped).toEqual(['tests/fixtures/app-a/package.json']);
    expect(await readFile(path.join(fixture, 'package.json'), 'utf8')).toBe(declared);
    expect(await readFile(path.join(fixture, 'bun.lock'), 'utf8')).toBe(lock);

    /* The same two files where a program is installed: nothing could be proved there. */
    const apart = path.join(root, 'tools/app-a');
    await mkdir(apart, { recursive: true });
    await writeFile(path.join(apart, 'package.json'), declared);
    await writeFile(path.join(apart, 'bun.lock'), lock);
    const before = await readFile(path.join(root, 'package.json'), 'utf8');
    for (const confirm of [false, true]) {
      await expect(
        previewPackage({
          consumerRoot: root,
          source: await packageTree(KIT, 'refused'),
          confirm,
          treeSource: SOURCE,
        }),
      ).rejects.toThrow(
        'package-preview-lock-unreadable: tools/app-a/bun.lock does not read as a bun.lock (shape)',
      );
      expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(before);
      expect(await readFile(path.join(apart, 'package.json'), 'utf8')).toBe(declared);
    }
  });

  test('in both install roots, through a change of archive, and back to the registry', async () => {
    const root = await consumer();
    const release = path.join(root, 'scripts/release');
    /* Bun hoists the runner's transitive copy, so its key is whatever the lockfile chose. */
    const [transitive] = await kitCopies(release);
    expect(transitive?.resolved).toBe(`${KIT}@0.1.0`);

    for (const build of ['first', 'second']) {
      const { receipt } = await previewKit(root, build);
      const bytes = new Uint8Array(await readFile(path.join(root, receipt.archive)));
      for (const installRoot of [root, release]) {
        const copies = await kitCopies(installRoot);
        expect(copies.length).toBeGreaterThan(0);
        for (const copy of copies) {
          expect(String(copy.resolved)).toStartWith(`${KIT}@`);
          expect(
            path.resolve(installRoot, String(copy.resolved).slice(KIT.length + 1)),
          ).toBe(path.join(root, receipt.archive));
          expect(copy.sri).toBe(integrity(bytes));
        }
      }
      expect(await inspectPackagePreviews(root)).toEqual([{ status: 'intact', receipt }]);
    }

    /* The release runner installed without its pin: the registry build of the same version is named. */
    const releaseManifest = path.join(release, 'package.json');
    const pinned = await readFile(releaseManifest, 'utf8');
    const unpinned = JSON.parse(pinned);
    delete unpinned.overrides;
    await writeFile(releaseManifest, `${JSON.stringify(unpinned, null, 2)}\n`);
    expect((await runProcess(['bun', 'install'], release)).exitCode).toBe(0);
    const [stray] = await inspectPackagePreviews(root);
    expect(stray?.status).toBe('invalid');
    expect(stray?.status === 'invalid' ? stray.reason : '').toContain(
      `scripts/release/bun.lock resolves ${transitive?.key} to 0.1.0, not to vendor/${KIT}/`,
    );

    /* Preview again: the runner's lockfile holds a copy, so it is pinned although it declares none. */
    const { receipt } = await previewKit(root, 'third');
    expect(await inspectPackagePreviews(root)).toEqual([{ status: 'intact', receipt }]);

    /* An override the preview did not write is said and left as it is. */
    const current = await readFile(releaseManifest, 'utf8');
    const foreign = { ...JSON.parse(current), resolutions: { [KIT]: '0.1.0' } };
    const foreignText = `${JSON.stringify(foreign, null, 2)}\n`;
    await writeFile(releaseManifest, foreignText);
    await expect(previewKit(root, 'fourth')).rejects.toThrow(
      `package-preview-override-foreign: scripts/release/package.json sets resolutions > ${KIT} to 0.1.0`,
    );
    expect(await readFile(releaseManifest, 'utf8')).toBe(foreignText);
    await writeFile(releaseManifest, current);

    const retired = await retirePackagePreview({
      consumerRoot: root,
      name: KIT,
      version: '0.1.0',
      confirm: true,
    });
    expect(retired.manifests).toEqual(['package.json', 'scripts/release/package.json']);
    await rm(path.join(root, '.bun-cache'), { recursive: true, force: true });
    for (const installRoot of [root, release]) {
      const manifest = await readFile(path.join(installRoot, 'package.json'), 'utf8');
      expect(manifest).not.toContain(`vendor/${KIT}`);
      expect(JSON.parse(manifest).overrides).toBeUndefined();
      expect(await readFile(path.join(installRoot, 'bun.lock'), 'utf8')).not.toContain(
        `vendor/${KIT}`,
      );
      const frozen = await runProcess(
        ['bun', 'install', '--frozen-lockfile'],
        installRoot,
      );
      expect(frozen.exitCode).toBe(0);
    }
    expect(await readdirOrEmpty(path.join(root, 'vendor', KIT))).toEqual([]);
  });

  test('a package that only comes through another one is previewed first, and the other then takes its unpublished version', async () => {
    const root = await consumer();
    const manifest = path.join(root, 'package.json');
    await rm(path.join(root, 'scripts'), { recursive: true });
    const add = (tree: string) =>
      previewPackage({
        consumerRoot: root,
        source: tree,
        confirm: true,
        treeSource: SOURCE,
      });
    /* The registry has no such version, as with a package its owner has not published yet. */
    const unpublished = '0.1.1-dev.s0123456789ab';
    const kit = await packageTree(KIT, 'unpublished', {}, unpublished);
    const sdk = await packageTree(SDK, 'next', { [KIT]: unpublished }, '1.1.0');
    const dependencies = { [SDK]: `file:./vendor/${SDK}-1.0.0.tgz` };
    await writeFile(manifest, JSON.stringify({ name: 'tasks', private: true }));
    await rm(path.join(root, 'bun.lock'), { force: true });
    await expect(add(kit)).rejects.toThrow('package-preview-undeclared');

    await writeFile(
      manifest,
      JSON.stringify({ name: 'tasks', private: true, dependencies }),
    );
    await requireProcess(['bun', 'install'], root);
    await add(kit);
    await add(sdk);
    const locked = async () => {
      const read = parseBunLockText(await readFile(path.join(root, 'bun.lock'), 'utf8'));
      return read.ok ? read.lock.packages[KIT]?.[0] : read.reason;
    };
    expect(await locked()).toStartWith(`${KIT}@./vendor/${KIT}/${KIT}-preview-`);
    expect((await inspectPackagePreviews(root)).map(({ status }) => status)).toEqual([
      'intact',
      'intact',
    ]);
    /* Nothing new is declared: the override alone brings it. */
    expect(
      Object.keys(JSON.parse(await readFile(manifest, 'utf8')).dependencies),
    ).toEqual([SDK]);

    for (const name of [SDK, KIT])
      await retirePackagePreview({ consumerRoot: root, name, confirm: true });
    const after = JSON.parse(await readFile(manifest, 'utf8'));
    expect(after.dependencies).toEqual(dependencies);
    expect(after.overrides ?? {}).toEqual({});
    expect(await inspectPackagePreviews(root)).toEqual([]);
    expect(await locked()).toBe(`${KIT}@0.1.0`);
  }, 120_000);
});

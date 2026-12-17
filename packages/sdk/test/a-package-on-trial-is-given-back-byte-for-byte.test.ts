import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../test/fixtures/git.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { parseBunLockText } from '../src/bun-lockfile.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import {
  DevkitPreviewOutputSchema,
  runPackagePreviewCli,
} from '../src/package-preview-cli.ts';
import {
  inspectPackageTrials,
  restorePackageTrials,
  tryPackage,
} from '../src/package-trial.ts';

/*
 * A library owner puts the archive of its working tree into a consumer for a trial and takes it
 * back. The consumer is a workspace whose root does not declare the library and whose two packages
 * declare it at a registry range (`^0.1.0`), beside a DevKit that depends on the library itself.
 * The trial points both packages at the archive, keeps DevKit's own copy on the registry, offers
 * nothing of itself for a commit, stops a release, and gives every manifest and lockfile back
 * byte for byte. A second package is not tried over a first, and an archive that is not the one
 * its owner named is refused. The trial and the state of the checkout name the archive as an
 * install input, and a copy of the checkout without it does not install.
 */

const temporaryRoot = temporaryRoots({ lifetime: 'file' });
const KIT = 'fixture-kit';

let registry: ReturnType<typeof Bun.serve> | undefined;
let work = '';
let registryTarball: Uint8Array<ArrayBufferLike> = new Uint8Array();

async function pack(directory: string, destination: string): Promise<string> {
  await mkdir(destination, { recursive: true });
  const packed = await runProcess(
    ['bun', 'pm', 'pack', '--destination', destination, '--quiet'],
    directory,
  );
  expect(packed.exitCode).toBe(0);
  const [archive] = (await readdir(destination)).filter((entry) =>
    entry.endsWith('.tgz'),
  );
  return path.join(destination, archive ?? '');
}

async function packageTree(
  name: string,
  version: string,
  build: string,
  dependencies = {},
): Promise<string> {
  const directory = path.join(work, `tree-${name}-${build}`);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({ name, version, dependencies }),
  );
  await writeFile(path.join(directory, 'index.js'), `export const build = '${build}';\n`);
  return directory;
}

/** The kit a workspace package runs: Bun links each package's dependencies beside it. */
const INSTALLED_KIT = `packages/a/node_modules/${KIT}/package.json`;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

beforeAll(async () => {
  work = await temporaryRoot('package-trial-');
  registryTarball = new Uint8Array(
    await readFile(
      await pack(
        await packageTree(KIT, '0.1.0', 'registry'),
        path.join(work, 'registry'),
      ),
    ),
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
                integrity: `sha512-${createHash('sha512').update(registryTarball).digest('base64')}`,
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

/** The consumer's manifests and lockfile, by path, as the hex SHA-256 of their bytes. */
async function digests(root: string): Promise<Record<string, string>> {
  const files = [
    'package.json',
    'bun.lock',
    'packages/a/package.json',
    'packages/b/package.json',
  ];
  return Object.fromEntries(
    await Promise.all(
      files.map(
        async (file): Promise<[string, string]> => [
          file,
          sha256(new Uint8Array(await readFile(path.join(root, file)))),
        ],
      ),
    ),
  );
}

/** Where the lockfile resolves every copy of the kit, by key. */
async function kitResolutions(root: string): Promise<Record<string, string>> {
  const parsed = parseBunLockText(await readFile(path.join(root, 'bun.lock'), 'utf8'));
  if (!parsed.ok) throw new Error('bun.lock does not parse');
  return Object.fromEntries(
    Object.entries(parsed.lock.packages)
      .filter(([key]) => key === KIT || key.endsWith(`/${KIT}`))
      .map(([key, entry]) => [key, String(entry[0])]),
  );
}

async function consumer(): Promise<string> {
  const root = await temporaryRoot('package-trial-consumer-');
  await mkdir(path.join(root, 'vendor'), { recursive: true });
  const devkit = await pack(
    await packageTree('stitchdevkit', '9.0.0', 'devkit', { [KIT]: '0.1.0' }),
    path.join(root, 'vendor'),
  );
  await writeFile(
    path.join(root, 'bunfig.toml'),
    `[install]\nregistry = "http://127.0.0.1:${registry?.port}/"\n\n[install.cache]\ndir = "${path.join(work, '.bun-cache')}"\n`,
  );
  /* Tabs and no trailing newline: a manifest rewritten by a formatter would not be these bytes. */
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'consumer',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { stitchdevkit: `file:./vendor/${path.basename(devkit)}` },
      },
      null,
      '\t',
    ),
  );
  for (const one of ['a', 'b']) {
    await mkdir(path.join(root, 'packages', one), { recursive: true });
    await writeFile(
      path.join(root, 'packages', one, 'package.json'),
      `${JSON.stringify({ name: `app-${one}`, dependencies: { [KIT]: '^0.1.0' } }, null, 2)}\n`,
    );
  }
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
  expect((await runProcess(['bun', 'install'], root)).exitCode).toBe(0);
  await git(root, 'init', '-q');
  await git(root, 'add', '-A');
  await commit(root, 'consumer');
  return root;
}

/** What `devkit preview <root>` prints, line by line. */
async function previewState(root: string, flags: string[] = []): Promise<string[]> {
  const lines: string[] = [];
  await runPackagePreviewCli([root, ...flags], { stdout: (line) => lines.push(line) });
  return lines;
}

/**
 * Install a copy of the checkout the way a stand that syncs it selectively would receive it:
 * the tracked files and everything else beside them, with or without `.devkit/trials/`, on a
 * machine of its own, so with a package cache of its own.
 */
async function installCopy(
  root: string,
  input: { withTrials: boolean },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const copy = await temporaryRoot('package-trial-copy-');
  await cp(root, copy, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(root, source).split(path.sep);
      if (relative.includes('node_modules') || relative[0] === '.git') return false;
      return input.withTrials || !(relative[0] === '.devkit' && relative[1] === 'trials');
    },
  });
  return await runProcess(['bun', 'install'], copy, {
    environmentWith: {
      BUN_INSTALL_CACHE_DIR: await temporaryRoot('package-trial-copy-cache-'),
    },
  });
}

describe('a package on trial', () => {
  test('reaches every manifest that declares it, leaves DevKit its own copy, and is given back byte for byte', async () => {
    const root = await consumer();
    const before = await digests(root);
    expect(await kitResolutions(root)).toEqual({ [KIT]: `${KIT}@0.1.0` });
    const tree = await packageTree(KIT, '0.2.0', 'tree');
    const archive = await pack(tree, path.join(work, 'handed'));
    const archiveSha = sha256(new Uint8Array(await readFile(archive)));

    /* An archive that is not the one its owner named changes nothing. */
    await expect(
      tryPackage({
        consumerRoot: root,
        source: archive,
        sha256: 'f'.repeat(64),
        confirm: true,
      }),
    ).rejects.toThrow('package-trial-archive-mismatch');
    expect(await digests(root)).toEqual(before);
    /* Nor does it leave anything a release would refuse. */
    await assertNoConsumerDevDeliveryForRelease(root);
    expect(await git(root, 'status', '--porcelain', '--ignored')).toBe(
      [
        '!! node_modules/',
        '!! packages/a/node_modules/',
        '!! packages/b/node_modules/',
      ].join('\n'),
    );

    const dryRun = await tryPackage({
      consumerRoot: root,
      source: archive,
      confirm: false,
    });
    expect(dryRun).toMatchObject({
      status: 'dry-run',
      name: KIT,
      version: '0.2.0',
      sha256: archiveSha,
      manifests: ['packages/a/package.json', 'packages/b/package.json'],
    });
    expect(await digests(root)).toEqual(before);
    /* Without a trial the state names no install input. */
    expect(await previewState(root)).toEqual(['no package previews or trials']);

    const trialArchive = `.devkit/trials/${KIT}-${archiveSha.slice(0, 12)}.tgz`;
    const installInput = `the archive ${trialArchive} is an install input: carry it wherever this checkout installs (a remote stand, a container, CI)`;
    const lines: string[] = [];
    expect(
      await runPackagePreviewCli(
        ['try', archive, root, '--sha256', archiveSha, '--confirm'],
        {
          stdout: (line) => lines.push(line),
        },
      ),
    ).toBe(0);
    expect(lines).toEqual([
      `✓ trying ${KIT} 0.2.0 (${archiveSha.slice(0, 12)}) in packages/a/package.json, packages/b/package.json; give it back with devkit preview restore --confirm`,
      `  ${installInput}`,
    ]);
    expect(await previewState(root)).toEqual([
      `⚠ ${KIT} 0.2.0 trial (${archiveSha.slice(0, 12)}, ${trialArchive}); give it back: devkit preview restore --confirm`,
      `  ${installInput}`,
    ]);
    const [stateJson] = await previewState(root, ['--json']);
    expect(DevkitPreviewOutputSchema.parse(JSON.parse(stateJson ?? '')).trials).toEqual([
      expect.objectContaining({ archive: trialArchive, installInput }),
    ]);
    /* What the notice says: a copy of the checkout without the archive does not install. */
    const withoutTrials = await installCopy(root, { withTrials: false });
    expect(withoutTrials.exitCode).not.toBe(0);
    expect(`${withoutTrials.stdout}\n${withoutTrials.stderr}`).toContain('ENOENT');
    expect((await installCopy(root, { withTrials: true })).exitCode).toBe(0);
    for (const one of ['a', 'b'])
      expect(
        JSON.parse(
          await readFile(path.join(root, 'packages', one, 'package.json'), 'utf8'),
        ).dependencies[KIT],
      ).toBe(`file:../../${trialArchive}`);
    /* The root, which never declared the kit, is not given it, and no override reaches DevKit's copy. */
    const rootManifest = await readFile(path.join(root, 'package.json'), 'utf8');
    expect(sha256(new TextEncoder().encode(rootManifest))).toBe(
      String(before['package.json']),
    );
    const resolutions = await kitResolutions(root);
    expect(resolutions[KIT]).toStartWith(`${KIT}@`);
    expect(resolutions[KIT]).toContain(trialArchive);
    expect(resolutions[`stitchdevkit/${KIT}`]).toBe(`${KIT}@0.1.0`);
    expect(
      JSON.parse(await readFile(path.join(root, INSTALLED_KIT), 'utf8')).version,
    ).toBe('0.2.0');

    /* Nothing of the trial is offered for a commit; what it changed is the manifests and the lockfile. */
    expect(
      (await git(root, 'status', '--porcelain'))
        .split('\n')
        .map((line) => line.trim())
        .sort(),
    ).toEqual(['M bun.lock', 'M packages/a/package.json', 'M packages/b/package.json']);
    expect(await inspectPackageTrials(root)).toEqual([
      expect.objectContaining({
        status: 'active',
        name: KIT,
        version: '0.2.0',
        sha256: archiveSha,
        archive: trialArchive,
      }),
    ]);
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      'release-package-trial-refused',
    );
    /* One package is tried at a time. */
    await expect(
      tryPackage({
        consumerRoot: root,
        source: await pack(
          await packageTree('fixture-other', '1.0.0', 'other'),
          path.join(work, 'other'),
        ),
        confirm: true,
      }),
    ).rejects.toThrow(`package-trial-busy: ${root} is trying ${KIT}`);

    /* A second build, packed from the tree, keeps the bytes the first trial took. */
    await writeFile(path.join(tree, 'index.js'), "export const build = 'second';\n");
    await git(tree, 'init', '-q');
    await git(tree, 'add', '-A');
    await commit(tree, 'kit');
    const second = await tryPackage({ consumerRoot: root, source: tree, confirm: true });
    expect(second.sha256).not.toBe(archiveSha);
    expect(await inspectPackageTrials(root)).toEqual([
      expect.objectContaining({ status: 'active', sha256: second.sha256 }),
    ]);
    expect(await Bun.file(path.join(root, trialArchive)).exists()).toBe(false);

    expect(await restorePackageTrials({ consumerRoot: root, confirm: true })).toEqual({
      status: 'restored',
      names: [KIT],
    });
    expect(await digests(root)).toEqual(before);
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(await kitResolutions(root)).toEqual({ [KIT]: `${KIT}@0.1.0` });
    expect(
      JSON.parse(await readFile(path.join(root, INSTALLED_KIT), 'utf8')).version,
    ).toBe('0.1.0');
    expect(await inspectPackageTrials(root)).toEqual([]);
    expect(await previewState(root)).toEqual(['no package previews or trials']);
    await assertNoConsumerDevDeliveryForRelease(root);
  }, 240_000);
});

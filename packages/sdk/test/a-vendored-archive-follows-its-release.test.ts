import { describe, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { writeFileExactMode } from '../src/exact-mode-file.ts';
import {
  compareVersions,
  describeVendoredArchive,
  inspectVendoredArchives,
  type ReleaseSource,
  updateVendoredArchives,
  VENDORED_ARCHIVES_FILE,
} from '../src/vendored-archives.ts';
import { runVendoredCli } from '../src/vendored-archives-cli.ts';

const tempRoot = temporaryRoots();

/*
 * An archive a project vendors from another project's release is invisible to `bun outdated`
 * and to the DevKit update. One release round moved four of them by hand, each with its own
 * script and a sum compared by eye. The declaration names the release and the sum; the command
 * says which archive is behind and moves it only when the sum matches.
 */
const sha256 = (bytes: string) => sha256Hex(bytes);

function releases(
  published: Record<string, { tag: string; files: Record<string, string> }>,
) {
  const downloads: string[][] = [];
  const source: ReleaseSource = {
    async latest(repository) {
      const release = published[repository];
      if (!release) throw new Error(`no release of ${repository}`);
      return { tag: release.tag, assets: Object.keys(release.files) };
    },
    async download({ repository, assets, directory }) {
      downloads.push([...assets]);
      for (const asset of assets) {
        const bytes = published[repository]?.files[asset];
        if (bytes === undefined) throw new Error(`no asset ${asset}`);
        await writeFile(path.join(directory, asset), bytes);
      }
    },
  };
  return { source, downloads };
}

async function project(archives: unknown[], files: Record<string, string>) {
  const root = await tempRoot('devkit-vendored-');
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, VENDORED_ARCHIVES_FILE),
    JSON.stringify({ schema: 'vendored-archives/v1', archives }),
  );
  for (const [file, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes);
  }
  return root;
}

const client = {
  name: 'service client',
  directory: 'vendor/service',
  asset: 'service-client-{version}.tgz',
  companions: [{ asset: 'service.descriptor.json', file: 'descriptor.json' }],
  source: {
    kind: 'github-release',
    repository: 'owner/service',
    checksum: { kind: 'sha256sums', file: 'SHA256SUMS' },
  },
};
const kit = {
  name: 'ui kit',
  directory: 'vendor',
  asset: 'kit-{version}.tgz',
  source: {
    kind: 'github-release',
    repository: 'owner/kit',
    checksum: { kind: 'asset-manifest', suffix: '.manifest.json' },
  },
};

describe('a vendored archive follows its release', () => {
  test('versions compare by number, not by text', () => {
    expect(compareVersions('0.3.168', '0.3.99')).toBe(1);
    expect(compareVersions('0.29.0', '0.29')).toBe(0);
    expect(compareVersions('6.4.0', '6.5.0')).toBe(-1);
  });

  test('an archive behind its release moves to it, checked by the release sum, and every manifest follows', async () => {
    const root = await project([client, kit], {
      'vendor/service/service-client-0.3.129.tgz': 'old client',
      'vendor/kit-6.5.0.tgz': 'kit',
      'package.json': JSON.stringify({
        dependencies: { client: 'file:vendor/service/service-client-0.3.129.tgz' },
      }),
      'apps/web/package.json': JSON.stringify({
        dependencies: { client: 'file:../../vendor/service/service-client-0.3.129.tgz' },
      }),
      'node_modules/client/package.json': 'service-client-0.3.129.tgz',
    });
    /* The release's archive version differs from its tag, as a client released beside its service does. */
    const { source, downloads } = releases({
      'owner/service': {
        tag: 'v0.56.0',
        files: {
          'service-client-0.3.168.tgz': 'new client',
          'service-client-0.3.99.tgz': 'older client',
          'service.descriptor.json': '{"service":"new"}',
          SHA256SUMS: `${sha256('new client')}  service-client-0.3.168.tgz\n${sha256('{"service":"new"}')}  service.descriptor.json\n`,
        },
      },
      'owner/kit': {
        tag: 'v6.5.0',
        files: {
          'kit-6.5.0.tgz': 'kit',
          'kit-6.5.0.tgz.manifest.json': JSON.stringify({ sha256: sha256('kit') }),
        },
      },
    });

    const before = await inspectVendoredArchives({ root, source });
    expect(before.map((report) => describeVendoredArchive(report))).toEqual([
      '✗ service client (owner/service) 0.3.129 is behind 0.3.168 (release v0.56.0): run with --update',
      "✓ ui kit (owner/kit) 6.5.0 is the latest release's",
    ]);

    const updates = await updateVendoredArchives({ root, source });
    expect(updates).toEqual([
      {
        name: 'service client',
        from: 'service-client-0.3.129.tgz',
        to: 'service-client-0.3.168.tgz',
        manifests: ['package.json', 'apps/web/package.json'].sort(),
      },
    ]);
    expect(downloads).toEqual([
      ['service-client-0.3.168.tgz', 'service.descriptor.json', 'SHA256SUMS'],
    ]);
    expect((await readdir(path.join(root, 'vendor/service'))).sort()).toEqual([
      'descriptor.json',
      'service-client-0.3.168.tgz',
    ]);
    expect(
      await readFile(path.join(root, 'vendor/service/descriptor.json'), 'utf8'),
    ).toBe('{"service":"new"}');
    expect(await readFile(path.join(root, 'apps/web/package.json'), 'utf8')).toContain(
      'service-client-0.3.168.tgz',
    );
    /* An installed tree is not the project's declaration. */
    expect(
      await readFile(path.join(root, 'node_modules/client/package.json'), 'utf8'),
    ).toBe('service-client-0.3.129.tgz');
    expect(
      (await inspectVendoredArchives({ root, source })).map(
        (report) => report.state.status,
      ),
    ).toEqual(['current', 'current']);
  });

  test('only the whole file name moves, through a linked manifest, keeping its mode', async () => {
    const wire = {
      ...client,
      name: 'wire client',
      asset: 'wire-client-{version}.tgz',
      companions: [],
      source: { ...client.source, repository: 'owner/wire' },
    };
    const root = await project([{ ...client, companions: [] }, wire], {
      'vendor/service/service-client-1.0.0.tgz': 'old',
      'vendor/service/wire-client-1.0.0.tgz': 'wire',
      'manifests/real.json': JSON.stringify({
        dependencies: {
          client: 'file:vendor/service/service-client-1.0.0.tgz',
          wire: 'file:vendor/service/wire-client-1.0.0.tgz',
        },
      }),
    });
    await symlink(
      path.join(root, 'manifests/real.json'),
      path.join(root, 'package.json'),
    );
    await chmod(path.join(root, 'manifests/real.json'), 0o640);
    const { source } = releases({
      'owner/service': {
        tag: 'v2',
        files: {
          'service-client-2.0.0.tgz': 'new',
          SHA256SUMS: `${sha256('new')}  service-client-2.0.0.tgz\n`,
        },
      },
      'owner/wire': {
        tag: 'v1',
        files: { 'wire-client-1.0.0.tgz': 'wire', SHA256SUMS: '' },
      },
    });
    await updateVendoredArchives({ root, source });
    expect(
      JSON.parse(await readFile(path.join(root, 'manifests/real.json'), 'utf8')),
    ).toEqual({
      dependencies: {
        client: 'file:vendor/service/service-client-2.0.0.tgz',
        wire: 'file:vendor/service/wire-client-1.0.0.tgz',
      },
    });
    expect((await lstat(path.join(root, 'package.json'))).isSymbolicLink()).toBe(true);
    expect((await stat(path.join(root, 'manifests/real.json'))).mode & 0o777).toBe(0o640);
  });

  test('an update that stopped halfway is named and finished by the next one', async () => {
    const root = await project([{ ...client, companions: [] }], {
      'vendor/service/service-client-1.0.0.tgz': 'old',
      'vendor/service/service-client-2.0.0.tgz': 'new',
      'package.json':
        '{"dependencies":{"c":"file:vendor/service/service-client-1.0.0.tgz"}}',
    });
    const { source } = releases({
      'owner/service': {
        tag: 'v2',
        files: {
          'service-client-2.0.0.tgz': 'new',
          SHA256SUMS: `${sha256('new')}  service-client-2.0.0.tgz\n`,
        },
      },
    });
    const [before] = await inspectVendoredArchives({ root, source });
    if (!before) throw new Error('one archive is declared');
    expect(describeVendoredArchive(before)).toContain(
      'an update stopped before it finished; run with --update to finish it',
    );
    await updateVendoredArchives({ root, source });
    expect(await readdir(path.join(root, 'vendor/service'))).toEqual([
      'service-client-2.0.0.tgz',
    ]);
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toContain(
      'service-client-2.0.0.tgz',
    );
  });

  test('a later archive that fails says which earlier ones were already moved, and they are reported as they move', async () => {
    const root = await project([{ ...client, companions: [] }, kit], {
      'vendor/service/service-client-1.0.0.tgz': 'old',
      'vendor/kit-6.4.0.tgz': 'old kit',
      'package.json': '{}',
    });
    const { source } = releases({
      'owner/service': {
        tag: 'v2',
        files: {
          'service-client-2.0.0.tgz': 'new',
          SHA256SUMS: `${sha256('new')}  service-client-2.0.0.tgz\n`,
        },
      },
      'owner/kit': {
        tag: 'v6.5.0',
        files: {
          'kit-6.5.0.tgz': 'tampered',
          'kit-6.5.0.tgz.manifest.json': JSON.stringify({ sha256: sha256('kit') }),
        },
      },
    });
    const moved: string[] = [];
    await expect(
      updateVendoredArchives({
        root,
        source,
        onMoved: (update) => moved.push(update.to),
      }),
    ).rejects.toThrow(
      /^ui kit: kit-6\.5\.0\.tgz .* this archive was not changed; already moved: service-client-1\.0\.0\.tgz → service-client-2\.0\.0\.tgz$/,
    );
    expect(moved).toEqual(['service-client-2.0.0.tgz']);
    expect(await readdir(path.join(root, 'vendor'))).toEqual([
      'kit-6.4.0.tgz',
      'service',
    ]);
  });

  test('a sum that does not match changes nothing', async () => {
    const root = await project([kit], {
      'vendor/kit-6.4.0.tgz': 'old kit',
      'package.json': '{"dependencies":{"kit":"file:vendor/kit-6.4.0.tgz"}}',
    });
    const { source } = releases({
      'owner/kit': {
        tag: 'v6.5.0',
        files: {
          'kit-6.5.0.tgz': 'tampered',
          'kit-6.5.0.tgz.manifest.json': JSON.stringify({ sha256: sha256('kit') }),
        },
      },
    });
    await expect(updateVendoredArchives({ root, source })).rejects.toThrow(
      'the release says',
    );
    expect(await readdir(path.join(root, 'vendor'))).toEqual(['kit-6.4.0.tgz']);
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toContain(
      'kit-6.4.0',
    );
  });

  test('a missing, doubled or release-less archive is named, and the command says so with its exit', async () => {
    const missing = await project([kit], {});
    const doubled = await project([kit], {
      'vendor/kit-1.1.0.tgz': 'b',
      'vendor/kit-1.0.0.tgz': 'a',
    });
    const ahead = await project([kit], { 'vendor/kit-9.0.0.tgz': 'local' });
    const { source } = releases({
      'owner/kit': { tag: 'v6.5.0', files: { 'kit-6.5.0.tgz': 'kit' } },
    });
    const says = async (root: string) =>
      (await inspectVendoredArchives({ root, source })).map((report) =>
        describeVendoredArchive(report),
      );
    expect(await says(missing)).toEqual([
      '✗ ui kit (owner/kit) no archive matching kit-{version}.tgz in vendor',
    ]);
    const wrongType = await project([kit], { vendor: 'not a directory' });
    await expect(says(wrongType)).rejects.toMatchObject({ code: 'ENOTDIR' });
    const message =
      '✗ ui kit (owner/kit) vendor holds kit-1.0.0.tgz, kit-1.1.0.tgz: keep one';
    const reports = await inspectVendoredArchives({ root: doubled, source });
    expect(reports).toMatchObject([
      { state: { status: 'ambiguous', found: ['kit-1.0.0.tgz', 'kit-1.1.0.tgz'] } },
    ]);
    expect(reports.map(describeVendoredArchive)).toEqual([message]);
    const gh = path.join(doubled, 'gh');
    await writeFileExactMode(
      gh,
      '#!/bin/sh\nprintf "%s\\n" \'{"tagName":"v6.5.0","assets":[{"name":"kit-6.5.0.tgz"}]}\'\n',
      { mode: 0o755 },
    );
    const cli = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, '../src/vendored-archives-cli.ts'),
        doubled,
      ],
      process.cwd(),
      { environmentWith: { PATH: [doubled, Bun.env.PATH].join(path.delimiter) } },
    );
    expect(cli.exitCode).toBe(1);
    expect(cli.stdout.trim()).toBe(message);
    expect(await says(ahead)).toEqual([
      "✗ ui kit (owner/kit) 9.0.0 is newer than the latest release's 6.5.0 (release v6.5.0): the vendored archive came from no release",
    ]);
    const noAsset = releases({
      'owner/kit': { tag: 'v7.0.0', files: { 'other.tgz': 'x' } },
    });
    expect(
      (await inspectVendoredArchives({ root: ahead, source: noAsset.source })).map(
        (report) => describeVendoredArchive(report),
      ),
    ).toEqual([
      '✗ ui kit (owner/kit) release v7.0.0 has no asset matching kit-{version}.tgz (found .tgz assets: other.tgz)',
    ]);
  });

  test('a multi-product repository falls back to recent releases filtered by tagPrefix and matching asset', async () => {
    const taggedClient = {
      ...client,
      companions: [],
      source: {
        ...client.source,
        tagPrefix: 'client-v',
      },
    };
    const root = await project([taggedClient], {
      'vendor/service/service-client-0.3.0.tgz': 'old client',
      'package.json': JSON.stringify({
        dependencies: { client: 'file:vendor/service/service-client-0.3.0.tgz' },
      }),
    });
    const downloadedTags: string[] = [];
    const source: ReleaseSource = {
      async latest() {
        return { tag: 'server-v2.0.0', assets: ['service-server-2.0.0.tgz'] };
      },
      async list() {
        return [
          { tag: 'server-v2.0.0', assets: ['service-server-2.0.0.tgz'] },
          /* Wrong tag prefix despite having a matching asset name — must be ignored when tagPrefix is set. */
          { tag: 'other-v9.9.9', assets: ['service-client-9.9.9.tgz'] },
          {
            tag: 'client-v0.4.0',
            assets: ['service-client-0.4.0.tgz', 'SHA256SUMS'],
          },
        ];
      },
      async download({ tag, assets, directory }) {
        downloadedTags.push(tag);
        const files: Record<string, string> = {
          'service-client-0.4.0.tgz': 'new client 0.4.0',
          SHA256SUMS: `${sha256('new client 0.4.0')}  service-client-0.4.0.tgz\n`,
        };
        for (const asset of assets) {
          const bytes = files[asset];
          if (bytes === undefined) throw new Error(`missing asset ${asset}`);
          await writeFile(path.join(directory, asset), bytes);
        }
      },
    };
    const before = await inspectVendoredArchives({ root, source });
    expect(before.map(describeVendoredArchive)).toEqual([
      '✗ service client (owner/service) 0.3.0 is behind 0.4.0 (release client-v0.4.0): run with --update',
    ]);
    const updates = await updateVendoredArchives({ root, source });
    expect(updates).toEqual([
      {
        name: 'service client',
        from: 'service-client-0.3.0.tgz',
        to: 'service-client-0.4.0.tgz',
        manifests: ['package.json'],
      },
    ]);
    expect(downloadedTags).toEqual(['client-v0.4.0']);

    /* Without tagPrefix, falls back across releases by asset name alone. */
    const untaggedRoot = await project([{ ...client, companions: [] }], {
      'vendor/service/service-client-0.3.0.tgz': 'old',
    });
    const untaggedSource: ReleaseSource = {
      async latest() {
        return { tag: 'server-v2.0.0', assets: ['service-server-2.0.0.tgz'] };
      },
      async list() {
        return [
          { tag: 'server-v2.0.0', assets: ['service-server-2.0.0.tgz'] },
          { tag: 'sdk-v0.4.0', assets: ['service-client-0.4.0.tgz', 'SHA256SUMS'] },
        ];
      },
      async download() {},
    };
    const untaggedReport = await inspectVendoredArchives({
      root: untaggedRoot,
      source: untaggedSource,
    });
    expect(untaggedReport.map(describeVendoredArchive)).toEqual([
      '✗ service client (owner/service) 0.3.0 is behind 0.4.0 (release sdk-v0.4.0): run with --update',
    ]);
  });

  test('a declaration that is wrong is refused by field, and a project without one says so', async () => {
    const root = await project(
      [{ ...kit, asset: 'kit.tgz', directory: '../outside' }],
      {},
    );
    await expect(inspectVendoredArchives({ root })).rejects.toThrow(
      /archives\.0\.directory: a directory inside the project.*archives\.0\.asset: one file name holding \{version\} once/,
    );
    const bare = await tempRoot('devkit-vendored-');
    const { exitCode, stdout, stderr } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, '../src/vendored-archives-cli.ts'),
        bare,
      ],
      process.cwd(),
    );
    expect(exitCode).toBe(1);
    expect(`${stdout}${stderr}`).toContain('.devkit/vendored-archives.json is not there');
  });

  test('devkit vendored --update runs bun install for affected roots by default, and --no-install defers it', async () => {
    const newBytes = 'updated kit 6.6.0';
    const filesFor = () => ({
      'vendor/kit-6.5.0.tgz': 'old kit',
      'package.json': JSON.stringify({
        name: 'fixture-vendored-install',
        private: true,
        dependencies: { kit: 'file:./vendor/kit-6.5.0.tgz' },
      }),
    });
    const releaseCatalog = () =>
      releases({
        'owner/kit': {
          tag: 'v6.6.0',
          files: {
            'kit-6.6.0.tgz': newBytes,
            'kit-6.6.0.tgz.manifest.json': JSON.stringify({ sha256: sha256(newBytes) }),
          },
        },
      }).source;

    const autoRoot = await project([kit], filesFor());
    const installedIn: string[] = [];
    const lines: string[] = [];
    const autoExit = await runVendoredCli([autoRoot, '--update'], {
      stdout: (line) => lines.push(line),
      source: releaseCatalog(),
      runInstall: async (dir) => {
        installedIn.push(dir);
      },
    });
    expect(autoExit).toBe(0);
    expect(installedIn).toEqual([path.resolve(autoRoot)]);
    expect(lines).toContain('✓ bun install');
    expect(lines).not.toContain('then: bun install');

    const skipRoot = await project([kit], filesFor());
    const skipInstalled: string[] = [];
    const skipLines: string[] = [];
    const skipExit = await runVendoredCli([skipRoot, '--update', '--no-install'], {
      stdout: (line) => skipLines.push(line),
      source: releaseCatalog(),
      runInstall: async (dir) => {
        skipInstalled.push(dir);
      },
    });
    expect(skipExit).toBe(0);
    expect(skipInstalled).toEqual([]);
    expect(skipLines).toContain('then: bun install');
  });
});

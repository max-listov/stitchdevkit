import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import {
  minimalPackageArchive,
  type PackageRegistry,
  type StandInPackage,
  startPackageRegistry,
} from './fixtures/package-registry.ts';
import {
  consumerBin,
  consumerEnvironment,
  installConsumer,
  packedDevkit,
  parseJsonOutput,
} from './fixtures/packed-consumer.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * `devkit-deps upgrade` as a project meets it: the project's own `node_modules/.bin/devkit-deps`
 * from the packed release, in a workspace monorepo with a release engine installed apart in
 * `scripts/release`, against a loopback registry whose versions are chosen here, so every answer
 * is known before the run. The registry passes the release's own dependencies to the public one.
 *
 * `big-client` stands for a package whose full document is larger than any bound a lookup of its
 * latest version needs (34 MiB here); a lookup that reads whole documents fails on it.
 *
 * `fresh` has a 2.0.0 published now, which the project's `install.minimumReleaseAge` keeps from
 * `bun install`; a target `bun install` then refused would leave the project broken. `broken`
 * names a 2.0.0 tarball the registry does not have, so the install fails after the manifests are
 * written, and the project must be left exactly as it was.
 */

const temp = temporaryRoots({ lifetime: 'file' });
const MIB = 1024 * 1024;

const standIn = (
  name: string,
  latest: string,
  versions: readonly string[],
  documentPadding?: number,
): StandInPackage => ({
  name,
  distTags: { latest },
  versions: Object.fromEntries(versions.map((version) => [version, {}])),
  ...(documentPadding === undefined ? {} : { documentPadding }),
});

const STAND_INS: readonly StandInPackage[] = [
  standIn('ahead-rc', '7.5.0', ['7.5.0', '8.0.0-rc.1', '8.0.0-rc.2']),
  standIn('ahead-stable', '2.9.0', ['2.9.0', '3.0.0']),
  standIn('forms', '2.3.1', ['1.0.0', '1.4.0', '2.3.1']),
  standIn('within', '1.4.0', ['1.0.0', '1.4.0']),
  standIn('alias-target', '3.0.0', ['1.0.0', '3.0.0']),
  standIn('big-client', '7.10.1', ['6.0.0', '7.10.1'], 34 * MIB),
  standIn('release-only', '1.2.0', ['1.0.0', '1.2.0']),
  {
    name: 'fresh',
    distTags: { latest: '2.0.0' },
    versions: {
      '1.0.0': { publishedAt: '2020-01-01T00:00:00.000Z' },
      '2.0.0': { publishedAt: new Date().toISOString() },
    },
  },
  {
    name: 'broken',
    distTags: { latest: '2.0.0' },
    versions: { '1.0.0': {}, '2.0.0': { tarball: 'missing' } },
  },
];

const ReportSchema = z.object({
  status: z.string(),
  installRoots: z.array(z.string()),
  remainingUnpinnedStable: z.array(z.unknown()),
  held: z.array(z.object({ packageName: z.string(), current: z.string() }).loose()),
  tarballs: z.array(
    z.object({
      packageName: z.string(),
      version: z.string(),
      archivePaths: z.array(z.string()),
      replacedArchivePaths: z.array(z.string()),
    }),
  ),
});

let registry: PackageRegistry;
let releaseServer: Bun.Server<undefined>;
let releaseApiBase = '';
let servedTarballVersion = '2.0.0';
let signingPrivateKeyPem = '';
let signingPublicKeyPem = '';
let consumer = '';
let version = '';

const manifest = (fields: Record<string, unknown>) =>
  `${JSON.stringify({ private: true, type: 'module', ...fields }, null, 2)}\n`;

function startSignedTarballServer(): Bun.Server<undefined> {
  const archives = new Map<string, Uint8Array>([
    ['2.0.0', minimalPackageArchive('signed-sdk', '2.0.0')],
    ['3.0.0', minimalPackageArchive('signed-sdk', '3.0.0')],
  ]);
  const server: Bun.Server<undefined> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const url = new URL(request.url);
      const base = `http://127.0.0.1:${server.port}`;
      const assetName = `signed-sdk-${servedTarballVersion}.tgz`;
      const bytes = archives.get(servedTarballVersion);
      if (bytes === undefined) return new Response('not found', { status: 404 });
      const sumsBytes = new TextEncoder().encode(`${sha256Hex(bytes)}  ${assetName}\n`);
      const sigBytes = new Uint8Array(sign(null, sumsBytes, signingPrivateKeyPem));
      if (url.pathname === '/repos/example/signed-sdk/releases/latest') {
        return Response.json({
          tag_name: `v${servedTarballVersion}`,
          draft: false,
          prerelease: false,
          assets: [
            {
              name: assetName,
              size: bytes.byteLength,
              browser_download_url: `${base}/download/${assetName}`,
            },
            {
              name: 'SHA256SUMS',
              size: sumsBytes.byteLength,
              browser_download_url: `${base}/download/SHA256SUMS`,
            },
            {
              name: 'SHA256SUMS.sig',
              size: sigBytes.byteLength,
              browser_download_url: `${base}/download/SHA256SUMS.sig`,
            },
          ],
        });
      }
      if (url.pathname === `/download/${assetName}`)
        return new Response(Buffer.from(bytes));
      if (url.pathname === '/download/SHA256SUMS')
        return new Response(Buffer.from(sumsBytes));
      if (url.pathname === '/download/SHA256SUMS.sig')
        return new Response(Buffer.from(sigBytes));
      return new Response('not found', { status: 404 });
    },
  });
  return server;
}

async function readManifest(relative: string) {
  return JSON.parse(await readFile(path.join(consumer, relative), 'utf8'));
}

beforeAll(async () => {
  const root = await realpath(await temp('devkit-deps-packed-'));
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  signingPrivateKeyPem = String(pair.privateKey);
  signingPublicKeyPem = String(pair.publicKey);
  releaseServer = startSignedTarballServer();
  releaseApiBase = `http://127.0.0.1:${releaseServer.port}`;

  const archive = await packedDevkit(path.join(root, 'archives'));
  version = archive.version;
  registry = await startPackageRegistry({ archives: [archive], packages: STAND_INS });
  const npmrc = `registry=${registry.url}/\n`;
  const shopDir = path.join(root, 'shop');
  await mkdir(path.join(shopDir, 'vendor/signed-sdk'), { recursive: true });
  await writeFile(
    path.join(shopDir, 'vendor/signed-sdk/signed-sdk-1.0.0.tgz'),
    minimalPackageArchive('signed-sdk', '1.0.0'),
  );
  consumer = await installConsumer({
    directory: shopDir,
    registry,
    installRoots: ['.', 'scripts/release'],
    files: {
      '.npmrc': npmrc,
      'scripts/release/.npmrc': npmrc,
      '.passport.json': `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: { repositoryId: 'example/shop' },
          rules: {
            dependencies: {
              tarballs: {
                'signed-sdk': {
                  repository: 'example/signed-sdk',
                  asset: 'signed-sdk-{version}.tgz',
                  publicKeyPem: signingPublicKeyPem,
                },
              },
            },
          },
        },
        null,
        2,
      )}\n`,
      'package.json': manifest({
        name: 'shop',
        workspaces: ['packages/*'],
        devDependencies: { stitchdevkit: version },
      }),
      'packages/web/package.json': manifest({
        name: '@shop/web',
        dependencies: {
          'ahead-rc': '^8.0.0-rc.2',
          'ahead-stable': '^3.0.0',
          forms: '1',
          within: '1.0.0',
          pad: 'npm:alias-target@^1.0.0',
          'big-client': '^6.0.0',
          fresh: '^1.0.0',
          'signed-sdk': 'file:../../vendor/signed-sdk/signed-sdk-1.0.0.tgz',
        },
        devDependencies: { 'forms-x': 'npm:forms@1.x' },
      }),
      'scripts/release/package.json': manifest({
        name: 'shop-release',
        dependencies: {
          stitchdevkit: version,
          'release-only': '1.0.0',
          'signed-sdk': 'file:../../vendor/signed-sdk/signed-sdk-1.0.0.tgz',
        },
      }),
    },
  });
  /* The quarantine is declared once the release's own dependencies are locked, whatever their age. */
  await writeFile(
    path.join(consumer, 'bunfig.toml'),
    '[install]\nminimumReleaseAge = 259200\n',
  );
  /* `within` is locked at 1.0.0; its range now admits 1.4.0 without being rewritten. */
  const web = await readManifest('packages/web/package.json');
  await writeFile(
    path.join(consumer, 'packages/web/package.json'),
    manifest({ ...web, dependencies: { ...web.dependencies, within: '1' } }),
  );
}, 300_000);

afterAll(() => {
  registry?.close();
  releaseServer?.stop(true);
});

/** `devkit-deps upgrade --json` in the consumer, as its own bin runs it. */
async function upgrade() {
  return runProcess(
    [
      consumerBin(consumer, 'devkit'),
      'deps',
      'upgrade',
      '--json',
      '--github-api-base',
      releaseApiBase,
    ],
    consumer,
    {
      environment: await consumerEnvironment({
        home: await temp('devkit-deps-home-'),
        nodeRoot: await temp('devkit-deps-node-'),
        /* The run's own install cache, so the upgrade's installs reuse what the fixture fetched. */
        ...(Bun.env.BUN_INSTALL_CACHE_DIR === undefined
          ? {}
          : { extra: { BUN_INSTALL_CACHE_DIR: Bun.env.BUN_INSTALL_CACHE_DIR } }),
      }),
      timeoutMs: 240_000,
    },
  );
}

describe('devkit-deps upgrades a packed consumer to the versions its registry publishes', () => {
  test('nothing moves below its version, every range keeps its form, signed tarballs upgrade, and every install root is upgraded', async () => {
    const result = await upgrade();
    if (result.exitCode !== 0)
      throw new Error(
        `devkit-deps exited ${result.exitCode}\n${result.stderr}\n${result.stdout}`,
      );
    const report = ReportSchema.parse(parseJsonOutput(['devkit-deps'], result.stdout));
    expect(report).toMatchObject({
      status: 'ok',
      installRoots: ['.', 'scripts/release'],
      remainingUnpinnedStable: [],
      tarballs: [
        {
          packageName: 'signed-sdk',
          version: '2.0.0',
          archivePaths: ['vendor/signed-sdk/signed-sdk-2.0.0.tgz'],
          replacedArchivePaths: ['vendor/signed-sdk/signed-sdk-1.0.0.tgz'],
        },
      ],
    });
    expect(report.held.map((held) => [held.packageName, held.current]).sort()).toEqual([
      ['ahead-rc', '8.0.0-rc.2'],
      ['ahead-stable', '3.0.0'],
      ['fresh', '1.0.0'],
    ]);
    expect((await readManifest('packages/web/package.json')).dependencies).toEqual({
      'ahead-rc': '^8.0.0-rc.2',
      'ahead-stable': '^3.0.0',
      forms: '2',
      within: '1',
      pad: 'npm:alias-target@^3.0.0',
      'big-client': '^7.10.1',
      fresh: '^1.0.0',
      'signed-sdk': 'file:../../vendor/signed-sdk/signed-sdk-2.0.0.tgz',
    });
    expect((await readManifest('packages/web/package.json')).devDependencies).toEqual({
      'forms-x': 'npm:forms@2.x',
    });
    expect((await readManifest('scripts/release/package.json')).dependencies).toEqual({
      stitchdevkit: version,
      'release-only': '1.2.0',
      'signed-sdk': 'file:../../vendor/signed-sdk/signed-sdk-2.0.0.tgz',
    });
    expect(await readdir(path.join(consumer, 'vendor/signed-sdk'))).toEqual([
      'signed-sdk-2.0.0.tgz',
    ]);
    expect(await readFile(path.join(consumer, 'bun.lock'), 'utf8')).toContain(
      '"within": ["within@1.4.0"',
    );
  }, 300_000);

  test('an install that fails after the manifests and tarballs were written leaves every manifest, archive and lockfile as it was', async () => {
    servedTarballVersion = '3.0.0';
    const web = await readManifest('packages/web/package.json');
    await writeFile(
      path.join(consumer, 'packages/web/package.json'),
      manifest({ ...web, dependencies: { ...web.dependencies, broken: '^1.0.0' } }),
    );
    const files = [
      'package.json',
      'packages/web/package.json',
      'scripts/release/package.json',
      'bun.lock',
      'scripts/release/bun.lock',
    ];
    const before = await Promise.all(
      files.map((file) => readFile(path.join(consumer, file), 'utf8')),
    );
    const result = await upgrade();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      'deps-upgrade-rolled-back: the upgrade failed after it began writing the manifests',
    );
    expect(
      await Promise.all(files.map((file) => readFile(path.join(consumer, file), 'utf8'))),
    ).toEqual(before);
    expect(await readdir(path.join(consumer, 'vendor/signed-sdk'))).toEqual([
      'signed-sdk-2.0.0.tgz',
    ]);
  }, 300_000);
});

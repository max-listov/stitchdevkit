import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { requireExitZero, runFiniteCommand } from '../../../src/command.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../src/package-identity.ts';
import {
  CURRENT_PACKAGE_SUPPLY,
  PACKAGE_IMPORT_INVENTORY,
  PACKED_UPDATER_BIN,
} from '../../../src/package-supply-contract.ts';
import { NodeUpdateRefusal } from '../../src/node/update/refusal.ts';
import type { VerifiedGithubReleaseHead } from '../../src/node/update/source-github-releases.ts';

interface Packed {
  bytes: Uint8Array;
  integrity: string;
  sha256: string;
}

async function pack(workRoot: string, pkgDir: string, archive: string): Promise<Packed> {
  const packed = await runFiniteCommand({
    argv: ['bun', 'pm', 'pack', '--destination', workRoot, '--quiet'],
    cwd: pkgDir,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  requireExitZero(packed, `pack ${archive}`);
  const bytes = new Uint8Array(await readFile(path.join(workRoot, archive)));
  return { bytes, ...digestsOf(bytes) };
}

function digestsOf(bytes: Uint8Array): { integrity: string; sha256: string } {
  return {
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    sha256: sha256Hex(bytes),
  };
}

/** A packed stand-in for one `stitchdevkit` version: what the release signs and npm serves. */
async function packFakeDevkit(
  workRoot: string,
  version: string,
  dependencies: Record<string, string>,
): Promise<Packed> {
  const pkgDir = path.join(workRoot, `pkg-${version}`);
  await mkdir(path.join(pkgDir, 'lib/entrypoints'), { recursive: true });
  await writeFile(
    path.join(pkgDir, 'package.json'),
    `${JSON.stringify(
      {
        name: DEVKIT_PACKAGE_NAME,
        version,
        type: 'module',
        main: './index.js',
        entrypoints: { update: PACKED_UPDATER_BIN },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        dependencies,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(pkgDir, 'index.js'),
    `export const version = '${version}';\n`,
  );
  await writeFile(path.join(pkgDir, 'lib/entrypoints/update.js'), '// updater stub\n');
  await writeFile(
    path.join(pkgDir, PACKAGE_IMPORT_INVENTORY),
    `${JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} })}\n`,
  );
  return pack(workRoot, pkgDir, `${DEVKIT_PACKAGE_NAME}-${version}.tgz`);
}

/** A plain package at 1.0.0 that exports its name. */
async function packPlain(workRoot: string, name: string): Promise<Packed> {
  const pkgDir = path.join(workRoot, `pkg-${name}`);
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, 'package.json'),
    `${JSON.stringify({ name, version: '1.0.0', type: 'module', main: './index.js' })}\n`,
  );
  await writeFile(path.join(pkgDir, 'index.js'), `export const dep = '${name}';\n`);
  return pack(workRoot, pkgDir, `${name}-1.0.0.tgz`);
}

export interface LocalNpmRegistry {
  readonly url: string;
  close(): void;
  /**
   * What a signed GitHub Release says about `version`, the latest being `latest`: the digest is the
   * SHA-256 of the archive as packed, whatever the registry serves later.
   */
  githubHead(
    latest: string,
  ): (input: { version?: string }) => Promise<VerifiedGithubReleaseHead>;
  /** Serve other bytes for a `stitchdevkit` version, with a registry integrity that matches them. */
  replaceArchive(version: string, bytes: Uint8Array): void;
  /**
   * While set, the package document `bun install` reads answers 503: the registry is unreachable to
   * the installer, while the version document and the archive the updater checks first still answer.
   */
  refuseInstaller: boolean;
}

interface Served {
  bytes: Uint8Array;
  integrity: string;
  dependencies: Record<string, string>;
}

/**
 * A loopback registry for `stitchdevkit`. `versions` are signed and served; `unlisted` are signed
 * and have their version document and archive, but are missing from the package document the
 * installer resolves, so their `bun install` fails after the updater has changed the consumer.
 * `plainPackages` are served at 1.0.0 beside it, and `devkitDependencies` are what every
 * `stitchdevkit` version depends on.
 */
export async function startLocalNpmRegistry(
  workRoot: string,
  versions: readonly string[],
  options: {
    unlisted?: readonly string[];
    plainPackages?: readonly string[];
    devkitDependencies?: Record<string, string>;
  } = {},
): Promise<LocalNpmRegistry> {
  const unlisted = new Set(options.unlisted ?? []);
  const dependencies = options.devkitDependencies ?? {};
  const packages = new Map<string, Map<string, Served>>();
  const devkit = new Map<string, Served>();
  const signed = new Map<string, string>();
  for (const version of [...versions, ...unlisted]) {
    const packed = await packFakeDevkit(workRoot, version, dependencies);
    devkit.set(version, {
      bytes: packed.bytes,
      integrity: packed.integrity,
      dependencies,
    });
    signed.set(version, packed.sha256);
  }
  packages.set(DEVKIT_PACKAGE_NAME, devkit);
  for (const name of options.plainPackages ?? []) {
    const packed = await packPlain(workRoot, name);
    packages.set(
      name,
      new Map([
        ['1.0.0', { bytes: packed.bytes, integrity: packed.integrity, dependencies: {} }],
      ]),
    );
  }
  const state = { refuseInstaller: false };
  const server: Bun.Server<undefined> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const url = new URL(request.url);
      const base = `http://127.0.0.1:${server.port}`;
      const document = (name: string, version: string, entry: Served) => ({
        name,
        version,
        dependencies: entry.dependencies,
        dist: {
          tarball: `${base}/tarballs/${name}-${version}.tgz`,
          integrity: entry.integrity,
        },
      });
      const whole = /^\/([a-z0-9-]+)$/.exec(url.pathname);
      const name = whole?.[1];
      const wholeVersions = name ? packages.get(name) : undefined;
      if (name && wholeVersions) {
        if (state.refuseInstaller) return new Response('unavailable', { status: 503 });
        const listed = [...wholeVersions].filter(
          ([version]) => name !== DEVKIT_PACKAGE_NAME || !unlisted.has(version),
        );
        return Response.json({
          name,
          'dist-tags': { latest: listed.at(-1)?.[0] },
          versions: Object.fromEntries(
            listed.map(([version, entry]) => [version, document(name, version, entry)]),
          ),
        });
      }
      const single = /^\/([a-z0-9-]+)\/(\d+\.\d+\.\d+)$/.exec(url.pathname);
      if (single?.[1] && single[2]) {
        const entry = packages.get(single[1])?.get(single[2]);
        return entry
          ? Response.json(document(single[1], single[2], entry))
          : new Response('not found', { status: 404 });
      }
      const archive = /^\/tarballs\/([a-z0-9-]+)-(\d+\.\d+\.\d+)\.tgz$/.exec(
        url.pathname,
      );
      const entry =
        archive?.[1] && archive[2]
          ? packages.get(archive[1])?.get(archive[2])
          : undefined;
      return entry
        ? new Response(Buffer.from(entry.bytes), {
            headers: { 'content-type': 'application/gzip' },
          })
        : new Response('not found', { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
    githubHead: (latest) => async (input) => {
      const version = input.version ?? latest;
      const sha256 = signed.get(version);
      if (!sha256)
        throw new NodeUpdateRefusal('source-missing', {
          cause: new Error(`no signed release v${version}`),
        });
      const archiveName = `${DEVKIT_PACKAGE_NAME}-${version}.tgz`;
      return {
        repository: 'example/stitchdevkit',
        tagName: `v${version}`,
        version,
        archiveName,
        archiveSha256: sha256,
        archiveUrl: new URL(`https://example.invalid/${archiveName}`),
        archiveBytes: 100,
        metadataBytes: 100,
      };
    },
    replaceArchive(version, bytes) {
      devkit.set(version, { bytes, integrity: digestsOf(bytes).integrity, dependencies });
    },
    get refuseInstaller() {
      return state.refuseInstaller;
    },
    set refuseInstaller(value) {
      state.refuseInstaller = value;
    },
  };
}

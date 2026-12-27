import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { packageArchiveName } from '../../src/package-artifact.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { configureNodeUpdateSource } from '../src/node/update/configuration.ts';
import {
  type NodeUpdateProof,
  NodeUpdateSourceSchema,
} from '../src/node/update/contract.ts';
import { readNodeEngineFreshness } from '../src/node/update/engine-freshness.ts';
import { readGithubReleaseHead } from '../src/node/update/source-github-releases.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';

const tempRoot = temporaryRoots();

function createSignedGithubReleaseFixture(input: {
  version: string;
  archiveBytes?: Uint8Array;
  tamperSignature?: boolean;
  tamperArchive?: boolean;
  omitSignatureAsset?: boolean;
}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const archiveName = packageArchiveName(DEVKIT_PACKAGE_NAME, input.version);
  const signedBytes =
    input.archiveBytes ?? new TextEncoder().encode(`archive-${input.version}`);
  const servedBytes = input.tamperArchive
    ? new TextEncoder().encode(`tampered-${input.version}`)
    : signedBytes;
  const archiveSha256 = sha256Hex(signedBytes);
  const sumsText = `${archiveSha256}  ${archiveName}\n`;
  const sumsBytes = Buffer.from(sumsText, 'utf8');
  const rawSig = sign(null, sumsBytes, privateKey);
  const sigBytes = input.tamperSignature
    ? Buffer.from(rawSig.map((byte, index) => (index === 0 ? byte ^ 0xff : byte)))
    : rawSig;

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const url = new URL(request.url);
      const base = `http://127.0.0.1:${server.port}`;
      if (
        url.pathname === '/repos/example/devkit/releases/latest' ||
        url.pathname === `/repos/example/devkit/releases/tags/v${input.version}`
      ) {
        const assets = [
          {
            name: 'SHA256SUMS',
            browser_download_url: `${base}/download/SHA256SUMS`,
            size: sumsBytes.byteLength,
          },
          ...(input.omitSignatureAsset
            ? []
            : [
                {
                  name: 'SHA256SUMS.sig',
                  browser_download_url: `${base}/download/SHA256SUMS.sig`,
                  size: sigBytes.byteLength,
                },
              ]),
          {
            name: archiveName,
            browser_download_url: `${base}/redirect/${archiveName}`,
            size: servedBytes.byteLength,
          },
        ];
        return Response.json({
          tag_name: `v${input.version}`,
          assets,
        });
      }
      if (url.pathname === `/redirect/${archiveName}`) {
        return new Response(null, {
          status: 302,
          headers: { location: `/assets/${archiveName}` },
        });
      }
      if (url.pathname === '/download/SHA256SUMS') {
        return new Response(sumsBytes);
      }
      if (url.pathname === '/download/SHA256SUMS.sig') {
        return new Response(sigBytes);
      }
      if (url.pathname === `/assets/${archiveName}`) {
        return new Response(Buffer.from(servedBytes));
      }
      return new Response('not found', { status: 404 });
    },
  });

  return {
    server,
    publicKeyPem,
    archiveName,
    archiveSha256,
    apiBaseUrl: `http://127.0.0.1:${server.port}`,
  };
}

async function setInstalledGeneration(libraryRoot: string, version: string) {
  await mkdir(path.join(libraryRoot, version), { recursive: true });
  await rm(path.join(libraryRoot, 'current'), { force: true });
  await symlink(version, path.join(libraryRoot, 'current'));
}

async function createUnboundNode(input: {
  installedVersion: string;
  publicKeyPem: string;
  apiBaseUrl: string;
}) {
  const root = await tempRoot('github-release-node-');
  const targetRoot = path.join(root, 'target');
  const homeDirectory = path.join(root, 'home');
  const paths = hostAppsPlatformPaths({
    platform: 'linux',
    targetRoot,
    homeDirectory,
  });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(paths.libraryRoot, { recursive: true });
  await mkdir(homeDirectory, { recursive: true });
  const keyFile = path.join(root, 'release-public.pem');
  await writeFile(keyFile, input.publicKeyPem);
  await setInstalledGeneration(paths.libraryRoot, input.installedVersion);
  await writeFile(
    paths.profileFile,
    JSON.stringify(
      {
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'github-fixture',
        environment: 'production',
        stateRoot: paths.stateRoot,
      },
      null,
      2,
    ),
  );
  await configureNodeUpdateSource({
    platform: 'linux',
    targetRoot,
    homeDirectory,
    source: {
      kind: 'github-releases',
      repository: 'example/devkit',
      publicKeyFile: keyFile,
      apiBaseUrl: input.apiBaseUrl,
    },
  });
  return { root, targetRoot, homeDirectory, paths, keyFile };
}

describe('node auto-update from signed GitHub Releases', () => {
  test('check, apply and current flow succeed without an origin-profile.json', async () => {
    const fixture = createSignedGithubReleaseFixture({ version: '0.295.0' });
    try {
      const node = await createUnboundNode({
        installedVersion: '0.294.1',
        publicKeyPem: fixture.publicKeyPem,
        apiBaseUrl: fixture.apiBaseUrl,
      });
      const proofFor = (version: string) => async (): Promise<NodeUpdateProof> => ({
        version,
        planeVersion: version,
        resident: 'not-declared',
        available: null,
        inventory: { outcome: 'ok', errors: 0 },
      });

      /* Before first update receipt, freshness is unavailable (no network I/O) rather than unbound. */
      const initialFreshness = await readNodeEngineFreshness({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
      });
      expect(initialFreshness.status).toBe('unavailable');
      expect(initialFreshness.detail).toContain('signed GitHub Releases');

      /* Dry-run check verifies signature and reports available without downloading tarball. */
      const checked = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'check' },
        verify: proofFor('0.294.1'),
      });
      expect(checked.status).toBe('available');
      expect(checked.target?.version).toBe('0.295.0');
      expect(checked.target?.releaseDigest).toBe(fixture.archiveSha256);

      /* Apply downloads via 302 redirect, checks SHA-256, and hands the archive to nodeSurfaceApply. */
      let appliedArchiveBytes: Uint8Array | null = null;
      const updated = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        apply: async (applyInput) => {
          appliedArchiveBytes = await readFile(
            path.join(applyInput.suiteRoot, fixture.archiveName),
          );
          await setInstalledGeneration(node.paths.libraryRoot, applyInput.version);
          return { ok: true, detail: 'installed fixture candidate' };
        },
        previousWriters: { processTable: async () => [] },
        verify: proofFor('0.295.0'),
      });
      expect(updated.status).toBe('updated');
      expect(updated.observedVersion).toBe('0.295.0');
      expect(updated.selfVerification).toBe('verified');
      expect(appliedArchiveBytes).not.toBeNull();
      expect(sha256Hex(appliedArchiveBytes ?? new Uint8Array())).toBe(
        fixture.archiveSha256,
      );

      /* After apply, local freshness reflects the verified receipt as current without network I/O. */
      const afterFreshness = await readNodeEngineFreshness({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
      });
      expect(afterFreshness.status).toBe('current');
      expect(afterFreshness.authorityVersion).toBe('0.295.0');

      /* Re-running reports current. */
      const current = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        verify: proofFor('0.295.0'),
      });
      expect(current.status).toBe('current');
      expect(current.selfVerification).toBe('verified');
    } finally {
      fixture.server.stop(true);
    }
  });

  test('negative controls refuse bad signature, tampered archive, missing sig, downgrade and insecure URL', async () => {
    /* 1. Invalid Ed25519 signature */
    const badSig = createSignedGithubReleaseFixture({
      version: '0.295.0',
      tamperSignature: true,
    });
    try {
      const node = await createUnboundNode({
        installedVersion: '0.294.1',
        publicKeyPem: badSig.publicKeyPem,
        apiBaseUrl: badSig.apiBaseUrl,
      });
      const result = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'check' },
      });
      expect(result.status).toBe('unavailable');
      expect(result.detail).toContain('invalid-signature');
    } finally {
      badSig.server.stop(true);
    }

    /* 2. Tampered tarball checksum mismatch */
    const badTarball = createSignedGithubReleaseFixture({
      version: '0.295.0',
      tamperArchive: true,
    });
    try {
      const node = await createUnboundNode({
        installedVersion: '0.294.1',
        publicKeyPem: badTarball.publicKeyPem,
        apiBaseUrl: badTarball.apiBaseUrl,
      });
      let applyCalled = false;
      const result = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        apply: async () => {
          applyCalled = true;
          return { ok: true, detail: 'must not run' };
        },
      });
      expect(result.status).toBe('failed');
      expect(result.detail).toContain('checksum-mismatch');
      expect(applyCalled).toBeFalse();
    } finally {
      badTarball.server.stop(true);
    }

    /* 3. Missing SHA256SUMS.sig asset */
    const missingSig = createSignedGithubReleaseFixture({
      version: '0.295.0',
      omitSignatureAsset: true,
    });
    try {
      const node = await createUnboundNode({
        installedVersion: '0.294.1',
        publicKeyPem: missingSig.publicKeyPem,
        apiBaseUrl: missingSig.apiBaseUrl,
      });
      const result = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'check' },
      });
      expect(result.status).toBe('unavailable');
      expect(result.detail).toContain('source-missing');
    } finally {
      missingSig.server.stop(true);
    }

    /* 4. Origin behind installed version refuses downgrade */
    const behind = createSignedGithubReleaseFixture({ version: '0.294.0' });
    try {
      const node = await createUnboundNode({
        installedVersion: '0.294.1',
        publicKeyPem: behind.publicKeyPem,
        apiBaseUrl: behind.apiBaseUrl,
      });
      const result = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
      });
      expect(result.status).toBe('origin-behind');
    } finally {
      behind.server.stop(true);
    }

    /* 5. Non-loopback plain HTTP apiBaseUrl is refused */
    const insecureSource = NodeUpdateSourceSchema.parse({
      kind: 'github-releases',
      repository: 'example/devkit',
      apiBaseUrl: 'http://api.example.invalid',
    });
    if (insecureSource.kind !== 'github-releases')
      throw new Error('expected github-releases');
    await expect(
      readGithubReleaseHead({
        source: insecureSource,
      }),
    ).rejects.toThrow('node-update-source-insecure');
  });

  /* A consumer update to a named version is bound to that version's own signed release. */
  test('a named version is read from its own release tag, and a tag that is not there is refused', async () => {
    const fixture = createSignedGithubReleaseFixture({ version: '0.295.0' });
    try {
      const root = await tempRoot('github-release-tag-');
      const publicKeyFile = path.join(root, 'release-public.pem');
      await writeFile(publicKeyFile, fixture.publicKeyPem);
      const source = NodeUpdateSourceSchema.parse({
        kind: 'github-releases',
        repository: 'example/devkit',
        apiBaseUrl: fixture.apiBaseUrl,
        publicKeyFile,
      });
      if (source.kind !== 'github-releases') throw new Error('expected github-releases');
      const head = await readGithubReleaseHead({ source, version: '0.295.0' });
      expect({ version: head.version, sha256: head.archiveSha256 }).toEqual({
        version: '0.295.0',
        sha256: fixture.archiveSha256,
      });
      await expect(readGithubReleaseHead({ source, version: '0.296.0' })).rejects.toThrow(
        'source-missing',
      );
    } finally {
      fixture.server.stop(true);
    }
  });

  test('devkit source CLI configures --github-releases', async () => {
    const fixture = createSignedGithubReleaseFixture({ version: '0.295.0' });
    try {
      const node = await createUnboundNode({
        installedVersion: '0.294.1',
        publicKeyPem: fixture.publicKeyPem,
        apiBaseUrl: fixture.apiBaseUrl,
      });
      const out: string[] = [];
      const code = await runDevkitCli({
        args: [
          'source',
          '--github-releases',
          'example/devkit',
          '--public-key',
          node.keyFile,
          '--json',
        ],
        stdout: (text) => out.push(text),
        stderr: () => {},
        location: {
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
        },
      });
      expect(code).toBe(0);
      const parsed = JSON.parse(out.join(''));
      expect(parsed.status).toBe('configured');
      expect(parsed.source).toEqual({
        kind: 'github-releases',
        repository: 'example/devkit',
        publicKeyFile: node.keyFile,
      });
    } finally {
      fixture.server.stop(true);
    }
  });
});

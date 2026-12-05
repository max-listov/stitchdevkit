import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { parseDevkitVerifyArgs } from '../src/consumer-verify-args.ts';
import { InstalledReleaseRefusal } from '../src/installed-release-refusal.ts';
import {
  resolveSignedReleasePublicKeyPem,
  SIGNED_RELEASE_KEY_ENV,
  verifySignedNpmConsumerRelease,
} from '../src/signed-npm-release.ts';

const temp = temporaryRoots();
const VERIFY_CLI = path.resolve(import.meta.dir, '../src/consumer-verify-cli.ts');
const TEST_VERSION = '0.303.0';
const ARCHIVE_NAME = `stitchdevkit-${TEST_VERSION}.tgz`;
const TAMPERED_INTEGRITY = `sha512-${'B'.repeat(86)}==`;

const refusalCode = (promise: Promise<unknown>) =>
  promise.then(
    () => 'accepted',
    (error: unknown) =>
      error instanceof InstalledReleaseRefusal ? error.code : String(error),
  );

function generateEd25519KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    privateKey,
    publicKeySha256: sha256Hex(publicKey.export({ format: 'der', type: 'spki' })),
  };
}

function makeLockfile(version: string, integrity: string): string {
  return `${JSON.stringify(
    {
      lockfileVersion: 1,
      workspaces: {
        '': {
          name: 'fixture-consumer',
          devDependencies: {
            stitchdevkit: version,
          },
        },
      },
      packages: {
        stitchdevkit: [`stitchdevkit@${version}`, '', {}, integrity],
      },
    },
    null,
    2,
  )}\n`;
}

async function createMultiBoundaryConsumer(options: {
  version?: string;
  rootIntegrity: string;
  releaseIntegrity?: string;
  includeLegacyReceipt?: boolean;
}): Promise<string> {
  const version = options.version ?? TEST_VERSION;
  const root = await temp('signed-npm-consumer-');
  await mkdir(path.join(root, 'node_modules/stitchdevkit'), { recursive: true });
  await mkdir(path.join(root, 'scripts/release/node_modules/stitchdevkit'), {
    recursive: true,
  });

  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'fixture-consumer',
        private: true,
        devDependencies: { stitchdevkit: version },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(root, 'bun.lock'),
    makeLockfile(version, options.rootIntegrity),
  );
  await writeFile(
    path.join(root, 'node_modules/stitchdevkit/package.json'),
    `${JSON.stringify({ name: 'stitchdevkit', version })}\n`,
  );

  await writeFile(
    path.join(root, 'scripts/release/package.json'),
    `${JSON.stringify(
      {
        name: 'fixture-consumer-release',
        private: true,
        devDependencies: { stitchdevkit: version },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(root, 'scripts/release/bun.lock'),
    makeLockfile(version, options.releaseIntegrity ?? options.rootIntegrity),
  );
  await writeFile(
    path.join(root, 'scripts/release/node_modules/stitchdevkit/package.json'),
    `${JSON.stringify({ name: 'stitchdevkit', version })}\n`,
  );

  if (options.includeLegacyReceipt) {
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await writeFile(
      path.join(root, '.devkit/dependencies.json'),
      `${JSON.stringify({ schemaVersion: 6 })}\n`,
    );
  }
  return root;
}

interface MockReleaseServer {
  apiBaseUrl: string;
  archiveBytes: Uint8Array;
  archiveSha256: string;
  archiveIntegrity: string;
  receivedAuthHeaders: Array<{ pathname: string; authorization: string | null }>;
  stop: () => void;
}

function startSignedReleaseServer(options: {
  privateKey: ReturnType<typeof generateEd25519KeyPair>['privateKey'];
  archiveContent?: Uint8Array;
  servedArchiveBytes?: Uint8Array;
  tamperSignature?: boolean;
  repository?: string;
  version?: string;
}): MockReleaseServer {
  const version = options.version ?? TEST_VERSION;
  const repository = options.repository ?? 'acme/stitchdevkit';
  const archiveName = `stitchdevkit-${version}.tgz`;
  const archiveBytes =
    options.archiveContent ??
    new TextEncoder().encode(`signed-devkit-archive-${version}`);
  const archiveSha256 = sha256Hex(archiveBytes);
  const archiveIntegrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;
  const sumsBytes = new TextEncoder().encode(`${archiveSha256}  ${archiveName}\n`);
  const signature = Buffer.from(sign(null, sumsBytes, options.privateKey));
  if (options.tamperSignature) {
    signature[0] = (signature[0] ?? 0) ^ 0xff;
  }
  const servedArchive = options.servedArchiveBytes ?? archiveBytes;
  const receivedAuthHeaders: Array<{ pathname: string; authorization: string | null }> =
    [];

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const url = new URL(request.url);
      receivedAuthHeaders.push({
        pathname: url.pathname,
        authorization: request.headers.get('authorization'),
      });
      const origin = url.origin;
      if (url.pathname === `/repos/${repository}/releases/tags/v${version}`) {
        return Response.json({
          tag_name: `v${version}`,
          assets: [
            {
              name: 'SHA256SUMS',
              browser_download_url: `${origin}/assets/SHA256SUMS`,
              size: sumsBytes.byteLength,
            },
            {
              name: 'SHA256SUMS.sig',
              browser_download_url: `${origin}/assets/SHA256SUMS.sig`,
              size: signature.byteLength,
            },
            {
              name: archiveName,
              browser_download_url: `${origin}/assets/${archiveName}`,
              size: servedArchive.byteLength,
            },
          ],
        });
      }
      if (url.pathname === '/assets/SHA256SUMS') {
        return new Response(Buffer.from(sumsBytes));
      }
      if (url.pathname === '/assets/SHA256SUMS.sig') {
        return new Response(signature);
      }
      if (url.pathname === `/assets/${archiveName}`) {
        return new Response(Buffer.from(servedArchive));
      }
      return new Response('Not found', { status: 404 });
    },
  });

  return {
    apiBaseUrl: `http://127.0.0.1:${server.port}`,
    archiveBytes,
    archiveSha256,
    archiveIntegrity,
    receivedAuthHeaders,
    stop: () => server.stop(true),
  };
}

describe('hosted CI signed npm release verification (devkit-verify --signed-release)', () => {
  test('positive control: accepts a multi-boundary npm consumer via API and CLI (env key and --release-key file)', async () => {
    const keys = generateEd25519KeyPair();
    const server = startSignedReleaseServer({ privateKey: keys.privateKey });
    try {
      const root = await createMultiBoundaryConsumer({
        rootIntegrity: server.archiveIntegrity,
      });

      const verified = await verifySignedNpmConsumerRelease({
        root,
        publicKeyPem: keys.publicKeyPem,
        repository: 'acme/stitchdevkit',
        githubApiBaseUrl: server.apiBaseUrl,
        githubToken: 'test-gh-token',
      });
      expect(verified).toMatchObject({
        source: 'npm',
        version: TEST_VERSION,
        integrity: server.archiveIntegrity,
        packageFiles: ['package.json', 'scripts/release/package.json'],
        signedRelease: {
          repository: 'acme/stitchdevkit',
          tagName: `v${TEST_VERSION}`,
          archiveName: ARCHIVE_NAME,
          archiveSha256: server.archiveSha256,
          archiveIntegrity: server.archiveIntegrity,
          publicKeySha256: keys.publicKeySha256,
        },
      });
      expect(
        server.receivedAuthHeaders.find(
          (entry) =>
            entry.pathname === `/repos/acme/stitchdevkit/releases/tags/v${TEST_VERSION}`,
        )?.authorization,
      ).toBe('Bearer test-gh-token');

      // CLI with STITCHDEVKIT_RELEASE_PUBLIC_KEY env var
      const cliEnv = await runProcess(
        [
          process.execPath,
          VERIFY_CLI,
          '--signed-release',
          '--repo',
          'acme/stitchdevkit',
          '--github-api-base',
          server.apiBaseUrl,
          root,
        ],
        root,
        {
          timeoutMs: 30_000,
          environmentWith: {
            [SIGNED_RELEASE_KEY_ENV]: keys.publicKeyPem,
          },
        },
      );
      expect(cliEnv.exitCode, cliEnv.stderr).toBe(0);
      expect(JSON.parse(cliEnv.stdout)).toMatchObject({
        source: 'npm',
        version: TEST_VERSION,
        integrity: server.archiveIntegrity,
        signedRelease: {
          repository: 'acme/stitchdevkit',
          tagName: `v${TEST_VERSION}`,
          archiveSha256: server.archiveSha256,
        },
      });

      // CLI with explicit --release-key file (positional root before flags)
      const keyDir = await temp('signed-npm-key-');
      const keyFile = path.join(keyDir, 'release-public.pem');
      await writeFile(keyFile, keys.publicKeyPem);
      const cliFile = await runProcess(
        [
          process.execPath,
          VERIFY_CLI,
          root,
          '--signed-release',
          '--release-key',
          keyFile,
          '--repo',
          'acme/stitchdevkit',
          '--github-api-base',
          server.apiBaseUrl,
        ],
        root,
        { timeoutMs: 30_000 },
      );
      expect(cliFile.exitCode, cliFile.stderr).toBe(0);
      expect(JSON.parse(cliFile.stdout)).toMatchObject({
        source: 'npm',
        version: TEST_VERSION,
        signedRelease: { publicKeySha256: keys.publicKeySha256 },
      });
    } finally {
      server.stop();
    }
  });

  test('negative controls: refuses wrong public key, tampered signature, tampered archive, or tampered integrity in any lockfile boundary', async () => {
    const keys = generateEd25519KeyPair();
    const foreignKeys = generateEd25519KeyPair();
    const validServer = startSignedReleaseServer({ privateKey: keys.privateKey });
    const badSigServer = startSignedReleaseServer({
      privateKey: keys.privateKey,
      tamperSignature: true,
    });
    const badArchiveServer = startSignedReleaseServer({
      privateKey: keys.privateKey,
      servedArchiveBytes: new TextEncoder().encode('tampered-tarball-bytes'),
    });

    try {
      const cleanRoot = await createMultiBoundaryConsumer({
        rootIntegrity: validServer.archiveIntegrity,
      });

      // 1. Wrong public key
      expect(
        await refusalCode(
          verifySignedNpmConsumerRelease({
            root: cleanRoot,
            publicKeyPem: foreignKeys.publicKeyPem,
            repository: 'acme/stitchdevkit',
            githubApiBaseUrl: validServer.apiBaseUrl,
          }),
        ),
      ).toBe('release-signature-invalid');

      // CLI exits non-zero on wrong key
      const cliWrongKey = await runProcess(
        [
          process.execPath,
          VERIFY_CLI,
          '--signed-release',
          '--repo',
          'acme/stitchdevkit',
          '--github-api-base',
          validServer.apiBaseUrl,
          cleanRoot,
        ],
        cleanRoot,
        {
          timeoutMs: 30_000,
          environmentWith: {
            [SIGNED_RELEASE_KEY_ENV]: foreignKeys.publicKeyPem,
          },
        },
      );
      expect(cliWrongKey.exitCode).not.toBe(0);

      // 2. Tampered SHA256SUMS.sig
      expect(
        await refusalCode(
          verifySignedNpmConsumerRelease({
            root: cleanRoot,
            publicKeyPem: keys.publicKeyPem,
            repository: 'acme/stitchdevkit',
            githubApiBaseUrl: badSigServer.apiBaseUrl,
          }),
        ),
      ).toBe('release-signature-invalid');

      // 3. Tampered downloaded archive bytes (SHA-256 differs from signed SHA256SUMS)
      expect(
        await refusalCode(
          verifySignedNpmConsumerRelease({
            root: cleanRoot,
            publicKeyPem: keys.publicKeyPem,
            repository: 'acme/stitchdevkit',
            githubApiBaseUrl: badArchiveServer.apiBaseUrl,
          }),
        ),
      ).toBe('archive-mismatch');

      // 4. Tampered integrity in root bun.lock (and release bun.lock)
      const tamperedRootLock = await createMultiBoundaryConsumer({
        rootIntegrity: TAMPERED_INTEGRITY,
      });
      expect(
        await refusalCode(
          verifySignedNpmConsumerRelease({
            root: tamperedRootLock,
            publicKeyPem: keys.publicKeyPem,
            repository: 'acme/stitchdevkit',
            githubApiBaseUrl: validServer.apiBaseUrl,
          }),
        ),
      ).toBe('npm-lockfile-mismatch');

      // 5. Tampered integrity ONLY in standalone scripts/release/bun.lock while root bun.lock matches signed release
      const tamperedNestedLock = await createMultiBoundaryConsumer({
        rootIntegrity: validServer.archiveIntegrity,
        releaseIntegrity: TAMPERED_INTEGRITY,
      });
      expect(
        await refusalCode(
          verifySignedNpmConsumerRelease({
            root: tamperedNestedLock,
            publicKeyPem: keys.publicKeyPem,
            repository: 'acme/stitchdevkit',
            githubApiBaseUrl: validServer.apiBaseUrl,
          }),
        ),
      ).toBe('npm-lockfile-mismatch');

      // 6. Legacy .devkit/dependencies.json present
      const legacyRoot = await createMultiBoundaryConsumer({
        rootIntegrity: validServer.archiveIntegrity,
        includeLegacyReceipt: true,
      });
      expect(
        await refusalCode(
          verifySignedNpmConsumerRelease({
            root: legacyRoot,
            publicKeyPem: keys.publicKeyPem,
            repository: 'acme/stitchdevkit',
            githubApiBaseUrl: validServer.apiBaseUrl,
          }),
        ),
      ).toBe('receipt-layout');

      // 7. Invalid / non-Ed25519 key PEM
      expect(
        await refusalCode(
          verifySignedNpmConsumerRelease({
            root: cleanRoot,
            publicKeyPem: 'not-a-pem',
            repository: 'acme/stitchdevkit',
            githubApiBaseUrl: validServer.apiBaseUrl,
          }),
        ),
      ).toBe('signed-release-key-invalid');

      // 8. Missing external key (never falls back to an embedded key)
      expect(await refusalCode(resolveSignedReleasePublicKeyPem({ env: {} }))).toBe(
        'signed-release-key-required',
      );
    } finally {
      validServer.stop();
      badSigServer.stop();
      badArchiveServer.stop();
    }
  });

  test('CLI argument parser validates --signed-release flags and rejects conflicting or unknown options', async () => {
    expect(parseDevkitVerifyArgs(['--help'])).toEqual({ mode: 'help' });
    expect(parseDevkitVerifyArgs(['--signed-release', '.'])).toEqual({
      mode: 'signed-release',
      consumerRoot: '.',
      repository: 'max-listov/stitchdevkit',
    });
    expect(() => parseDevkitVerifyArgs(['--gate', '--signed-release'])).toThrow(
      'mutually exclusive',
    );
    expect(() =>
      parseDevkitVerifyArgs(['--trust-key', 'k.pem', '--signed-release']),
    ).toThrow('mutually exclusive');
    expect(() => parseDevkitVerifyArgs(['--release-key', 'k.pem'])).toThrow(
      'require --signed-release',
    );
    expect(() => parseDevkitVerifyArgs(['--unknown'])).toThrow('Unknown option');
    expect(() => parseDevkitVerifyArgs(['a', 'b'])).toThrow('Unexpected extra argument');

    const help = await runProcess(
      [process.execPath, VERIFY_CLI, '--help'],
      process.cwd(),
      {
        timeoutMs: 15_000,
      },
    );
    expect(help.exitCode, help.stderr).toBe(0);
    expect(help.stdout).toContain('--signed-release');
    expect(help.stdout).toContain('--release-key');
  });
});

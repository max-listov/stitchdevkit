import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type CliBuildManifest, type CliTrustRoot, signCliManifest } from 'stitchkit/cli';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  defineReleaseArtifactChannel,
  type ReleaseArtifactChannel,
} from '../src/artifact-channel/contract.ts';
import {
  artifactDeliveryProblems,
  createArtifactDeliveryProbe,
  measureArtifactAsset,
  verifyArtifactDelivery,
} from '../src/artifact-channel/delivery.ts';
import {
  type ArtifactPublishContext,
  assertOwnerOnlyFile,
  publishArtifactFromRepository,
  publishDeployedArtifact,
  readOwnerOnlySecret,
} from '../src/artifact-channel/publish.ts';
import type { ReleaseProbeContext } from '../src/contract/adapters.ts';
import { portableProject } from './fixtures/portable-project.ts';

const temp = temporaryRoots();
const GZIP_PAYLOAD = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);

function createSigningPair(): {
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly trust: CliTrustRoot;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'test-ed25519-key';
  return {
    keyId,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    trust: {
      keys: {
        [keyId]: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    },
  };
}

function createSignedManifest(
  origin: string,
  version: string,
  commit: string,
  signing: ReturnType<typeof createSigningPair>,
  overrides?: Partial<CliBuildManifest>,
): CliBuildManifest {
  const base: CliBuildManifest = {
    name: 'example-cli',
    version,
    commit,
    builtAt: '2026-12-03T00:00:00.000Z',
    assets: [
      {
        platform: 'linux',
        arch: 'x64',
        url: `${origin}/cli/channels/stable/example-cli-linux-x64.gz`,
        compression: 'gzip',
        size: GZIP_PAYLOAD.byteLength,
        sha256: '1'.repeat(64),
      },
    ],
    ...overrides,
  };
  return {
    ...base,
    signature: signCliManifest(base, {
      keyId: signing.keyId,
      privateKey: signing.privateKeyPem,
    }),
  };
}

async function createBareRepoFixture(root: string): Promise<{
  readonly bareRepo: string;
  readonly shaV1: string;
  readonly shaV2: string;
}> {
  const work = path.join(root, 'work');
  const bareRepo = path.join(root, 'repo.git');
  await mkdir(work, { recursive: true });
  await requireProcess(['git', 'init', '-q', '--bare', bareRepo], root);
  await requireProcess(['git', 'init', '-q', '-b', 'main'], work);
  await requireProcess(['git', 'config', 'user.email', 'ci@example.com'], work);
  await requireProcess(['git', 'config', 'user.name', 'CI'], work);
  await writeFile(path.join(work, '.gitignore'), '.devkit/archives/\n');
  await writeFile(path.join(work, 'version.txt'), '1.0.0\n');
  await requireProcess(['git', 'add', '.'], work);
  await requireProcess(['git', 'commit', '-q', '-m', 'v1'], work);
  const shaV1 = (await requireProcess(['git', 'rev-parse', 'HEAD'], work)).trim();

  await writeFile(path.join(work, 'version.txt'), '1.1.0\n');
  await requireProcess(['git', 'add', 'version.txt'], work);
  await requireProcess(['git', 'commit', '-q', '-m', 'v2'], work);
  const shaV2 = (await requireProcess(['git', 'rev-parse', 'HEAD'], work)).trim();

  await requireProcess(['git', 'remote', 'add', 'origin', bareRepo], work);
  await requireProcess(['git', 'push', '-q', 'origin', 'main'], work);
  return { bareRepo, shaV1, shaV2 };
}

describe('assertOwnerOnlyFile and readOwnerOnlySecret', () => {
  test('accepts 0600 regular file and refuses group/other modes, symlinks, directories and empty values', async () => {
    const root = await temp('artifact-secret-');
    const goodFile = path.join(root, 'good.secret');
    await writeFile(goodFile, '  super-secret-value\n', { mode: 0o600 });
    await chmod(goodFile, 0o600);

    await assertOwnerOnlyFile(goodFile);
    expect(await readOwnerOnlySecret(goodFile)).toBe('super-secret-value');

    // Group/other permissions rejected
    for (const badMode of [0o644, 0o640, 0o604]) {
      const badFile = path.join(root, `mode-${badMode.toString(8)}.secret`);
      await writeFile(badFile, 'token', { mode: 0o600 });
      await chmod(badFile, badMode);
      await expect(assertOwnerOnlyFile(badFile)).rejects.toThrow(
        /group and other permissions must be 0/,
      );
    }

    // Symlink pointing to a 0600 file must be rejected (lstat, not stat)
    const linkFile = path.join(root, 'link.secret');
    await symlink(goodFile, linkFile);
    await expect(assertOwnerOnlyFile(linkFile)).rejects.toThrow(/symbolic link/);

    // Directory rejected
    const dirPath = path.join(root, 'secret-dir');
    await mkdir(dirPath, { mode: 0o700 });
    await expect(assertOwnerOnlyFile(dirPath)).rejects.toThrow(/regular file/);

    // Relative path rejected
    await expect(assertOwnerOnlyFile('relative.secret')).rejects.toThrow(/absolute/);

    // Empty secret value rejected
    const emptyFile = path.join(root, 'empty.secret');
    await writeFile(emptyFile, '   \n\t  ', { mode: 0o600 });
    await chmod(emptyFile, 0o600);
    await expect(readOwnerOnlySecret(emptyFile)).rejects.toThrow(/empty/);
  });
});

describe('publishArtifactFromRepository and publishDeployedArtifact', () => {
  test('enforces secret pre-flight, env isolation, redaction, archive copy and scratch cleanup', async () => {
    const root = await temp('artifact-publish-');
    const { bareRepo, shaV2 } = await createBareRepoFixture(root);
    const releaseRoot = path.join(root, 'release');
    await mkdir(path.join(releaseRoot, '.devkit/archives'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.devkit/archives/vendor.tgz'),
      'archive-bytes',
    );

    const distributionDir = path.join(root, 'dist');
    await mkdir(distributionDir, { recursive: true });

    const markerLog = path.join(root, 'invocations.log');
    const installScript = path.join(root, 'install.ts');
    await writeFile(
      installScript,
      [
        "import { appendFileSync, existsSync } from 'node:fs';",
        "import path from 'node:path';",
        `const logFile = ${JSON.stringify(markerLog)};`,
        'const hasArchive = existsSync(path.join(process.cwd(), ".devkit/archives/vendor.tgz"));',
        'const hasToken = "PUBLISH_TOKEN" in process.env;',
        'const hasKeyPath = "SIGNING_KEY_FILE" in process.env;',
        'appendFileSync(logFile, "install:" + process.cwd() + ":archive=" + hasArchive + ":token=" + hasToken + ":key=" + hasKeyPath + "\\n");',
      ].join('\n'),
    );

    const publishScript = path.join(root, 'publish.ts');
    await writeFile(
      publishScript,
      [
        "import { appendFileSync } from 'node:fs';",
        `const logFile = ${JSON.stringify(markerLog)};`,
        'const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: process.cwd() });',
        'const gitDirty = new TextDecoder().decode(status.stdout).trim();',
        'appendFileSync(logFile, "publish:" + process.cwd() + ":dirty=" + gitDirty + ":hasToken=" + Boolean(process.env.PUBLISH_TOKEN) + ":hasKey=" + Boolean(process.env.SIGNING_KEY_FILE) + "\\n");',
        'console.log("line-1");',
        'console.log("leaked-in-stdout " + String(process.env.PUBLISH_TOKEN));',
        'if (process.env.FAIL_PUBLISH === "1") {',
        '  console.error("failed with " + String(process.env.PUBLISH_TOKEN));',
        '  process.exit(1);',
        '}',
      ].join('\n'),
    );

    const context: ArtifactPublishContext = {
      sha: shaV2,
      releaseRoot,
      project: {
        repositoryRoot: bareRepo,
        commands: {
          sourceInstall: {
            executable: process.execPath,
            args: [installScript],
          },
        },
      },
    };

    const secretValue = 'top-secret-publish-token-xyz';
    const badPermSecret = path.join(root, 'bad-perm.secret');
    await writeFile(badPermSecret, secretValue, { mode: 0o600 });
    await chmod(badPermSecret, 0o644);

    // 1. 0644 secret fails BEFORE creating scratch or running install/publish
    await expect(
      publishArtifactFromRepository(context, {
        baseUrl: 'https://api.example.com',
        distributionDir,
        command: [process.execPath, publishScript],
        secrets: { PUBLISH_TOKEN: { file: badPermSecret, as: 'value' } },
      }),
    ).rejects.toThrow(/group and other permissions must be 0/);
    expect(await lstat(markerLog).catch(() => null)).toBeNull();

    // 2. Valid 0600 secrets succeed, isolate install env, copy archives, redact stdout tail, and clean scratch
    const goodSecret = path.join(root, 'good.secret');
    await writeFile(goodSecret, `${secretValue}\n`, { mode: 0o600 });
    await chmod(goodSecret, 0o600);
    const keyFile = path.join(root, 'signing.pem');
    await writeFile(keyFile, 'PEM-BODY', { mode: 0o600 });
    await chmod(keyFile, 0o600);

    const reported: string[] = [];
    await publishArtifactFromRepository(
      context,
      {
        baseUrl: 'https://api.example.com',
        distributionDir,
        command: [process.execPath, publishScript],
        secrets: {
          PUBLISH_TOKEN: { file: goodSecret, as: 'value' },
          SIGNING_KEY_FILE: { file: keyFile, as: 'path' },
        },
      },
      { report: (line) => reported.push(line) },
    );

    const logLines = (await readFile(markerLog, 'utf8')).trim().split('\n');
    expect(logLines).toHaveLength(2);
    expect(logLines[0]).toContain('archive=true:token=false:key=false');
    expect(logLines[1]).toContain('dirty=:hasToken=true:hasKey=true');

    // Scratch root was removed after success
    const sourceCwd = logLines[0]?.split(':')[1] ?? '';
    expect(sourceCwd.endsWith('/source')).toBe(true);
    expect(await lstat(path.dirname(sourceCwd)).catch(() => null)).toBeNull();

    // Secret value was redacted from reported stdout tail
    expect(reported.join('\n')).toContain('[REDACTED]');
    expect(reported.join('\n')).not.toContain(secretValue);

    // 3. Secret value in argv is refused before spawning publish command
    await expect(
      publishArtifactFromRepository(context, {
        baseUrl: 'https://api.example.com',
        distributionDir,
        command: [process.execPath, publishScript, '--token', secretValue],
        secrets: { PUBLISH_TOKEN: { file: goodSecret, as: 'value' } },
      }),
    ).rejects.toThrow(/secret value must not appear in command argv/);

    // 4. Failing publish command redacts secret from thrown error AND removes scratch
    let caughtError: Error | null = null;
    try {
      await publishArtifactFromRepository(context, {
        baseUrl: 'https://api.example.com',
        distributionDir,
        command: [process.execPath, publishScript],
        env: { FAIL_PUBLISH: '1' },
        secrets: { PUBLISH_TOKEN: { file: goodSecret, as: 'value' } },
      });
    } catch (error) {
      caughtError = error instanceof Error ? error : new Error(String(error));
    }
    expect(caughtError).not.toBeNull();
    expect(caughtError?.message).toContain('[REDACTED]');
    expect(caughtError?.message).not.toContain(secretValue);

    const afterFailLines = (await readFile(markerLog, 'utf8')).trim().split('\n');
    const failedSourceCwd = afterFailLines.at(-1)?.split(':')[1] ?? '';
    expect(await lstat(path.dirname(failedSourceCwd)).catch(() => null)).toBeNull();
  });

  test('publishDeployedArtifact refuses downgrades, skips current and verifies post-publish manifest', async () => {
    const root = await temp('artifact-publish-deployed-');
    const { bareRepo, shaV1, shaV2 } = await createBareRepoFixture(root);
    const releaseRoot = path.join(root, 'release');
    const distributionDir = path.join(root, 'dist');
    await mkdir(releaseRoot, { recursive: true });
    await mkdir(distributionDir, { recursive: true });

    const signing = createSigningPair();
    let liveManifest: CliBuildManifest | null = createSignedManifest(
      'https://api.example.com',
      '1.0.0',
      shaV1,
      signing,
    );
    let publishCalls = 0;

    const noopScript = path.join(root, 'noop.ts');
    await writeFile(noopScript, 'console.log("ok");\n');
    const publishMarker = path.join(root, 'published-version.txt');
    const publishScript = path.join(root, 'write-version.ts');
    await writeFile(
      publishScript,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        `const out = ${JSON.stringify(publishMarker)};`,
        'const version = readFileSync("version.txt", "utf8").trim();',
        'writeFileSync(out, version);',
      ].join('\n'),
    );

    const mockFetch = async () => {
      // Simulate server reading the published version written by publishScript
      const writtenVersion = await readFile(publishMarker, 'utf8').catch(() => null);
      if (writtenVersion !== null) {
        liveManifest = createSignedManifest(
          'https://api.example.com',
          writtenVersion.trim(),
          shaV2,
          signing,
        );
      }
      if (!liveManifest) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(liveManifest), { status: 200 });
    };

    const channel = defineReleaseArtifactChannel({
      id: 'cli',
      artifactName: 'example-cli',
      label: 'CLI',
      manifestUrl: 'https://api.example.com/cli/manifest.json',
      readDeployedCommit: async () => shaV1,
      versionAt: async (sha) => (sha === shaV1 ? '0.9.0' : '1.1.0'),
      manualRecovery: 'bun run cli:publish',
      publication: {
        baseUrl: 'https://api.example.com',
        distributionDir,
        command: () => {
          publishCalls += 1;
          return [process.execPath, publishScript];
        },
      },
    });

    const baseContext = (sha: string): ArtifactPublishContext => ({
      sha,
      releaseRoot,
      project: {
        repositoryRoot: bareRepo,
        commands: {
          sourceInstall: { executable: process.execPath, args: [noopScript] },
        },
      },
    });

    // Older version on a different commit refuses with 0 publish runs
    await expect(
      publishDeployedArtifact(
        baseContext(shaV2),
        {
          ...channel,
          versionAt: async () => '0.9.0',
        },
        { fetch: mockFetch },
      ),
    ).rejects.toThrow(/version only moves forward/);
    expect(publishCalls).toBe(0);

    // Same commit returns current with 0 publish runs
    const currentAction = await publishDeployedArtifact(
      baseContext(shaV1),
      { ...channel, versionAt: async () => '1.0.0' },
      { fetch: mockFetch },
    );
    expect(currentAction.kind).toBe('current');
    expect(publishCalls).toBe(0);

    // Newer version publishes and confirms live manifest advanced to 1.1.0
    const publishAction = await publishDeployedArtifact(baseContext(shaV2), channel, {
      fetch: mockFetch,
    });
    expect(publishAction.kind).toBe('publish');
    expect(publishCalls).toBe(1);

    // If channel stays stale after publishing a newer version, publishDeployedArtifact throws
    liveManifest = createSignedManifest(
      'https://api.example.com',
      '1.0.0',
      shaV1,
      signing,
    );
    await expect(
      publishDeployedArtifact(
        baseContext(shaV2),
        {
          ...channel,
          versionAt: async () => '2.0.0',
        },
        {
          fetch: async () =>
            new Response(
              JSON.stringify(
                createSignedManifest('https://api.example.com', '1.1.0', shaV1, signing),
              ),
              { status: 200 },
            ),
        },
      ),
    ).rejects.toThrow(/channel reports 1\.1\.0 after publishing 2\.0\.0/);
    expect(publishCalls).toBe(2);
  });
});

describe('artifactDeliveryProblems, measureArtifactAsset, verifyArtifactDelivery and createArtifactDeliveryProbe', () => {
  test('artifactDeliveryProblems validates schema, name, assets, signature/trust, status, content-type and gzip magic', () => {
    const signing = createSigningPair();
    const manifest = createSignedManifest(
      'https://api.example.com',
      '1.2.0',
      'a'.repeat(40),
      signing,
    );
    const firstAsset = manifest.assets[0];
    if (!firstAsset) throw new Error('Expected manifest asset');
    const assetUrl = firstAsset.url;

    // Valid signed manifest + valid gzip asset
    expect(
      artifactDeliveryProblems({
        manifest,
        expectedName: 'example-cli',
        measurements: new Map([
          [
            assetUrl,
            { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
          ],
        ]),
        trust: signing.trust,
      }),
    ).toEqual([]);

    // Missing signature rejected by default
    const unsigned = { ...manifest, signature: undefined };
    expect(
      artifactDeliveryProblems({
        manifest: unsigned,
        expectedName: 'example-cli',
        measurements: new Map([
          [
            assetUrl,
            { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
          ],
        ]),
      }),
    ).toContain('manifest has no signature');

    // Tampered signature rejected when trust root is supplied
    const tampered: CliBuildManifest = {
      ...manifest,
      version: '9.9.9',
    };
    const trustProblems = artifactDeliveryProblems({
      manifest: tampered,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
        ],
      ]),
      trust: signing.trust,
    });
    expect(trustProblems.some((line) => line.includes('signature rejected'))).toBe(true);

    // Empty assets array rejected
    const noAssets = { ...manifest, assets: [] };
    expect(
      artifactDeliveryProblems({
        manifest: noAssets,
        expectedName: 'example-cli',
        measurements: new Map(),
      }),
    ).toContain('manifest lists no downloadable assets');

    // JSON 200 and non-gzip bytes both reported naming linux-x64
    const jsonAssetProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          {
            status: 200,
            contentType: 'application/json; charset=utf-8',
            headBytes: new Uint8Array([0x7b, 0x22]),
          },
        ],
      ]),
    });
    expect(
      jsonAssetProblems.some(
        (line) => line.includes('linux-x64') && line.includes('JSON'),
      ),
    ).toBe(true);
    expect(
      jsonAssetProblems.some(
        (line) => line.includes('linux-x64') && line.includes('7b 22'),
      ),
    ).toBe(true);

    // Empty body reports <empty>
    const emptyBodyProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          {
            status: 200,
            contentType: 'application/octet-stream',
            headBytes: new Uint8Array(),
          },
        ],
      ]),
    });
    expect(emptyBodyProblems.some((line) => line.includes('<empty>'))).toBe(true);

    // 404 asset reported naming linux-x64
    const notFoundProblems = artifactDeliveryProblems({
      manifest,
      expectedName: 'example-cli',
      measurements: new Map([
        [
          assetUrl,
          { status: 404, contentType: 'text/plain', headBytes: new Uint8Array() },
        ],
      ]),
    });
    expect(
      notFoundProblems.some((line) => line.includes('linux-x64') && line.includes('404')),
    ).toBe(true);

    const gzipMeasured = new Map([
      [
        assetUrl,
        { status: 200, contentType: 'application/gzip', headBytes: GZIP_PAYLOAD },
      ],
    ]);
    expect(
      artifactDeliveryProblems({
        manifest,
        expectedName: 'other-cli',
        measurements: gzipMeasured,
      }),
    ).toContain(
      'manifest artifact name mismatch: expected other-cli, received example-cli',
    );
    expect(
      artifactDeliveryProblems({
        manifest: {
          ...manifest,
          assets: manifest.assets.map((asset) => ({ ...asset, compression: 'none' })),
        },
        expectedName: 'example-cli',
        measurements: gzipMeasured,
      }),
    ).toContain('linux-x64: compression is none, expected gzip');
    expect(
      artifactDeliveryProblems({
        manifest,
        expectedName: 'example-cli',
        measurements: new Map(),
      }),
    ).toContain(`linux-x64: missing HTTP measurement for ${assetUrl}`);
    const invalid = artifactDeliveryProblems({
      manifest: { name: 'example-cli' },
      expectedName: 'example-cli',
      measurements: gzipMeasured,
    });
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toStartWith('invalid manifest:');
  });

  test('live HTTP delivery probe lifecycle: activation publishes, rollback/recovery do not, and error modes fail closed', async () => {
    const root = await temp('artifact-delivery-http-');
    const { bareRepo, shaV1, shaV2 } = await createBareRepoFixture(root);
    const releaseRoot = path.join(root, 'release');
    const distributionDir = path.join(root, 'dist');
    await mkdir(releaseRoot, { recursive: true });
    await mkdir(distributionDir, { recursive: true });

    const signing = createSigningPair();

    type ServerMode =
      | 'published-v1'
      | 'published-v2'
      | 'unpublished-503'
      | 'other-503'
      | 'json-asset'
      | 'non-gzip-asset'
      | 'missing-asset'
      | 'chunked-1byte'
      | 'stall-manifest'
      | 'stall-asset';

    let mode: ServerMode = 'published-v1';

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const url = new URL(request.url);
        const origin = url.origin;

        if (url.pathname === '/cli/channels/stable/manifest.json') {
          if (mode === 'stall-manifest') {
            // sleeps: simulate an unresponsive manifest endpoint so the delivery timeout fires.
            await Bun.sleep(500);
            return new Response('late', { status: 200 });
          }
          if (mode === 'unpublished-503') {
            return new Response('CLI_CHANNEL_UNPUBLISHED', { status: 503 });
          }
          if (mode === 'other-503') {
            return new Response('upstream overloaded', { status: 503 });
          }
          const version = mode === 'published-v1' ? '1.0.0' : '1.1.0';
          const commit = mode === 'published-v1' ? shaV1 : shaV2;
          return new Response(
            JSON.stringify(createSignedManifest(origin, version, commit, signing)),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        if (url.pathname === '/cli/channels/stable/example-cli-linux-x64.gz') {
          if (mode === 'stall-asset') {
            const stalled = new ReadableStream<Uint8Array>({
              async start(controller) {
                // sleeps: hold asset body open after 200 headers so the asset timeout aborts the read.
                await Bun.sleep(500);
                controller.close();
              },
            });
            return new Response(stalled, {
              status: 200,
              headers: { 'content-type': 'application/gzip' },
            });
          }
          if (mode === 'missing-asset') {
            return new Response('not found', { status: 404 });
          }
          if (mode === 'json-asset') {
            return new Response('{"error":"not an archive"}', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (mode === 'non-gzip-asset') {
            return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            });
          }
          if (mode === 'chunked-1byte') {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([0x1f]));
                controller.enqueue(new Uint8Array([0x8b]));
                controller.enqueue(new Uint8Array([0x08]));
                controller.close();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'content-type': 'application/gzip' },
            });
          }
          return new Response(GZIP_PAYLOAD, {
            status: 200,
            headers: { 'content-type': 'application/gzip' },
          });
        }

        return new Response('not found', { status: 404 });
      },
    });

    try {
      const origin = server.url.origin;
      const manifestUrl = `${origin}/cli/channels/stable/manifest.json`;
      const assetUrl = `${origin}/cli/channels/stable/example-cli-linux-x64.gz`;

      // 1-byte chunks are assembled into 2 opening magic bytes
      mode = 'chunked-1byte';
      const measured = await measureArtifactAsset(assetUrl);
      expect(measured.status).toBe(200);
      expect(Array.from(measured.headBytes)).toEqual([0x1f, 0x8b]);

      // Matching vs non-matching 503
      mode = 'unpublished-503';
      expect(
        await verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        }),
      ).toBe('unpublished');

      mode = 'other-503';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        }),
      ).rejects.toThrow(/manifest returned 503, expected 200/);

      // JSON asset, non-gzip asset, 404 asset fail closed naming linux-x64
      mode = 'json-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          trust: signing.trust,
        }),
      ).rejects.toThrow(/linux-x64.*JSON/);

      mode = 'non-gzip-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          trust: signing.trust,
        }),
      ).rejects.toThrow(/linux-x64.*50 4b/);

      mode = 'missing-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          trust: signing.trust,
        }),
      ).rejects.toThrow(/linux-x64.*404/);

      // Stalled manifest and stalled asset abort promptly under short timeouts
      mode = 'stall-manifest';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          manifestTimeoutMs: 50,
        }),
      ).rejects.toThrow(/failed to read manifest/);

      mode = 'stall-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          assetTimeoutMs: 50,
        }),
      ).rejects.toThrow(/failed to read archive/);

      // Probe lifecycle with publication hook
      let publishInvocations = 0;
      const channel: ReleaseArtifactChannel = defineReleaseArtifactChannel({
        id: 'cli',
        artifactName: 'example-cli',
        label: 'CLI',
        manifestUrl,
        readDeployedCommit: async () => shaV1,
        versionAt: async (sha) => (sha === shaV1 ? '1.0.0' : '1.1.0'),
        manualRecovery: 'bun run cli:publish',
        unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        trust: signing.trust,
        publication: {
          baseUrl: origin,
          distributionDir,
          command: ['bun', 'run', 'cli:publish'],
        },
      });

      const makeProbeContext = (
        sha: string,
        activation: ReleaseProbeContext['activation'],
      ): ReleaseProbeContext => ({
        sha,
        releaseRoot,
        stateRoot: root,
        environment: {},
        processBindings: {},
        activation,
        project: {
          ...portableProject,
          repositoryRoot: bareRepo,
        },
      });

      // Activation on lagged channel publishes and passes
      mode = 'published-v1';
      const probe = createArtifactDeliveryProbe({
        id: 'cli-delivery',
        channel,
        publish: async () => {
          publishInvocations += 1;
          mode = 'published-v2';
          return { kind: 'publish', reason: 'published 1.1.0' };
        },
      });
      expect(probe.phase).toBe('public');

      await probe.verify(
        makeProbeContext(shaV2, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000001',
          activationId: '00000000-0000-4000-8000-000000000002',
          sha: shaV2,
          purpose: 'activation',
        }),
      );
      expect(publishInvocations).toBe(1);
      expect(String(mode)).toBe('published-v2');

      // Rollback to older shaV1 neither publishes nor fails the newer v2 channel
      await probe.verify(
        makeProbeContext(shaV1, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000003',
          activationId: '00000000-0000-4000-8000-000000000004',
          sha: shaV1,
          purpose: 'rollback',
        }),
      );
      expect(publishInvocations).toBe(1);

      // Recovery, missing activation, and mismatched activation.sha do NOT publish
      await probe.verify(
        makeProbeContext(shaV2, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000005',
          activationId: '00000000-0000-4000-8000-000000000006',
          sha: shaV2,
          purpose: 'recovery',
        }),
      );
      await probe.verify(makeProbeContext(shaV2, null));
      await probe.verify(
        makeProbeContext(shaV2, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000007',
          activationId: '00000000-0000-4000-8000-000000000008',
          sha: shaV1,
          purpose: 'activation',
        }),
      );
      expect(publishInvocations).toBe(1);

      // Empty channel after activation publication fails explicitly
      mode = 'unpublished-503';
      const emptyAfterPublishProbe = createArtifactDeliveryProbe({
        id: 'cli-delivery',
        channel,
        publish: async () => ({ kind: 'publish', reason: 'noop' }),
      });
      await expect(
        emptyAfterPublishProbe.verify(
          makeProbeContext(shaV2, {
            invocationId: null,
            attemptId: '00000000-0000-4000-8000-000000000009',
            activationId: '00000000-0000-4000-8000-000000000010',
            sha: shaV2,
            purpose: 'activation',
          }),
        ),
      ).rejects.toThrow(/channel is empty after publication/);

      // A manifest the channel does not serve is refused, not read as empty
      await expect(
        verifyArtifactDelivery({
          manifestUrl: `${origin}/cli/channels/missing/manifest.json`,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        }),
      ).rejects.toThrow(/manifest returned 404, expected 200/);

      // One declared deadline covers the manifest and every asset together
      mode = 'stall-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          deadlineMs: 50,
        }),
      ).rejects.toThrow(/failed to read archive/);

      // The probe runs after the probes it names, and a failed publication names its recovery
      mode = 'published-v1';
      const ordered = createArtifactDeliveryProbe({
        id: 'cli-delivery',
        channel,
        dependsOn: ['public-api'],
        process: 'api',
        publish: async () => {
          throw new Error('publisher exited 1');
        },
      });
      expect(ordered.dependsOn).toEqual(['public-api']);
      expect(ordered.process).toBe('api');
      await expect(
        ordered.verify(
          makeProbeContext(shaV2, {
            invocationId: null,
            attemptId: '00000000-0000-4000-8000-000000000011',
            activationId: '00000000-0000-4000-8000-000000000012',
            sha: shaV2,
            purpose: 'activation',
          }),
        ),
      ).rejects.toThrow(
        `cli-delivery: publication of ${shaV2} failed; finish it with: bun run cli:publish`,
      );
    } finally {
      server.stop(true);
    }
  });
});

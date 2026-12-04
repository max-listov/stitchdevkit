import { describe, expect, test } from 'bun:test';
import { chmod, lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CliBuildManifest } from 'stitchkit/cli';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseArtifactChannel } from '../src/artifact-channel/contract.ts';
import {
  type ArtifactPublishContext,
  assertOwnerOnlyFile,
  publishArtifactFromRepository,
  publishDeployedArtifact,
  readOwnerOnlySecret,
} from '../src/artifact-channel/publish.ts';
import {
  createBareRepoFixture,
  createSignedManifest,
  createSigningPair,
} from './artifact-channel-delivery-helpers.ts';

const temp = temporaryRoots();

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

    // 1b. Direct call with traversal cwd fails schema pre-flight before creating scratch
    await expect(
      publishArtifactFromRepository(context, {
        baseUrl: 'https://api.example.com',
        distributionDir,
        command: [process.execPath, publishScript],
        cwd: '../outside',
      }),
    ).rejects.toThrow(/safe relative path/);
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

    // If channel reports the expected version but a different commit SHA, publishDeployedArtifact refuses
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
                createSignedManifest(
                  'https://api.example.com',
                  publishCalls === 2 ? '1.1.0' : '2.0.0',
                  shaV1,
                  signing,
                ),
              ),
              { status: 200 },
            ),
        },
      ),
    ).rejects.toThrow(
      new RegExp(
        `channel reports commit ${shaV1} for 2\\.0\\.0 after publishing ${shaV2}`,
      ),
    );
    expect(publishCalls).toBe(3);

    // Pre-publish read enforces channel.trust so a forged live manifest cannot spoof `current`
    await expect(
      publishDeployedArtifact(
        baseContext(shaV2),
        {
          ...channel,
          trust: signing.trust,
          versionAt: async () => '2.0.0',
        },
        {
          fetch: async () =>
            new Response(
              JSON.stringify({
                ...createSignedManifest(
                  'https://api.example.com',
                  '1.0.0',
                  shaV2,
                  signing,
                ),
                version: '2.0.0',
              }),
              { status: 200 },
            ),
        },
      ),
    ).rejects.toThrow(/manifest signature rejected/);
    expect(publishCalls).toBe(3);
  });
});

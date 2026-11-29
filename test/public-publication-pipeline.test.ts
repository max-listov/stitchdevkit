import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from 'stitchdevkit/fs';
import { compareSemanticVersions } from 'stitchdevkit/primitives';
import { inspectBacklogContract } from 'stitchdevkit/quality/backlog';
import { readTaskWaitingOn } from 'stitchdevkit/quality/backlog/browser';
import { PassportSchema } from 'stitchdevkit/quality/passport';
import { inspectRepositoryContent } from 'stitchdevkit/quality/policy';
import { readReleaseRequirements } from 'stitchdevkit/quality/requirements';
import { readTaskResultPublicationPage } from 'stitchdevkit/release/artifacts';
import { planDeploymentRoute } from 'stitchdevkit/release/node-control';
import { createNodeReadOnlyClient } from 'stitchdevkit/release/read-only';
import { createNodeObservationWireDelivery } from 'stitchdevkit/release/read-only/wire-client';
import { ReleaseTransitionSchema } from 'stitchdevkit/release-transition';
import { withCompilerSlot } from '../packages/sdk/src/compiler-admission.ts';
import { compilerThreadArguments } from '../packages/sdk/src/compiler-threads.ts';
import {
  collectRuntimeDependencyNotices,
  formatThirdPartyNotices,
  renderWorkspaceThirdPartyNotices,
  THIRD_PARTY_NOTICES_FILE,
} from '../scripts/dependency-inventory.ts';
import { renderLlmsTxt } from '../scripts/gen-llms.ts';
import {
  buildPublicSourceSnapshot,
  isIncludedPublicSourcePath,
  PUBLIC_SOURCE_MANIFEST_FILE,
  verifyPublicSourceSnapshot,
} from '../scripts/public-source.ts';
import {
  assemblePublicRelease,
  assertPublishableManifest,
  assertSourceManifestsPrivate,
  PUBLIC_RELEASE_INSTALLER_FILE,
  PUBLIC_RELEASE_KEY_ID,
  PUBLIC_RELEASE_MANIFEST_FILE,
  PUBLIC_RELEASE_PLATFORMS,
  PublicReleaseManifestSchema,
  stagePublicNpmPackage,
  verifyPublicReleaseDirectory,
} from '../scripts/publication-guard.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

describe('public publication pipeline', () => {
  test('consolidated task-oriented public entrypoints expose expected runtime bindings', () => {
    expect(typeof isMissing).toBe('function');
    expect(typeof compareSemanticVersions).toBe('function');
    expect(typeof inspectBacklogContract).toBe('function');
    expect(typeof readTaskWaitingOn).toBe('function');
    expect(typeof PassportSchema.safeParse).toBe('function');
    expect(typeof inspectRepositoryContent).toBe('function');
    expect(typeof readReleaseRequirements).toBe('function');
    expect(typeof readTaskResultPublicationPage).toBe('function');
    expect(typeof planDeploymentRoute).toBe('function');
    expect(typeof createNodeReadOnlyClient).toBe('function');
    expect(typeof createNodeObservationWireDelivery).toBe('function');
    expect(typeof ReleaseTransitionSchema.safeParse).toBe('function');
  });

  test('public-source creates a deterministic history-free snapshot, verifies it and refuses tampering or symlinks', async () => {
    expect(isIncludedPublicSourcePath('.git/config')).toBe(false);
    expect(isIncludedPublicSourcePath('.github/workflows/ci.yml')).toBe(true);
    expect(isIncludedPublicSourcePath('.passport.json')).toBe(true);
    expect(isIncludedPublicSourcePath('.claude/settings.json')).toBe(false);
    expect(isIncludedPublicSourcePath('packages/sdk/.quality-fixture-1/a.ts')).toBe(
      false,
    );
    expect(isIncludedPublicSourcePath('src/index.ts')).toBe(true);

    const root = await tempRoot('public-source-');
    const firstDir = path.join(root, 'snap-1');
    const secondDir = path.join(root, 'snap-2');

    const first = await buildPublicSourceSnapshot({
      repositoryRoot: REPOSITORY_ROOT,
      outputRoot: firstDir,
    });
    const second = await buildPublicSourceSnapshot({
      repositoryRoot: REPOSITORY_ROOT,
      outputRoot: secondDir,
    });
    expect(first.treeSha256).toBe(second.treeSha256);
    expect(first.fileCount).toBe(second.fileCount);
    expect(await Bun.file(path.join(firstDir, '.git')).exists()).toBe(false);
    expect(
      await Bun.file(path.join(firstDir, PUBLIC_SOURCE_MANIFEST_FILE)).exists(),
    ).toBe(true);

    const verified = await verifyPublicSourceSnapshot({ outputRoot: firstDir });
    expect(verified.treeSha256).toBe(first.treeSha256);

    // Negative controls: digest tamper, mode tamper, extra file and symlink are refused.
    const readmePath = path.join(firstDir, 'README.md');
    const originalReadme = await readFile(readmePath, 'utf8');
    await writeFile(readmePath, `${originalReadme}\ntampered\n`);
    await expect(verifyPublicSourceSnapshot({ outputRoot: firstDir })).rejects.toThrow(
      'public-source-verify-digest-mismatch',
    );
    await writeFile(readmePath, originalReadme);

    await chmod(readmePath, 0o755);
    await expect(verifyPublicSourceSnapshot({ outputRoot: firstDir })).rejects.toThrow(
      'public-source-verify-mode-mismatch',
    );
    await chmod(readmePath, 0o644);

    await writeFile(path.join(firstDir, 'unexpected.txt'), 'extra\n');
    await expect(verifyPublicSourceSnapshot({ outputRoot: firstDir })).rejects.toThrow(
      'public-source-verify-file-set-mismatch',
    );

    const badRepo = path.join(root, 'bad-repo');
    await mkdir(badRepo, { recursive: true });
    await writeFile(path.join(badRepo, 'README.md'), 'hi\n');
    await symlink(path.join(badRepo, 'README.md'), path.join(badRepo, 'link.md'));
    await expect(
      buildPublicSourceSnapshot({
        repositoryRoot: badRepo,
        outputRoot: path.join(root, 'bad-snap'),
      }),
    ).rejects.toThrow('public-source-symlink-refused');
  }, 60_000);

  test('dependency-inventory collects runtime licenses verbatim and THIRD_PARTY_NOTICES.txt matches', async () => {
    const rendered = await renderWorkspaceThirdPartyNotices(REPOSITORY_ROOT);
    expect(rendered.count).toBeGreaterThanOrEqual(8);
    expect(rendered.content).toContain('stitchkit@');
    expect(rendered.content).toContain('@stitchwire/client@');
    expect(rendered.content).toContain('yaml@');
    const onDisk = await readFile(
      path.join(REPOSITORY_ROOT, THIRD_PARTY_NOTICES_FILE),
      'utf8',
    );
    expect(onDisk).toBe(rendered.content);

    // Negative control: an unlicensed runtime dependency fails closed.
    const root = await tempRoot('dep-inventory-');
    const pkg = path.join(root, 'pkg');
    const dep = path.join(pkg, 'node_modules/no-license-dep');
    await mkdir(dep, { recursive: true });
    await writeFile(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        dependencies: { 'no-license-dep': '1.0.0' },
      }),
    );
    await writeFile(
      path.join(dep, 'package.json'),
      JSON.stringify({ name: 'no-license-dep', version: '1.0.0' }),
    );
    await expect(
      collectRuntimeDependencyNotices({ repositoryRoot: root, packageRoot: pkg }),
    ).rejects.toThrow('dependency-inventory-unlicensed: no-license-dep@1.0.0');

    expect(
      formatThirdPartyNotices([
        { name: 'demo', version: '1.0.0', license: 'MIT', noticeText: 'MIT text' },
      ]),
    ).toContain('demo@1.0.0');
  });

  test('gen-llms produces deterministic llms.txt matching the file on disk', async () => {
    const rendered = await renderLlmsTxt(REPOSITORY_ROOT);
    expect(rendered).toContain('`stitchdevkit/quality/passport`');
    expect(rendered).toContain('`stitchdevkit/release/read-only`');
    expect(rendered).toContain('docs/architecture/publication.md');
    expect(await readFile(path.join(REPOSITORY_ROOT, 'llms.txt'), 'utf8')).toBe(rendered);
  });

  test('source manifests stay private: true while dist assembly is deterministic, public-safe and separates rollback/', async () => {
    await assertSourceManifestsPrivate(REPOSITORY_ROOT);

    // Negative control: npm publish from source refuses immediately with EPRIVATE before network.
    const npm = Bun.which('npm');
    if (npm) {
      for (const sourceDir of [
        REPOSITORY_ROOT,
        path.join(REPOSITORY_ROOT, 'packages/sdk'),
      ]) {
        const refused = await runProcess(
          [npm, 'publish', '--workspaces=false', '--registry', 'http://127.0.0.1:1'],
          sourceDir,
          { timeoutMs: 30_000 },
        );
        expect(refused.exitCode).not.toBe(0);
        expect(`${refused.stdout}\n${refused.stderr}`).toMatch(/EPRIVATE|private/i);
      }
    }

    const root = await tempRoot('pub-guard-');
    const keys = generateKeyPairSync('ed25519');
    const privateKeyPem = String(
      keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    );
    const publicKeyPem = String(keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const pubKeyPath = path.join(root, 'release-public.pem');
    await writeFile(pubKeyPath, publicKeyPem);

    const buildA = await assemblePublicRelease({
      repositoryRoot: REPOSITORY_ROOT,
      outputRoot: path.join(root, 'build-a'),
      privateKeyPem,
    });
    const buildB = await assemblePublicRelease({
      repositoryRoot: REPOSITORY_ROOT,
      outputRoot: path.join(root, 'build-b'),
      privateKeyPem,
    });

    // Two independent builds produce identical archive SHA-256 and deterministic manifest.json.
    expect(buildA.tarballSha256).toBe(buildB.tarballSha256);
    expect(await readFile(buildA.manifestPath, 'utf8')).toBe(
      await readFile(buildB.manifestPath, 'utf8'),
    );
    const parsedManifest = PublicReleaseManifestSchema.parse(
      JSON.parse(await readFile(buildA.manifestPath, 'utf8')),
    );
    expect(parsedManifest.keyId).toBe(PUBLIC_RELEASE_KEY_ID);
    expect(parsedManifest.platforms).toEqual([...PUBLIC_RELEASE_PLATFORMS]);
    expect(parsedManifest.artifacts.map((artifact) => artifact.name)).toContain(
      PUBLIC_RELEASE_INSTALLER_FILE,
    );

    // Public release dir holds only public assets; rollback note sits strictly under rollback/.
    const releaseAssets = (await readdir(buildA.releaseDir)).sort();
    expect(releaseAssets).toEqual(
      [
        'SHA256SUMS',
        'SHA256SUMS.sig',
        THIRD_PARTY_NOTICES_FILE,
        PUBLIC_RELEASE_INSTALLER_FILE,
        PUBLIC_RELEASE_MANIFEST_FILE,
        path.basename(buildA.tarballPath),
      ].sort(),
    );
    expect(
      await Bun.file(path.join(buildA.rollbackDir, 'rollback-note.json')).exists(),
    ).toBe(true);

    // Negative control: placing any rollback file inside release/ is refused.
    await writeFile(path.join(buildA.releaseDir, 'rollback-note.json'), '{}\n');
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: buildA.releaseDir,
        expectSignature: true,
      }),
    ).rejects.toThrow('publication-guard-rollback-artifact-in-public-release');

    // Verify clean staged npm manifest fields.
    const staged = await stagePublicNpmPackage({
      repositoryRoot: REPOSITORY_ROOT,
      outputDir: path.join(root, 'staged-npm'),
    });
    const stagedManifest = await assertPublishableManifest(staged.packageDir);
    expect(stagedManifest.private).toBeUndefined();
    expect(stagedManifest.license).toBe('MIT');
    expect(stagedManifest.author).toBe('Max Listov');
    expect(stagedManifest.publishConfig.access).toBe('public');

    // ShellCheck + live positive & negative controls for contrib/install.sh.
    const installScript = path.join(REPOSITORY_ROOT, 'contrib/install.sh');
    if (Bun.which('shellcheck')) {
      const checked = await runProcess(['shellcheck', installScript], REPOSITORY_ROOT);
      expect(checked.exitCode, checked.stderr).toBe(0);
    }

    const prefix = path.join(root, 'installed');
    const binDir = path.join(root, 'bin');
    const okInstall = await runProcess(
      [
        installScript,
        '--dir',
        buildB.releaseDir,
        '--pubkey',
        pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-bun',
        '--json',
      ],
      root,
    );
    expect(okInstall.exitCode, okInstall.stderr).toBe(0);
    expect(await Bun.file(path.join(prefix, 'package/package.json')).exists()).toBe(true);
    expect(await Bun.file(path.join(binDir, 'devkit')).exists()).toBe(true);
    const firstJson = JSON.parse(okInstall.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(firstJson).toMatchObject({
      tool: 'stitchdevkit',
      previousVersion: null,
      installedVersion: buildB.version,
      changed: true,
      path: path.join(binDir, 'devkit'),
    });

    // Idempotent repeat reports changed: false and preserves installed version.
    const repeatInstall = await runProcess(
      [
        installScript,
        '--dir',
        buildB.releaseDir,
        '--pubkey',
        pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-bun',
        '--json',
      ],
      root,
    );
    expect(repeatInstall.exitCode, repeatInstall.stderr).toBe(0);
    const repeatJson = JSON.parse(repeatInstall.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(repeatJson).toMatchObject({
      tool: 'stitchdevkit',
      previousVersion: buildB.version,
      installedVersion: buildB.version,
      changed: false,
    });

    // Non-interactive uninstall cleanly removes package and managed shim.
    const uninstallRun = await runProcess(
      [installScript, '--uninstall', '--prefix', prefix, '--bin-dir', binDir, '--json'],
      root,
    );
    expect(uninstallRun.exitCode, uninstallRun.stderr).toBe(0);
    expect(await Bun.file(path.join(prefix, 'package/package.json')).exists()).toBe(
      false,
    );
    expect(await Bun.file(path.join(binDir, 'devkit')).exists()).toBe(false);
    const uninstallJson = JSON.parse(
      uninstallRun.stdout.trim().split('\n').at(-1) ?? '{}',
    );
    expect(uninstallJson).toMatchObject({
      tool: 'stitchdevkit',
      previousVersion: buildB.version,
      installedVersion: null,
      changed: true,
    });

    // Negative control 0: unsupported platform refuses with exit code 2.
    const badPlatform = await runProcess(
      [
        installScript,
        '--dir',
        buildB.releaseDir,
        '--pubkey',
        pubKeyPath,
        '--prefix',
        path.join(root, 'p0'),
      ],
      root,
      { environmentWith: { DEVKIT_INSTALL_PLATFORM: 'freebsd-x64' } },
    );
    expect(badPlatform.exitCode).toBe(2);
    expect(badPlatform.stderr).toContain('unsupported platform');

    // Negative control 1: tampered signature fails install.sh with exit code 3.
    const badSigDir = path.join(root, 'bad-sig-release');
    await cp(buildB.releaseDir, badSigDir, { recursive: true });
    const sigBytes = Buffer.from(await readFile(path.join(badSigDir, 'SHA256SUMS.sig')));
    sigBytes[0] = (sigBytes[0] ?? 0) ^ 0xff;
    await writeFile(path.join(badSigDir, 'SHA256SUMS.sig'), sigBytes);
    const badSig = await runProcess(
      [
        installScript,
        '--dir',
        badSigDir,
        '--pubkey',
        pubKeyPath,
        '--prefix',
        path.join(root, 'p1'),
      ],
      root,
    );
    expect(badSig.exitCode).toBe(3);
    expect(badSig.stderr).toContain('signature verification failed');

    // Negative control 2: tampered archive with valid SHA256SUMS.sig fails install.sh with exit code 3.
    const badArchiveDir = path.join(root, 'bad-archive-release');
    await cp(buildB.releaseDir, badArchiveDir, { recursive: true });
    const archiveCopy = path.join(badArchiveDir, path.basename(buildB.tarballPath));
    await writeFile(
      archiveCopy,
      Buffer.concat([await readFile(archiveCopy), Buffer.from('x')]),
    );
    const badArchive = await runProcess(
      [
        installScript,
        '--dir',
        badArchiveDir,
        '--pubkey',
        pubKeyPath,
        '--prefix',
        path.join(root, 'p2'),
      ],
      root,
    );
    expect(badArchive.exitCode).toBe(3);
    expect(badArchive.stderr).toContain('checksum mismatch');
  }, 180_000);

  test('clean external consumer without allowImportingTsExtensions passes tsc (Bundler + NodeNext, skipLibCheck: false) and runs in Bun and Node', async () => {
    const root = await tempRoot('clean-consumer-');
    const release = await assemblePublicRelease({
      repositoryRoot: REPOSITORY_ROOT,
      outputRoot: path.join(root, 'pub'),
    });

    const consumer = path.join(root, 'consumer');
    await mkdir(consumer, { recursive: true });
    const zodMeta = JSON.parse(
      await readFile(
        path.join(REPOSITORY_ROOT, 'packages/sdk/node_modules/zod/package.json'),
        'utf8',
      ),
    );
    await writeFile(
      path.join(consumer, 'package.json'),
      JSON.stringify(
        {
          name: 'clean-external-consumer',
          private: true,
          type: 'module',
          dependencies: {
            stitchdevkit: `file:${release.tarballPath}`,
            zod: zodMeta.version,
          },
        },
        null,
        2,
      ),
    );
    await requireProcess(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
      consumer,
      {
        timeoutMs: 120_000,
      },
    );

    // Copy @types/node, undici-types, @types/bun and bun-types offline from workspace cache.
    await mkdir(path.join(consumer, 'node_modules/@types'), { recursive: true });
    const bunCache = path.join(REPOSITORY_ROOT, 'node_modules/.bun');
    const bunCacheEntries = await readdir(bunCache);
    const nodeTypes = bunCacheEntries.find((name) => name.startsWith('@types+node@'));
    const undici = bunCacheEntries.find((name) => name.startsWith('undici-types@'));
    const bunTypesMeta = JSON.parse(
      await readFile(
        path.join(REPOSITORY_ROOT, 'node_modules/@types/bun/package.json'),
        'utf8',
      ),
    );
    const bunTypesVersion = String(bunTypesMeta.version);
    const atTypesBun = `@types+bun@${bunTypesVersion}`;
    const bunTypesPkg = `bun-types@${bunTypesVersion}`;
    if (!nodeTypes || !undici) throw new Error('Workspace Node type packages missing');
    await cp(
      path.join(bunCache, nodeTypes, 'node_modules/@types/node'),
      path.join(consumer, 'node_modules/@types/node'),
      { recursive: true, dereference: true },
    );
    await cp(
      path.join(bunCache, undici, 'node_modules/undici-types'),
      path.join(consumer, 'node_modules/undici-types'),
      { recursive: true, dereference: true },
    );

    await writeFile(
      path.join(consumer, 'app.ts'),
      [
        "import { canonicalJson } from 'stitchdevkit';",
        "import { canonicalDigest } from 'stitchdevkit/canonical-json-web';",
        "import { isMissing } from 'stitchdevkit/fs';",
        "import { SemanticVersionSchema } from 'stitchdevkit/primitives';",
        "import { evaluateQuality } from 'stitchdevkit/quality';",
        "import { readTaskWaitingOn } from 'stitchdevkit/quality/backlog/browser';",
        "import { PassportSchema } from 'stitchdevkit/quality/passport';",
        "import { createHttpProbe } from 'stitchdevkit/release';",
        "import { readNodeQueue } from 'stitchdevkit/release/run-observation';",
        "import { ReleaseTransitionSchema } from 'stitchdevkit/release-transition';",
        "import { applicationStateRoot } from 'stitchdevkit/runtime';",
        '',
        'export const check = {',
        '  canonicalJson,',
        '  canonicalDigest,',
        '  isMissing,',
        '  SemanticVersionSchema,',
        '  evaluateQuality,',
        '  readTaskWaitingOn,',
        '  PassportSchema,',
        '  createHttpProbe,',
        '  readNodeQueue,',
        '  ReleaseTransitionSchema,',
        '  applicationStateRoot,',
        '};',
      ].join('\n'),
    );

    const compiler = path.join(REPOSITORY_ROOT, 'node_modules/.bin/tsc');
    const modes: readonly ('Bundler' | 'NodeNext')[] = ['Bundler', 'NodeNext'];
    // First prove pure-Node consumer compilation (no @types/bun installed).
    for (const mode of modes) {
      const configPath = path.join(consumer, `tsconfig.node.${mode}.json`);
      await writeFile(
        configPath,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2023',
            module: mode === 'NodeNext' ? 'NodeNext' : 'ESNext',
            moduleResolution: mode,
            strict: true,
            skipLibCheck: false,
            noEmit: true,
            types: ['node'],
          },
          include: ['app.ts'],
        }),
      );
      const checked = await withCompilerSlot(() =>
        runProcess([compiler, '-p', configPath, ...compilerThreadArguments()], consumer, {
          timeoutMs: 120_000,
        }),
      );
      expect(checked.exitCode, `node/${mode}: ${checked.stdout}\n${checked.stderr}`).toBe(
        0,
      );
    }

    // Then add @types/bun + bun-types and prove Bun+Node consumer compilation too.
    await cp(
      path.join(bunCache, atTypesBun, 'node_modules/@types/bun'),
      path.join(consumer, 'node_modules/@types/bun'),
      { recursive: true, dereference: true },
    );
    await cp(
      path.join(bunCache, bunTypesPkg, 'node_modules/bun-types'),
      path.join(consumer, 'node_modules/bun-types'),
      { recursive: true, dereference: true },
    );
    for (const mode of modes) {
      const configPath = path.join(consumer, `tsconfig.bun.${mode}.json`);
      await writeFile(
        configPath,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2023',
            module: mode === 'NodeNext' ? 'NodeNext' : 'ESNext',
            moduleResolution: mode,
            strict: true,
            skipLibCheck: false,
            noEmit: true,
            types: ['node', 'bun'],
          },
          include: ['app.ts'],
        }),
      );
      const checked = await withCompilerSlot(() =>
        runProcess([compiler, '-p', configPath, ...compilerThreadArguments()], consumer, {
          timeoutMs: 120_000,
        }),
      );
      expect(checked.exitCode, `bun/${mode}: ${checked.stdout}\n${checked.stderr}`).toBe(
        0,
      );
    }

    await writeFile(
      path.join(consumer, 'runtime-probe.mjs'),
      [
        "import assert from 'node:assert/strict';",
        "import { canonicalJson } from 'stitchdevkit';",
        "import { canonicalDigest } from 'stitchdevkit/canonical-json-web';",
        "import { isMissing } from 'stitchdevkit/fs';",
        "import { compareSemanticVersions } from 'stitchdevkit/primitives';",
        "import { evaluateQuality } from 'stitchdevkit/quality';",
        "import { readTaskWaitingOn } from 'stitchdevkit/quality/backlog/browser';",
        "import { PassportSchema } from 'stitchdevkit/quality/passport';",
        "import { createHttpProbe } from 'stitchdevkit/release';",
        "import { readNodeQueue } from 'stitchdevkit/release/run-observation';",
        "import { ReleaseTransitionSchema } from 'stitchdevkit/release-transition';",
        "import { applicationStateRoot } from 'stitchdevkit/runtime';",
        'assert.equal(canonicalJson({ b: 2, a: 1 }), \'{"a":1,"b":2}\');',
        "assert.equal(typeof (await canonicalDigest({ ok: true })), 'string');",
        'assert.equal(isMissing(Object.assign(new Error("missing"), { code: "ENOENT" })), true);',
        "assert.equal(compareSemanticVersions('0.290.2', '0.290.1'), 1);",
        "assert.equal(typeof evaluateQuality, 'function');",
        "assert.equal(readTaskWaitingOn('').status, 'absent');",
        "assert.equal(typeof PassportSchema.safeParse, 'function');",
        "assert.equal(typeof createHttpProbe, 'function');",
        "assert.equal(typeof readNodeQueue, 'function');",
        "assert.equal(typeof ReleaseTransitionSchema.safeParse, 'function');",
        "assert.equal(typeof applicationStateRoot, 'function');",
        "console.log('clean-consumer-runtime-ok');",
      ].join('\n'),
    );

    for (const runtime of ['bun', 'node']) {
      const output = await requireProcess([runtime, 'runtime-probe.mjs'], consumer);
      expect(output).toContain('clean-consumer-runtime-ok');
    }
  }, 180_000);

  test('every JSON import inside packages/sdk source carries an import attribute for Node ESM', async () => {
    const missing: string[] = [];
    async function walk(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'test') continue;
          await walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
          const text = await readFile(full, 'utf8');
          const lines = text.split('\n');
          for (let index = 0; index < lines.length; index++) {
            const line = lines[index] ?? '';
            if (
              /^\s*import\s+.+\s+from\s+['"][^'"]+\.json['"]/.test(line) &&
              !/\bwith\s*\{\s*type\s*:\s*['"]json['"]\s*\}/.test(line)
            ) {
              missing.push(`${path.relative(REPOSITORY_ROOT, full)}:${index + 1}`);
            }
          }
        }
      }
    }
    await walk(path.join(REPOSITORY_ROOT, 'packages/sdk'));
    expect(missing).toEqual([]);
  });
});

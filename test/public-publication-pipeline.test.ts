import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  appendFile,
  chmod,
  copyFile,
  cp,
  link,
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
import {
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
  signReleaseKeyRing,
} from '../packages/sdk/release/src/node/update/release-key-ring.ts';
import { withCompilerSlot } from '../packages/sdk/src/compiler-admission.ts';
import { compilerThreadArguments } from '../packages/sdk/src/compiler-threads.ts';
import { product } from '../packages/sdk/src/product-entry.ts';
import { settleTogether } from '../packages/sdk/src/settle-together.ts';
import {
  collectRuntimeDependencyNotices,
  formatThirdPartyNotices,
  renderWorkspaceThirdPartyNotices,
  THIRD_PARTY_NOTICES_FILE,
} from '../scripts/dependency-inventory.ts';
import { renderLlmsTxt } from '../scripts/gen-llms.ts';
import {
  assertPublishableManifest,
  assertSourceManifestsPrivate,
} from '../scripts/public-npm-package.ts';
import {
  buildPublicSourceSnapshot,
  isIncludedPublicSourcePath,
  PUBLIC_SOURCE_MANIFEST_FILE,
  verifyPublicSourceSnapshot,
} from '../scripts/public-source.ts';
import {
  assemblePublicRelease,
  BUN_LICENSE_FILE,
  PUBLIC_RELEASE_INSTALLER_FILE,
  PUBLIC_RELEASE_MANIFEST_FILE,
  PublicReleaseManifestSchema,
  verifyPublicReleaseDirectory,
} from '../scripts/publication-guard.ts';
import { installedProgramName } from '../scripts/release/installed-program.ts';
import { trafficSwitchReleaseArtifacts } from '../scripts/release/traffic-switch-assets.ts';
import { runReleaseKeyRingCli } from '../scripts/release-key-ring.ts';
import { linkedCopy } from './fixtures/linked-copy.ts';
import { PREPARED_SDK_ENVIRONMENT } from './fixtures/prepared-sdk.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { THIS_PROGRAM_ALONE, THIS_SYSTEM } from './fixtures/this-program-alone.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();
const fileRoots = temporaryRoots({ lifetime: 'file' });

const signingKeys = generateKeyPairSync('ed25519');
const privateKeyPem = String(
  signingKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
);
const publicKeyPem = String(
  signingKeys.publicKey.export({ type: 'spki', format: 'pem' }),
);

/**
 * One signed public assembly, compiled for real, which the file assembles once: the determinism
 * check compares it with a second independent one, and the clean consumer installs its archive
 * (the archive is the same with or without a signature beside it). A run keeps compiled
 * libraries, and a copy agrees with its original, so it never reads them.
 */
let firstAssembly: ReturnType<typeof assemblePublicRelease> | undefined;
function firstPublicAssembly(): ReturnType<typeof assemblePublicRelease> {
  firstAssembly ??= (async () =>
    assemblePublicRelease({
      repositoryRoot: REPOSITORY_ROOT,
      outputRoot: path.join(await fileRoots('pub-first-assembly-'), 'build-a'),
      privateKeyPem,
      publicKeyPem,
      ...THIS_PROGRAM_ALONE,
      /*
       * Under a gate run, Wave 1 already ran an independent cold library compile into the run's
       * cache; letting build-a read it (and populate the cached Go switch) still compares two
       * genuinely independent builds against build-b (`libraryCacheRoot: null`).
       */
      ...(Bun.env[PREPARED_SDK_ENVIRONMENT] ? {} : { libraryCacheRoot: null }),
    }))();
  return firstAssembly;
}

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

    const [first, second] = await Promise.all([
      buildPublicSourceSnapshot({
        repositoryRoot: REPOSITORY_ROOT,
        outputRoot: firstDir,
      }),
      buildPublicSourceSnapshot({
        repositoryRoot: REPOSITORY_ROOT,
        outputRoot: secondDir,
      }),
    ]);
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

    const root = await tempRoot('pub-guard-');
    const npm = Bun.which('npm');

    // Both compile for real: a run keeps compiled libraries, and a copy agrees with its original.
    // Overlap the independent npm EPRIVATE check with the two cold builds.
    const [buildA, buildB] = await Promise.all([
      firstPublicAssembly(),
      assemblePublicRelease({
        repositoryRoot: REPOSITORY_ROOT,
        outputRoot: path.join(root, 'build-b'),
        privateKeyPem,
        publicKeyPem,
        libraryCacheRoot: null,
        ...THIS_PROGRAM_ALONE,
      }),
      /*
       * Negative control: npm refuses a source manifest for being private, before the network. It asks
       * for a credential first, so it is given one; without it the refusal is about the login and says
       * nothing of `private`. It also asks the registry for the newest version, once here. The manifests alone: npm refuses the root's `overrides` before it looks.
       */
      ...(npm
        ? ['package.json', 'packages/sdk/package.json'].map(async (file, index) => {
            const { overrides: _overrides, ...manifest } = JSON.parse(
              await readFile(path.join(REPOSITORY_ROOT, file), 'utf8'),
            );
            const directory = path.join(root, `source-manifest-${index}`);
            await mkdir(directory);
            await writeFile(
              path.join(directory, 'package.json'),
              JSON.stringify(manifest),
            );
            const refused = await runProcess(
              [
                npm,
                'publish',
                '--workspaces=false',
                '--fetch-retries=0',
                '--registry',
                'http://127.0.0.1:1',
                '--//127.0.0.1:1/:_authToken=synthetic',
              ],
              directory,
              { timeoutMs: 30_000 },
            );
            expect(refused.exitCode).not.toBe(0);
            expect(refused.stderr).toContain('EPRIVATE');
          })
        : []),
    ]);

    // A finished assembly keeps no folder of the compile beside the release.
    for (const { releaseDir } of [buildA, buildB])
      expect(await readdir(path.dirname(releaseDir))).not.toContain('program');

    // Two independent builds produce identical archive SHA-256 and deterministic manifest.json.
    expect(buildA.tarballSha256).toBe(buildB.tarballSha256);
    expect(await readFile(buildA.manifestPath, 'utf8')).toBe(
      await readFile(buildB.manifestPath, 'utf8'),
    );
    const parsedManifest = PublicReleaseManifestSchema.parse(
      JSON.parse(await readFile(buildA.manifestPath, 'utf8')),
    );
    expect(parsedManifest).toMatchObject({
      schema: 'stitch-release/1',
      tool: product.id,
      version: buildA.version,
      requires: [],
    });
    expect(parsedManifest.assets.map((asset) => asset.name)).toContain(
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
        installedProgramName(buildA.version, THIS_SYSTEM),
        BUN_LICENSE_FILE,
        ...trafficSwitchReleaseArtifacts(buildA.version).map((artifact) => artifact.name),
      ].sort(),
    );
    /* The switch binaries are signed like the archive, and two builds made the same bytes. */
    expect(
      parsedManifest.assets
        .filter((asset) => asset.kind === 'node-binary')
        .map((asset) => [asset.name, asset.platform, asset.arch]),
    ).toEqual([
      [`devkit-switch-${buildA.version}-linux-amd64`, 'linux', 'x64'],
      [`devkit-switch-${buildA.version}-linux-arm64`, 'linux', 'arm64'],
    ]);
    expect(
      await Bun.file(path.join(buildA.rollbackDir, 'rollback-note.json')).exists(),
    ).toBe(true);

    // Negative control: placing any rollback file inside release/ is refused.
    await writeFile(path.join(buildA.releaseDir, 'rollback-note.json'), '{}\n');
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: buildA.releaseDir,
        expectSignature: true,
        publicKeyPem,
      }),
    ).rejects.toThrow('publication-guard-rollback-artifact-in-public-release');

    // Verify clean staged npm manifest fields: the package the assembly staged and packed.
    const stagedManifest = await assertPublishableManifest(
      path.join(path.dirname(buildA.releaseDir), 'npm-package'),
    );
    expect(stagedManifest.private).toBeUndefined();
    expect(stagedManifest.license).toBe('MIT');
    expect(stagedManifest.author).toBe('Max Listov');
    expect(stagedManifest.publishConfig.access).toBe('public');

    /* A home folder without a Bun and without a network: the program has all that it needs inside. */
    const machine = async (name: string, release: string) => {
      const home = path.join(root, name);
      await mkdir(home);
      const environment = {
        PATH: '/usr/bin:/bin',
        HOME: home,
        TMPDIR: root,
        DEVKIT_NODE_ROOT: home,
      };
      const run = (argv: [string, ...string[]]) =>
        runProcess(argv, home, { environment });
      return {
        install: () =>
          run([
            '/bin/sh',
            path.join(release, PUBLIC_RELEASE_INSTALLER_FILE),
            '--json',
            '--from',
            release,
          ]),
        devkit: (...args: string[]) =>
          run([path.join(home, '.local/bin/devkit'), ...args]),
      };
    };
    /* The release with one file of its own; the others are the same files under a second name. */
    const copyWith = async (
      name: string,
      changed: string,
      change: (file: string) => Promise<void>,
    ) => {
      const folder = path.join(root, name);
      await mkdir(folder);
      for (const file of await readdir(buildB.releaseDir))
        await (file === changed ? copyFile : link)(
          path.join(buildB.releaseDir, file),
          path.join(folder, file),
        );
      await change(path.join(folder, changed));
      return folder;
    };
    const { version } = buildB;
    await Promise.all([
      (async () => {
        const { install, devkit } = await machine('home', buildB.releaseDir);
        const first = await install();
        expect(first.exitCode, first.stderr).toBe(0);
        expect(JSON.parse(first.stdout)).toEqual({
          tool: product.id,
          action: 'installed',
          fromVersion: null,
          toVersion: version,
        });
        const [says, status, again] = await Promise.all([
          devkit('--version'),
          devkit('status', '--json'),
          install(),
        ]);
        expect(says.stdout.trim()).toBe(`devkit ${version}`);
        expect(status.exitCode, status.stderr).toBe(0);
        expect(JSON.parse(status.stdout)).toMatchObject({
          binaryVersion: version,
          configured: false,
          installationState: 'installed-unconfigured',
        });
        expect(JSON.parse(again.stdout)).toMatchObject({ action: 'noop' });
      })(),
      (async () => {
        const release = await copyWith(
          'bad-signature',
          'SHA256SUMS.sig',
          async (file) => {
            const bytes = await readFile(file);
            bytes[0] = (bytes[0] ?? 0) ^ 0xff;
            await writeFile(file, bytes);
          },
        );
        const refused = await (await machine('home-signature', release)).install();
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain(
          'The signature of the release does not match the key',
        );
      })(),
      (async () => {
        const archive = installedProgramName(version, THIS_SYSTEM);
        const release = await copyWith('bad-archive', archive, (file) =>
          appendFile(file, 'x'),
        );
        const refused = await (await machine('home-archive', release)).install();
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain(`${archive} does not match its checksum`);
      })(),
    ]);
  }, 180_000);

  test('clean external consumer without allowImportingTsExtensions passes tsc (Bundler + NodeNext, skipLibCheck: false) and runs in Bun and Node', async () => {
    const root = await tempRoot('clean-consumer-');
    const release = await firstPublicAssembly();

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
    await Promise.all([
      cp(
        path.join(bunCache, nodeTypes, 'node_modules/@types/node'),
        path.join(consumer, 'node_modules/@types/node'),
        { recursive: true, dereference: true },
      ),
      cp(
        path.join(bunCache, undici, 'node_modules/undici-types'),
        path.join(consumer, 'node_modules/undici-types'),
        { recursive: true, dereference: true },
      ),
    ]);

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
        "import { assertNpmProvenanceStatement, encodeRegistryPackageSegment, formatNpmPurl, publishTrustedNpmPackages, sha512Integrity, verifyTrustedNpmPackages } from 'stitchdevkit/release/npm';",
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
        '  assertNpmProvenanceStatement,',
        '  encodeRegistryPackageSegment,',
        '  formatNpmPurl,',
        '  publishTrustedNpmPackages,',
        '  sha512Integrity,',
        '  verifyTrustedNpmPackages,',
        '  readNodeQueue,',
        '  ReleaseTransitionSchema,',
        '  applicationStateRoot,',
        '};',
      ].join('\n'),
    );

    const compiler = path.join(REPOSITORY_ROOT, 'node_modules/.bin/tsc');
    const modes: readonly ('Bundler' | 'NodeNext')[] = ['Bundler', 'NodeNext'];
    // Clone the pure-Node install (strictly without @types/bun on disk) into consumer-bun so
    // the pure-Node and Bun+Node tsc waves run in parallel under the compiler admission slots.
    const consumerBun = path.join(root, 'consumer-bun');
    await linkedCopy(consumer, consumerBun);
    await Promise.all([
      cp(
        path.join(bunCache, atTypesBun, 'node_modules/@types/bun'),
        path.join(consumerBun, 'node_modules/@types/bun'),
        { recursive: true, dereference: true },
      ),
      cp(
        path.join(bunCache, bunTypesPkg, 'node_modules/bun-types'),
        path.join(consumerBun, 'node_modules/bun-types'),
        { recursive: true, dereference: true },
      ),
      writeFile(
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
          "import { encodeRegistryPackageSegment, formatNpmPurl, sha512Integrity } from 'stitchdevkit/release/npm';",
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
          "assert.equal(encodeRegistryPackageSegment('@scope/pkg'), '@scope%2Fpkg');",
          "assert.equal(formatNpmPurl('@scope/pkg', '1.2.3'), 'pkg:npm/%40scope/pkg@1.2.3');",
          "assert.equal(sha512Integrity(Buffer.from('abc')).startsWith('sha512-'), true);",
          "assert.equal(typeof readNodeQueue, 'function');",
          "assert.equal(typeof ReleaseTransitionSchema.safeParse, 'function');",
          "assert.equal(typeof applicationStateRoot, 'function');",
          "console.log('clean-consumer-runtime-ok');",
        ].join('\n'),
      ),
    ]);
    await settleTogether([
      ...modes.map(async (mode) => {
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
          runProcess(
            [compiler, '-p', configPath, ...compilerThreadArguments()],
            consumer,
            {
              timeoutMs: 120_000,
            },
          ),
        );
        expect(
          checked.exitCode,
          `node/${mode}: ${checked.stdout}\n${checked.stderr}`,
        ).toBe(0);
      }),
      ...modes.map(async (mode) => {
        const configPath = path.join(consumerBun, `tsconfig.bun.${mode}.json`);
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
          runProcess(
            [compiler, '-p', configPath, ...compilerThreadArguments()],
            consumerBun,
            {
              timeoutMs: 120_000,
            },
          ),
        );
        expect(
          checked.exitCode,
          `bun/${mode}: ${checked.stdout}\n${checked.stderr}`,
        ).toBe(0);
      }),
      ...['bun', 'node'].map(async (runtime) => {
        const output = await requireProcess([runtime, 'runtime-probe.mjs'], consumer);
        expect(output).toContain('clean-consumer-runtime-ok');
      }),
    ]);
  }, 180_000);

  test('every JSON import inside packages/sdk source carries an import attribute for Node ESM', async () => {
    const listed = await requireProcess(
      [
        'git',
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        'packages/sdk',
      ],
      REPOSITORY_ROOT,
    );
    const sourceFiles = listed
      .split('\0')
      .filter(
        (relative) =>
          relative.endsWith('.ts') &&
          !relative.includes('/test/') &&
          !relative.includes('/node_modules/'),
      );
    expect(sourceFiles.length).toBeGreaterThan(100);
    const missing: string[] = [];
    for (const relative of sourceFiles) {
      // tolerates: a tracked file deleted from the working tree (ENOENT only) holds no import.
      const text = await readFile(path.join(REPOSITORY_ROOT, relative), 'utf8').catch(
        (error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        },
      );
      if (text === null) continue;
      const lines = text.split('\n');
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? '';
        if (
          /^\s*import\s+.+\s+from\s+['"][^'"]+\.json['"]/.test(line) &&
          !/\bwith\s*\{\s*type\s*:\s*['"]json['"]\s*\}/.test(line)
        ) {
          missing.push(`${relative}:${index + 1}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test('assemblePublicRelease attaches verified release-keys.json and refuses revoked signing keys', async () => {
    const root = await tempRoot('pub-key-ring-');
    const rootPair = generateKeyPairSync('ed25519');
    const activePair = generateKeyPairSync('ed25519');
    const revokedPair = generateKeyPairSync('ed25519');
    const signed = signReleaseKeyRing({
      ring: {
        schema: 'stitch-release-keys/v1',
        tool: 'stitchdevkit',
        repository: 'max-listov/stitchdevkit',
        version: 1,
        issuedAt: '2025-01-01T00:00:00Z',
        expiresAt: '2029-01-01T00:00:00Z',
        keys: [
          {
            keyId: 'active-key',
            publicKeyPem: String(
              activePair.publicKey.export({ type: 'spki', format: 'pem' }),
            ),
            notBefore: '2025-01-01T00:00:00Z',
            notAfter: '2028-12-31T00:00:00Z',
            status: 'active',
          },
          {
            keyId: 'revoked-key',
            publicKeyPem: String(
              revokedPair.publicKey.export({ type: 'spki', format: 'pem' }),
            ),
            notBefore: '2025-01-01T00:00:00Z',
            notAfter: '2028-12-31T00:00:00Z',
            status: 'revoked',
          },
        ],
        revokedKeyIds: ['revoked-key'],
      },
      rootPrivateKeyPem: String(
        rootPair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      ),
    });
    const ringPath = path.join(root, RELEASE_KEYS_FILE);
    const ringSigPath = path.join(root, RELEASE_KEYS_SIG_FILE);
    await writeFile(ringPath, signed.ringText, 'utf8');
    await writeFile(ringSigPath, signed.signatureBytes);

    const rootPublicKeyPem = String(
      rootPair.publicKey.export({ type: 'spki', format: 'pem' }),
    );
    await Promise.all([
      // Positive control: active key + rootPublicKeyPem succeeds and writes both ring files into release/.
      (async () => {
        const ok = await assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'ok-dist'),
          privateKeyPem: String(
            activePair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
          ),
          keyRingPath: ringPath,
          keyRingSignaturePath: ringSigPath,
          rootPublicKeyPem,
          ...THIS_PROGRAM_ALONE,
        });
        expect(await Bun.file(path.join(ok.releaseDir, RELEASE_KEYS_FILE)).exists()).toBe(
          true,
        );
        expect(
          await Bun.file(path.join(ok.releaseDir, RELEASE_KEYS_SIG_FILE)).exists(),
        ).toBe(true);
      })(),
      // Negative control: revoked signing key is refused against the verified key ring.
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'revoked-dist'),
          privateKeyPem: String(
            revokedPair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
          ),
          keyRingPath: ringPath,
          keyRingSignaturePath: ringSigPath,
          rootPublicKeyPem,
        }),
      ).rejects.toThrow('key-revoked'),
    ]);

    // Exercise scripts/release-key-ring.ts CLI in-process (sign, verify, and usage exit 2).
    const cliDir = path.join(root, 'key-ring-cli');
    await mkdir(cliDir, { recursive: true });
    const rawRingFile = path.join(root, 'raw-ring.json');
    const rootPrivFile = path.join(root, 'root-priv.pem');
    const rootPubFile = path.join(root, 'root-pub.pem');
    await writeFile(rawRingFile, signed.ringText, 'utf8');
    await writeFile(
      rootPrivFile,
      String(rootPair.privateKey.export({ type: 'pkcs8', format: 'pem' })),
      'utf8',
    );
    await writeFile(
      rootPubFile,
      String(rootPair.publicKey.export({ type: 'spki', format: 'pem' })),
      'utf8',
    );
    const out: string[] = [];
    const err: string[] = [];
    expect(
      await runReleaseKeyRingCli(
        ['sign', '--ring', rawRingFile, '--root-key', rootPrivFile, '--out-dir', cliDir],
        { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
      ),
    ).toBe(0);
    expect(
      await runReleaseKeyRingCli(
        [
          'verify',
          '--dir',
          cliDir,
          '--root-pubkey',
          rootPubFile,
          '--repo',
          'max-listov/stitchdevkit',
          '--now',
          '2026-05-01T00:00:00Z',
        ],
        { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
      ),
    ).toBe(0);
    expect(
      await runReleaseKeyRingCli(['unknown'], {
        stdout: () => {},
        stderr: (line) => err.push(line),
      }),
    ).toBe(2);
    expect(out.join('\n')).toContain('"status": "verified"');
  }, 120_000);
});

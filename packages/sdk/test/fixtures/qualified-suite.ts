import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { timedFixture } from '../../../../test/fixtures/fixture-timing.ts';
import { git } from '../../../../test/fixtures/git.ts';
import { PREPARED_SDK_ENVIRONMENT } from '../../../../test/fixtures/prepared-sdk.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { TRANSIENT_FIXTURE_DIRECTORY } from '../../../../test/fixtures/transient-fixtures.ts';
import { publishOnce } from '../../release/test/fixtures/publish-once.ts';
import { gateInputDigest } from '../../src/accountability/digests.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import {
  PackageArtifactManifestSchema,
  ReviewTreePackageArtifactManifestSchema,
} from '../../src/package-artifact.ts';
import {
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
} from '../../src/package-identity.ts';
import { createSuiteManifest } from '../../src/suite.ts';
import { packDevkitArtifact } from './packed-devkit.ts';

const PACK_ONLY_EXCLUDED_TOP_LEVEL = new Set([
  'test',
  'docs',
  'examples',
  'traffic-switch',
  'contracts',
]);

/**
 * Author inputs exclude, before any copy or stat operation, the compiler's transient IPC sockets
 * and the transient fixture directories of other tests.
 */
export async function copyQualifiedSource(
  author: string,
  source: string,
  options: { packOnly?: boolean } = {},
) {
  await mkdir(source, { recursive: true });
  await cp(author, source, {
    recursive: true,
    filter: (file) => {
      const name = path.basename(file);
      if (
        (name.startsWith('.') && name.endsWith('.bun-build')) ||
        TRANSIENT_FIXTURE_DIRECTORY.test(name) ||
        [
          '.git',
          'node_modules',
          '.tsbuildinfo',
          '.next',
          'coverage',
          'artifacts',
        ].includes(name)
      ) {
        return false;
      }
      if (!options.packOnly) return true;
      const relative = path.relative(author, file).replaceAll('\\', '/');
      if (relative === '') return true;
      const first = relative.split('/')[0] ?? '';
      if (PACK_ONLY_EXCLUDED_TOP_LEVEL.has(first)) return false;
      if (/^packages\/sdk\/(?:.+\/)?test(?:\/|$)/u.test(relative)) return false;
      return true;
    },
  });
}

/** One committed copy of the author tree per content digest, reused by every clean fixture. */
const QUALIFIED_SOURCE_TEMPLATE_HOLD_LIMIT_MS = 180_000;

async function qualifiedSourceTemplate(
  author: string,
  options: { packOnly?: boolean; treeDigest?: string } = {},
): Promise<string> {
  const packOnly = options.packOnly ?? false;
  const tree =
    options.treeDigest ??
    (await gateInputDigest({
      root: author,
      excludedPaths: [],
      excludedPatterns: [],
    }));
  const key = createHash('sha256')
    .update(
      [
        'qualified-source-template-v3',
        packOnly ? 'pack-only' : 'full',
        tree,
        author,
      ].join('\0'),
    )
    .digest('hex')
    .slice(0, 16);
  const shared = path.join(
    os.tmpdir(),
    `devkit-qualified-source-${process.getuid?.() ?? 'shared'}`,
    `source-${key}`,
  );
  await publishOnce(
    shared,
    async (scratch) => {
      const staged = path.join(scratch, 'source');
      await timedFixture('qualified-source-copy', () =>
        copyQualifiedSource(author, staged, { packOnly }),
      );
      await symlink(path.join(author, 'node_modules'), path.join(staged, 'node_modules'));
      const packageModules = path.join(author, 'packages/sdk/node_modules');
      if (existsSync(packageModules))
        await symlink(packageModules, path.join(staged, 'packages/sdk/node_modules'));
      await timedFixture('qualified-source-git', async () => {
        await git(staged, 'init', '-b', 'main');
        await git(staged, 'config', 'user.name', 'Qualified Suite Fixture');
        await git(staged, 'config', 'user.email', 'suite-fixture@example.invalid');
        await git(staged, 'add', '.');
        await git(staged, 'commit', '-m', 'qualified suite test inputs');
      });
    },
    QUALIFIED_SOURCE_TEMPLATE_HOLD_LIMIT_MS,
  );
  return path.join(shared, 'source');
}

/** Real source and physical author dependencies, committed only inside the scratch fixture. */
export async function qualifiedSourceTree(
  root: string,
  toolStitchkit?: string,
  options: { packOnly?: boolean; treeDigest?: string } = {},
) {
  const author = path.resolve(import.meta.dir, '../../../..');
  const source = path.join(root, 'source');
  const packOnly = options.packOnly ?? true;
  if (toolStitchkit) {
    await timedFixture('qualified-source-copy', () =>
      copyQualifiedSource(author, source, { packOnly }),
    );
    // A genuine older tool installation, never fabricated package version metadata.
    for (const relative of ['.', 'packages/sdk']) {
      const file = path.join(source, relative, 'package.json');
      const metadata = JSON.parse(await readFile(file, 'utf8'));
      if (metadata.dependencies?.stitchkit)
        metadata.dependencies.stitchkit = toolStitchkit;
      if (relative === '.') {
        // This fixture builds the library. Browser/framework test tools are not archive inputs.
        metadata.devDependencies = {
          stitchdevkit: metadata.devDependencies.stitchdevkit,
          '@types/bun': metadata.devDependencies['@types/bun'],
          typescript: metadata.devDependencies.typescript,
          stitchkit: toolStitchkit,
        };
        metadata.overrides.stitchkit = toolStitchkit;
      }
      await writeFile(file, `${JSON.stringify(metadata, null, 2)}\n`);
    }
    await timedFixture('qualified-source-install', () =>
      requireProcess(
        ['bun', 'install', '--ignore-scripts', '--prefer-offline', '--os=*', '--cpu=*'],
        source,
      ),
    );
    await timedFixture('qualified-source-git', async () => {
      await git(source, 'init', '-b', 'main');
      await git(source, 'config', 'user.name', 'Qualified Suite Fixture');
      await git(source, 'config', 'user.email', 'suite-fixture@example.invalid');
      await git(source, 'add', '.');
      await git(source, 'commit', '-m', 'qualified suite test inputs');
    });
    return source;
  }
  const template = await qualifiedSourceTemplate(author, {
    packOnly,
    treeDigest: options.treeDigest,
  });
  await cp(template, source, { recursive: true, verbatimSymlinks: true });
  return source;
}

/** A committed scratch snapshot, not relabelled review artifacts or publication authority. */
export async function qualifiedSuite(root: string, toolStitchkit?: string) {
  const source = await qualifiedSourceTree(root, toolStitchkit);
  const archives = path.join(root, 'archives');
  await timedFixture('qualified-suite-pack', () =>
    requireProcess(
      [
        'bun',
        '-e',
        `import {buildPackageArtifact} from './packages/sdk/src/package-artifact.ts'; await buildPackageArtifact({packageRoot:process.cwd()+'/packages/sdk',outputRoot:process.argv[1]});`,
        archives,
      ],
      source,
    ),
  );
  const { version } = JSON.parse(
    await readFile(path.join(source, 'package.json'), 'utf8'),
  );
  const packages = [];
  let sourceSha = '';
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const archive = `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`;
  const manifest = `${archive}.manifest.json`;
  const metadata = PackageArtifactManifestSchema.parse(
    JSON.parse(await readFile(path.join(archives, manifest), 'utf8')),
  );
  if (sourceSha && sourceSha !== metadata.sourceSha)
    throw new Error('fixture SHA differs');
  sourceSha = metadata.sourceSha;
  packages.push({
    name,
    version,
    archive,
    sha256: metadata.sha256,
    manifest,
    manifestSha256: await fileSha256(path.join(archives, manifest)),
  });
  const suite = createSuiteManifest({ version, sourceSha, packages });
  const manifestPath = path.join(archives, `stitchdevkit-${version}.manifest.json`);
  await writeFile(manifestPath, JSON.stringify(suite));
  return { source, archives, suite, manifestPath };
}

/** How long a test waits for another one packing the shared suite: the pack's own bound and a margin. */
const SHARED_SUITE_HOLD_LIMIT_MS = 180_000;
const SHARED_SUITE_FILE = 'qualified-suite.json';

/**
 * The run's qualified suite of the author tree, copied into `root`: the archives and the suite
 * manifest a consumer installs, without the source they were packed from.
 *
 * The tests that only install a qualified suite all pack the same one, 9 s each (a copy of the
 * tree, a commit, a pack). The run packs it once per tree: the suite is named after the digest of
 * every file the author tree counts and the runtime that packs it (`gateInputDigest`, the digest
 * the run's prepared SDK is checked against), published once (`publishOnce`), and refused when the
 * tree changed while it was packed. Each test gets its own copy, because publishing a suite writes
 * beside its archives.
 *
 * `seams` is what a test of the sharing itself replaces: the author tree, where the run keeps its
 * suites, and the pack.
 */
async function preparedQualifiedSuite(
  scratch: string,
): Promise<{ manifestPath: string }> {
  const archives = path.join(scratch, 'archives');
  const packed = await packDevkitArtifact(archives);
  const review = ReviewTreePackageArtifactManifestSchema.parse(
    JSON.parse(await readFile(packed.manifestPath, 'utf8')),
  );
  const committed = PackageArtifactManifestSchema.parse({
    name: review.name,
    version: review.version,
    sourceSha: review.baseSourceSha,
    archive: review.archive,
    sha256: review.sha256,
  });
  const artifactManifestName = `${committed.archive}.manifest.json`;
  const artifactManifestPath = path.join(archives, artifactManifestName);
  await writeFile(artifactManifestPath, `${JSON.stringify(committed, null, 2)}\n`);
  const suite = createSuiteManifest({
    version: committed.version,
    sourceSha: committed.sourceSha,
    packages: [
      {
        name: DEVKIT_PACKAGE_NAME,
        version: committed.version,
        archive: committed.archive,
        sha256: committed.sha256,
        manifest: artifactManifestName,
        manifestSha256: await fileSha256(artifactManifestPath),
      },
    ],
  });
  const manifestPath = path.join(
    archives,
    `stitchdevkit-${committed.version}.manifest.json`,
  );
  await writeFile(manifestPath, JSON.stringify(suite));
  return { manifestPath };
}

export async function archivedQualifiedSuite(
  root: string,
  seams: {
    author?: string;
    sharedRoot?: string;
    pack?: (scratch: string) => Promise<{ manifestPath: string }>;
  } = {},
) {
  const author = seams.author ?? path.resolve(import.meta.dir, '../../../..');
  const usePrepared =
    !seams.author && !seams.pack && Boolean(Bun.env[PREPARED_SDK_ENVIRONMENT]);
  const pack =
    seams.pack ??
    (usePrepared
      ? (scratch: string) => preparedQualifiedSuite(scratch)
      : (scratch: string) => qualifiedSuite(scratch));
  const treeDigest = () =>
    gateInputDigest({ root: author, excludedPaths: [], excludedPatterns: [] });
  const tree = await treeDigest();
  const key = createHash('sha256')
    .update(
      ['qualified-suite', tree, Bun.version, process.platform, process.arch].join('\0'),
    )
    .digest('hex')
    .slice(0, 16);
  const shared = path.join(
    seams.sharedRoot ??
      path.join(os.tmpdir(), `devkit-qualified-suite-${process.getuid?.() ?? 'shared'}`),
    `suite-${key}`,
  );
  await publishOnce(
    shared,
    async (scratch) => {
      try {
        const { manifestPath } = await pack(scratch);
        await writeFile(
          path.join(scratch, SHARED_SUITE_FILE),
          JSON.stringify({ manifest: path.basename(manifestPath) }),
        );
      } finally {
        // The settled archives are the suite; their source installation is no longer an input.
        await rm(path.join(scratch, 'source'), { recursive: true, force: true });
      }
      if ((await treeDigest()) !== tree)
        throw new Error(
          'qualified-suite-source-changed: the author tree changed while its suite was packed',
        );
    },
    SHARED_SUITE_HOLD_LIMIT_MS,
  );
  const archives = path.join(root, 'archives');
  await cp(path.join(shared, 'archives'), archives, { recursive: true });
  const { manifest } = JSON.parse(
    await readFile(path.join(shared, SHARED_SUITE_FILE), 'utf8'),
  );
  return { archives, manifestPath: path.join(archives, String(manifest)) };
}

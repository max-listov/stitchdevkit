import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { timedFixture } from '../../../../test/fixtures/fixture-timing.ts';
import { git } from '../../../../test/fixtures/git.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { TRANSIENT_FIXTURE_DIRECTORY } from '../../../../test/fixtures/transient-fixtures.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { PackageArtifactManifestSchema } from '../../src/package-artifact.ts';
import {
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
} from '../../src/package-identity.ts';
import { createSuiteManifest } from '../../src/suite.ts';

/**
 * Author inputs exclude, before any copy or stat operation, the compiler's transient IPC sockets
 * and the transient fixture directories of other tests.
 */
export async function copyQualifiedSource(author: string, source: string) {
  await mkdir(source, { recursive: true });
  await cp(author, source, {
    recursive: true,
    filter: (file) => {
      const name = path.basename(file);
      return !(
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
      );
    },
  });
}

/** Real source and physical author dependencies, committed only inside the scratch fixture. */
export async function qualifiedSourceTree(root: string, toolStitchkit?: string) {
  const author = path.resolve(import.meta.dir, '../../../..');
  const source = path.join(root, 'source');
  await timedFixture('qualified-source-copy', () => copyQualifiedSource(author, source));
  if (toolStitchkit) {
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
      requireProcess(['bun', 'install', '--ignore-scripts', '--os=*', '--cpu=*'], source),
    );
  } else {
    await symlink(path.join(author, 'node_modules'), path.join(source, 'node_modules'));
    const packageModules = path.join(author, 'packages/sdk/node_modules');
    if (existsSync(packageModules))
      await symlink(packageModules, path.join(source, 'packages/sdk/node_modules'));
  }
  await timedFixture('qualified-source-git', async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Qualified Suite Fixture');
    await git(source, 'config', 'user.email', 'suite-fixture@example.invalid');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'qualified suite test inputs');
  });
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

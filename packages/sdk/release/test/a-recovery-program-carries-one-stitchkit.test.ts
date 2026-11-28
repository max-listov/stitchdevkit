import { expect, test } from 'bun:test';
import { cp, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { stitchkitInstallation } from './fixtures/stitchkit-installation.ts';

const tempRoot = temporaryRoots();

/*
 * The historical source carries its own install of the same StitchKit the launcher has. Its
 * program embeds launcher modules; the canonical builder binds both to the source's copy.
 */
async function historicalBoundary(): Promise<string> {
  const launcher = stitchkitInstallation(import.meta.dir);
  if (!launcher) throw new Error('The checkout resolves no StitchKit');
  const boundary = path.join(await tempRoot('historical-stitchkit-'), 'scripts/release');
  const modules = path.join(boundary, 'node_modules');
  await mkdir(modules, { recursive: true });
  const siblings = path.dirname(launcher.root);
  for (const name of await readdir(siblings)) {
    if (name === 'stitchkit' || name.startsWith('.')) continue;
    await symlink(path.join(siblings, name), path.join(modules, name));
  }
  await cp(launcher.root, path.join(modules, 'stitchkit'), { recursive: true });
  const launcherModule = path.join(
    import.meta.dir,
    'fixtures/launcher-stitchkit-module.ts',
  );
  await writeFile(
    path.join(boundary, 'entry.ts'),
    [
      "import { createManagedFileBoundary as own } from 'stitchkit/files';",
      `import { launcherBoundaryFactory } from ${JSON.stringify(launcherModule)};`,
      'console.log(own === launcherBoundaryFactory());',
    ].join('\n'),
  );
  return boundary;
}

test('a recovery program built across two installs of one StitchKit packages with one', async () => {
  const boundary = await historicalBoundary();
  const build = path.join(import.meta.dir, 'fixtures/historical-stitchkit-build.ts');
  const out = path.join(boundary, '..', 'program');
  const built = await runProcess([process.execPath, build, boundary, out], boundary);
  expect(built.stderr).toBe('');
  expect(built.exitCode).toBe(0);
  const run = await runProcess([process.execPath, path.join(out, 'program.js')], out);
  expect(run.stdout.trim()).toBe('true');
});

import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deliverDevBuildViaSsh } from '../scripts/dev-delivery/ssh-node.ts';
import {
  createLocalSshNodeFixture,
  packFixtureDevTarball,
} from './dev-delivery-ssh-fixture.ts';
import { minimalPackageArchive } from './fixtures/package-registry.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const LIBRARY = 'devkit-unpublished-library';
const VERSION = '1.0.0-dev.1';

/*
 * A checkout that takes a package from its tree pins a version npm does not have, and a node given
 * the archive of DevKit alone could not install it.
 */
test('a node installs a build whose dependency is only in an archive that came with it', async () => {
  const workRoot = await tempRoot('dev-delivery-tree-package-');
  const node = await createLocalSshNodeFixture(workRoot);
  await node.writeProfile('development', 'fixture-node');
  const build = await packFixtureDevTarball(workRoot, '0.297.0', 'tree', {
    [LIBRARY]: VERSION,
  });
  const archive = path.join(workRoot, 'trees', `${LIBRARY}-${VERSION}.tgz`);
  await mkdir(path.dirname(archive), { recursive: true });
  await writeFile(archive, minimalPackageArchive(LIBRARY, VERSION));
  const deliver = (treePackages: readonly string[]) =>
    deliverDevBuildViaSsh({
      host: 'fixture-host',
      build: { ...build, treePackages },
      confirm: true,
      allowProduction: false,
      ...node.transport,
    });
  await expect(deliver([])).rejects.toThrow(LIBRARY);
  expect(await deliver([archive])).toMatchObject({
    status: 'delivered',
    observedDevBuildHash: build.buildHash,
  });
});

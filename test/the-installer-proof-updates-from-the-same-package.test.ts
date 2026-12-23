import { expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  sealInstallableRelease,
  verifyInstallableRelease,
} from 'stitchdevkit/release/installable';
import { product } from '../packages/sdk/src/product-entry.ts';
import { THIRD_PARTY_NOTICES_FILE } from '../scripts/dependency-inventory.ts';
import { olderRelease } from '../scripts/installer-proof.ts';
import {
  publicReleaseDeclaration,
  trafficSwitchReleaseArtifacts,
} from '../scripts/publication-guard.ts';
import { archiveManifest } from './fixtures/package-registry.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const roots = temporaryRoots();

/*
 * DevKit's own installer is proved by updating from an older release, and the published ones are
 * from before the contract. The older one is therefore this very package under a lower version:
 * the version inside the archive has to move with the names, or the installer refuses it.
 */
test('the older release is the same package under a lower version, sealed as a release of its own', async () => {
  const root = await roots('installer-proof-older-');
  const folder = path.join(root, 'release');
  const stage = path.join(root, 'stage/package');
  await mkdir(folder);
  await mkdir(stage, { recursive: true });
  await writeFile(
    path.join(stage, 'package.json'),
    `${JSON.stringify({ name: 'stitchdevkit', version: '1.2.3', type: 'module' }, null, 2)}\n`,
  );
  const tarballName = 'stitchdevkit-1.2.3.tgz';
  await requireProcess(
    ['tar', '-czf', path.join(folder, tarballName), '-C', path.dirname(stage), 'package'],
    root,
  );
  for (const name of [
    'install.sh',
    THIRD_PARTY_NOTICES_FILE,
    ...trafficSwitchReleaseArtifacts('1.2.3').map((artifact) => artifact.name),
  ])
    await writeFile(path.join(folder, name), `${name}\n`);
  await sealInstallableRelease({
    folder,
    product,
    release: publicReleaseDeclaration({
      version: '1.2.3',
      tarballName,
      builtAt: '2026-01-01T00:00:00Z',
      bunVersion: '1.4.5',
    }),
  });

  const older = path.join(root, 'older');
  await olderRelease(folder, older);
  const { manifest } = await verifyInstallableRelease({
    folder: older,
    product,
    unsigned: true,
  });
  expect(manifest).toMatchObject({
    version: '0.0.1',
    builtAt: '2026-01-01T00:00:00Z',
    requires: [{ tool: 'bun', version: '1.4.5' }],
  });
  expect((await readdir(older)).filter((name) => name.includes('1.2.3'))).toEqual([]);
  expect(await archiveManifest(path.join(older, 'stitchdevkit-0.0.1.tgz'))).toMatchObject(
    {
      name: 'stitchdevkit',
      version: '0.0.1',
      type: 'module',
    },
  );
});

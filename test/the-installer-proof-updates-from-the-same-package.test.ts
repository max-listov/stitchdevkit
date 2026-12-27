import { expect, test } from 'bun:test';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  sealInstallableRelease,
  verifyInstallableRelease,
} from 'stitchdevkit/release/installable';
import { product } from '../packages/sdk/src/product-entry.ts';
import { THIRD_PARTY_NOTICES_FILE } from '../scripts/dependency-inventory.ts';
import { olderRelease } from '../scripts/installer-proof.ts';
import {
  BUN_LICENSE_FILE,
  publicReleaseDeclaration,
} from '../scripts/publication-guard.ts';
import {
  devkitInstaller,
  installedProgramName,
  packInstalledProgram,
  packProgram,
} from '../scripts/release/installed-program.ts';
import { trafficSwitchReleaseArtifacts } from '../scripts/release/traffic-switch-assets.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { THIS_SYSTEM } from './fixtures/this-program-alone.ts';

const roots = temporaryRoots();
const REPOSITORY_ROOT = path.resolve(import.meta.dir, '..');

/** A built package whose compiler writes a program that says the version of the package it is compiled from. */
async function packageOf(root: string, version: string): Promise<string> {
  const packageDir = path.join(root, 'package');
  const commands = path.join(packageDir, 'release/src/node/commands');
  await mkdir(commands, { recursive: true });
  await writeFile(
    path.join(packageDir, 'package.json'),
    `${JSON.stringify({ name: 'stitchdevkit', version, type: 'module' }, null, 2)}\n`,
  );
  await writeFile(
    path.join(commands, 'multicall-compile.js'),
    `import { version } from '../../../../package.json';
await Bun.write(Bun.argv[3], \`#!/bin/sh\\necho "\${version} for \${Bun.argv[4]}"\\n\`);`,
  );
  return packageDir;
}

/*
 * DevKit's own installer is proved by updating from an older release, and the published ones are
 * from before the contract. The older one is therefore this very package under a lower version:
 * the program has to say that version, or the installer refuses it.
 */
test('the older release is the same package under a lower version, sealed as a release of its own', async () => {
  const root = await roots('installer-proof-older-');
  const folder = path.join(root, 'release');
  const builtAt = '2026-01-01T00:00:00.000Z';
  const packageDir = await packageOf(root, '1.2.3');
  await mkdir(folder);
  for (const name of [
    'stitchdevkit-1.2.3.tgz',
    THIRD_PARTY_NOTICES_FILE,
    BUN_LICENSE_FILE,
    ...trafficSwitchReleaseArtifacts('1.2.3').map((artifact) => artifact.name),
  ])
    await writeFile(path.join(folder, name), `${name}\n`);
  await packInstalledProgram({
    repositoryRoot: REPOSITORY_ROOT,
    packageDir,
    releaseDir: folder,
    workRoot: path.join(root, 'program'),
    version: '1.2.3',
    builtAt,
    systems: [THIS_SYSTEM],
  });
  await sealInstallableRelease({
    folder,
    installer: devkitInstaller(),
    partial: true,
    release: publicReleaseDeclaration({
      version: '1.2.3',
      tarballName: 'stitchdevkit-1.2.3.tgz',
      builtAt,
    }),
  });

  const older = path.join(root, 'older');
  await olderRelease({
    repositoryRoot: REPOSITORY_ROOT,
    folder,
    packageDir,
    older,
    workRoot: root,
  });
  const { manifest } = await verifyInstallableRelease({
    folder: older,
    product,
    unsigned: true,
  });
  expect(manifest).toMatchObject({ version: '0.0.1', builtAt });
  expect((await readdir(older)).filter((name) => name.includes('1.2.3'))).toEqual([]);
  const says = async (release: string, version: string) => {
    const unpacked = path.join(root, `unpacked-${version}`);
    await mkdir(unpacked);
    const archive = path.join(release, installedProgramName(version, THIS_SYSTEM));
    await runProcess(['tar', '-xzf', archive, '-C', unpacked], root);
    return (await runProcess([path.join(unpacked, 'devkit')], root)).stdout.trim();
  };
  expect(await says(older, '0.0.1')).toBe(`0.0.1 for ${THIS_SYSTEM}`);
  expect(await says(folder, '1.2.3')).toBe(`1.2.3 for ${THIS_SYSTEM}`);
});

test('the archive of a program has the same bytes every time, the moment it is given and the right to run', async () => {
  const root = await roots('packed-program-');
  const program = new Uint8Array(700).fill(1);
  const at = new Date('2026-01-01T00:00:00Z');
  const packed = await packProgram(program, at);
  expect(await packProgram(program, at)).toEqual(packed);
  await writeFile(path.join(root, 'program.tgz'), packed);
  await runProcess(['tar', '-xzf', 'program.tgz'], root);
  const unpacked = await stat(path.join(root, 'devkit'));
  expect(unpacked.mode & 0o777).toBe(0o755);
  expect(unpacked.mtime).toEqual(at);
  expect(unpacked.size).toBe(program.length);
});

import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildSignedReleaseFixture,
  INSTALL_SCRIPT,
} from './fixtures/install-script-fixture.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('contrib/install.sh integrity, recovery, and owned prefix checks', () => {
  test('fast-path verifies CLI entrypoint integrity and recovers when deleted or corrupted', async () => {
    const root = await tempRoot('install-fast-path-');
    const release = await buildSignedReleaseFixture(root, 'fast');
    const prefix = path.join(root, 'prefix');
    const binDir = path.join(root, 'bin');
    const cliPath = path.join(prefix, 'package/release/src/devkit-cli.js');
    const shimPath = path.join(binDir, 'devkit');

    // Initial install (--no-install-deps) succeeds and runs CLI.
    const install1 = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release.releaseDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(install1.exitCode, install1.stderr).toBe(0);
    expect(JSON.parse(install1.stdout.trim())).toMatchObject({ action: 'installed' });

    const ver1 = await runProcess([shimPath, '--version'], root);
    expect(ver1.exitCode, ver1.stderr).toBe(0);
    expect(ver1.stdout.trim()).toBe(`devkit ${release.version}`);

    // Intact repeat install takes fast-path (repaired: false) even when archive is absent from a sums-only dir.
    const sumsOnlyDir = path.join(root, 'sums-only');
    await mkdir(sumsOnlyDir, { recursive: true });
    await writeFile(
      path.join(sumsOnlyDir, 'SHA256SUMS'),
      await readFile(path.join(release.releaseDir, 'SHA256SUMS')),
    );
    await writeFile(
      path.join(sumsOnlyDir, 'SHA256SUMS.sig'),
      await readFile(path.join(release.releaseDir, 'SHA256SUMS.sig')),
    );
    const fastHit = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        sumsOnlyDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(fastHit.exitCode, fastHit.stderr).toBe(0);
    expect(JSON.parse(fastHit.stdout.trim())).toMatchObject({
      fromVersion: release.version,
      toVersion: release.version,
      action: 'noop',
      repaired: false,
    });

    // Deleting cli.js with intact shim and .install-state breaks fast-path -> explicit error if archive unavailable.
    await rm(cliPath);
    const missingArchiveFail = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        sumsOnlyDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(missingArchiveFail.exitCode).toBe(3);
    expect(missingArchiveFail.stderr).toContain('is missing from');

    // With archive available, deleted cli.js triggers recovery (repaired: true) and restores working CLI.
    const recoverDeleted = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release.releaseDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(recoverDeleted.exitCode, recoverDeleted.stderr).toBe(0);
    expect(JSON.parse(recoverDeleted.stdout.trim())).toMatchObject({
      fromVersion: release.version,
      toVersion: release.version,
      action: 'noop',
      repaired: true,
    });
    const verRecovered = await runProcess([shimPath, '--version'], root);
    expect(verRecovered.exitCode, verRecovered.stderr).toBe(0);
    expect(verRecovered.stdout.trim()).toBe(`devkit ${release.version}`);

    // Truncating cli.js to 0 bytes also breaks fast-path and recovers.
    await writeFile(cliPath, '');
    const recoverEmpty = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release.releaseDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(recoverEmpty.exitCode, recoverEmpty.stderr).toBe(0);
    expect(JSON.parse(recoverEmpty.stdout.trim())).toMatchObject({
      action: 'noop',
      repaired: true,
    });

    // Under NEED_DEPS=1 (normal Bun install with node_modules), non-empty corrupt JS is caught by `shim --version`.
    await mkdir(path.join(prefix, 'package/node_modules'), { recursive: true });
    const statePath = path.join(prefix, '.install-state');
    const originalState = await readFile(statePath, 'utf8');
    await writeFile(
      statePath,
      originalState.replace('deps_installed=0', 'deps_installed=1'),
    );

    // Positive control: intact install under NEED_DEPS=1 hits fast-path via `shim --version`.
    const depsFastHit = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        sumsOnlyDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--json',
      ],
      root,
    );
    expect(depsFastHit.exitCode, depsFastHit.stderr).toBe(0);
    expect(JSON.parse(depsFastHit.stdout.trim())).toMatchObject({
      action: 'noop',
      repaired: false,
    });

    // Negative control: syntax-corrupted non-empty cli.js fails `shim --version` and triggers recovery.
    await writeFile(cliPath, 'export const broken = ;\n');
    const recoverCorrupt = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release.releaseDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--json',
      ],
      root,
    );
    expect(recoverCorrupt.exitCode, recoverCorrupt.stderr).toBe(0);
    expect(JSON.parse(recoverCorrupt.stdout.trim())).toMatchObject({
      action: 'noop',
      repaired: true,
    });
    const verAfterCorrupt = await runProcess([shimPath, '--version'], root);
    expect(verAfterCorrupt.exitCode, verAfterCorrupt.stderr).toBe(0);
    expect(verAfterCorrupt.stdout.trim()).toBe(`devkit ${release.version}`);
  });

  test('staged archive lacking non-empty CLI entrypoint is refused before swap without harming existing install', async () => {
    const root = await tempRoot('install-staged-cli-');
    const goodRelease = await buildSignedReleaseFixture(root, 'good', {
      version: '0.99.1',
    });
    const brokenRelease = await buildSignedReleaseFixture(root, 'broken', {
      version: '0.99.2',
      omitCli: true,
    });
    const prefix = path.join(root, 'prefix');
    const binDir = path.join(root, 'bin');

    const installed = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        goodRelease.releaseDir,
        '--pubkey',
        goodRelease.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(installed.exitCode, installed.stderr).toBe(0);

    const refused = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        brokenRelease.releaseDir,
        '--pubkey',
        brokenRelease.pubKeyPath,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--no-install-deps',
      ],
      root,
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('lacks non-empty CLI entrypoint');

    // Existing working install remains completely intact.
    const ver = await runProcess([path.join(binDir, 'devkit'), '--version'], root);
    expect(ver.exitCode, ver.stderr).toBe(0);
    expect(ver.stdout.trim()).toBe('devkit 0.99.1');
  });

  test('install refuses occupied foreign, symlink, and unreadable package directories before any write, while fresh install and owned update succeed', async () => {
    const root = await tempRoot('install-owned-prefix-');
    const release1 = await buildSignedReleaseFixture(root, 'v1', { version: '0.99.1' });
    const release2 = await buildSignedReleaseFixture(root, 'v2', { version: '0.99.2' });

    // 1. Foreign package directory with user files is refused before writing to PREFIX or BIN_DIR.
    const foreignPrefix = path.join(root, 'foreign-prefix');
    const foreignPkg = path.join(foreignPrefix, 'package');
    const foreignBin = path.join(root, 'foreign-bin');
    await mkdir(foreignPkg, { recursive: true });
    const foreignManifest = '{"name":"unrelated-product","version":"2.0.0"}\n';
    await writeFile(path.join(foreignPkg, 'package.json'), foreignManifest);
    await writeFile(path.join(foreignPkg, 'note'), 'keep-this-user-file\n');

    const foreignInstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release1.releaseDir,
        '--pubkey',
        release1.pubKeyPath,
        '--prefix',
        foreignPrefix,
        '--bin-dir',
        foreignBin,
        '--no-install-deps',
      ],
      root,
    );
    expect(foreignInstall.exitCode).toBe(1);
    expect(foreignInstall.stderr).toContain('unrelated-product');
    expect(await readFile(path.join(foreignPkg, 'package.json'), 'utf8')).toBe(
      foreignManifest,
    );
    expect(await readFile(path.join(foreignPkg, 'note'), 'utf8')).toBe(
      'keep-this-user-file\n',
    );
    expect(await readdir(foreignPrefix)).toEqual(['package']);
    expect(await Bun.file(path.join(foreignBin, 'devkit')).exists()).toBe(false);

    // Consistency with --uninstall on the same foreign prefix.
    const foreignUninstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        foreignPrefix,
        '--bin-dir',
        foreignBin,
      ],
      root,
    );
    expect(foreignUninstall.exitCode).toBe(1);
    expect(foreignUninstall.stderr).toContain('unrelated-product');
    expect(await readFile(path.join(foreignPkg, 'note'), 'utf8')).toBe(
      'keep-this-user-file\n',
    );

    // 2. Symlink package directory is refused before writing to PREFIX or BIN_DIR.
    const linkPrefix = path.join(root, 'link-prefix');
    const linkTarget = path.join(root, 'link-target');
    const linkBin = path.join(root, 'link-bin');
    await mkdir(linkPrefix, { recursive: true });
    await mkdir(linkTarget, { recursive: true });
    await writeFile(
      path.join(linkTarget, 'package.json'),
      '{"name":"stitchdevkit","version":"0.99.0"}\n',
    );
    await writeFile(path.join(linkTarget, 'note'), 'target-untouched\n');
    await symlink(linkTarget, path.join(linkPrefix, 'package'));

    const linkInstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release1.releaseDir,
        '--pubkey',
        release1.pubKeyPath,
        '--prefix',
        linkPrefix,
        '--bin-dir',
        linkBin,
        '--no-install-deps',
      ],
      root,
    );
    expect(linkInstall.exitCode).toBe(1);
    expect(linkInstall.stderr).toContain('not a regular directory');
    expect(await readFile(path.join(linkTarget, 'note'), 'utf8')).toBe(
      'target-untouched\n',
    );
    expect(await readdir(linkPrefix)).toEqual(['package']);
    expect(await Bun.file(path.join(linkBin, 'devkit')).exists()).toBe(false);

    // 3. Corrupt/unreadable package.json (no readable name) is refused before any write.
    const corruptPrefix = path.join(root, 'corrupt-prefix');
    const corruptPkg = path.join(corruptPrefix, 'package');
    const corruptBin = path.join(root, 'corrupt-bin');
    await mkdir(corruptPkg, { recursive: true });
    await writeFile(path.join(corruptPkg, 'package.json'), '{not-valid-json\n');
    await writeFile(path.join(corruptPkg, 'note'), 'corrupt-keep\n');

    const corruptInstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release1.releaseDir,
        '--pubkey',
        release1.pubKeyPath,
        '--prefix',
        corruptPrefix,
        '--bin-dir',
        corruptBin,
        '--no-install-deps',
      ],
      root,
    );
    expect(corruptInstall.exitCode).toBe(1);
    expect(corruptInstall.stderr).toContain('no readable package name');
    expect(await readFile(path.join(corruptPkg, 'note'), 'utf8')).toBe('corrupt-keep\n');
    expect(await readdir(corruptPrefix)).toEqual(['package']);
    expect(await Bun.file(path.join(corruptBin, 'devkit')).exists()).toBe(false);

    // 4. Empty prefix: fresh install succeeds.
    const ownedPrefix = path.join(root, 'owned-prefix');
    const ownedBin = path.join(root, 'owned-bin');
    const freshInstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release1.releaseDir,
        '--pubkey',
        release1.pubKeyPath,
        '--prefix',
        ownedPrefix,
        '--bin-dir',
        ownedBin,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(freshInstall.exitCode, freshInstall.stderr).toBe(0);
    expect(JSON.parse(freshInstall.stdout.trim())).toMatchObject({
      fromVersion: null,
      toVersion: '0.99.1',
      action: 'installed',
    });
    const ver1 = await runProcess([path.join(ownedBin, 'devkit'), '--version'], root);
    expect(ver1.exitCode, ver1.stderr).toBe(0);
    expect(ver1.stdout.trim()).toBe('devkit 0.99.1');

    // 5. Updating a verified existing stitchdevkit installation succeeds.
    const updateInstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release2.releaseDir,
        '--pubkey',
        release2.pubKeyPath,
        '--prefix',
        ownedPrefix,
        '--bin-dir',
        ownedBin,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(updateInstall.exitCode, updateInstall.stderr).toBe(0);
    expect(JSON.parse(updateInstall.stdout.trim())).toMatchObject({
      fromVersion: '0.99.1',
      toVersion: '0.99.2',
      action: 'updated',
    });
    const ver2 = await runProcess([path.join(ownedBin, 'devkit'), '--version'], root);
    expect(ver2.exitCode, ver2.stderr).toBe(0);
    expect(ver2.stdout.trim()).toBe('devkit 0.99.2');
  });
});

import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  buildSignedReleaseFixture,
  createPosixOnlyBinDir,
  INSTALL_SCRIPT,
} from './fixtures/install-script-fixture.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('the installed devkit in the terminal of a clean machine', () => {
  test('starts with the Bun of the installer, and finds another one when that is gone', async () => {
    const root = await tempRoot('install-clean-machine-');
    const release = await buildSignedReleaseFixture(root, 'clean', {
      cliBody:
        "console.log(process.argv.includes('--version') ? 'devkit 0.99.1' : Bun.which('bun'));",
    });
    const home = path.join(root, 'home');
    const bunHome = path.join(home, '.bun/bin');
    await mkdir(bunHome, { recursive: true });
    await symlink(process.execPath, path.join(bunHome, 'bun'));
    /* No Bun on PATH, as in a terminal that was open before Bun was installed. */
    const system = path.join(root, 'system');
    await mkdir(system);
    for (const folder of ['/usr/bin', '/bin'])
      for (const name of await readdir(folder))
        if (!/^(?:bun|bunx|node|nodejs)$/u.test(name))
          // tolerates: one name stands in both folders.
          await symlink(path.join(folder, name), path.join(system, name)).catch(() => {});
    const environment = { HOME: home, PATH: system };
    const install = () =>
      runProcess(
        [
          '/bin/sh',
          INSTALL_SCRIPT,
          ...['--from', release.releaseDir, '--pubkey', release.pubKeyPath, '--json'],
        ],
        root,
        { environment },
      );
    const installed = await install();
    expect(installed.exitCode, installed.stderr).toBe(0);
    const report = JSON.parse(installed.stdout.trim());
    expect(report).toMatchObject({ action: 'installed' });
    expect(report.warnings).toEqual([
      expect.stringContaining(`${home}/.local/bin is not on PATH`),
    ]);
    const devkit = path.join(home, '.local/bin/devkit');
    const ask = (over: Record<string, string> = {}, ...args: string[]) =>
      runProcess([devkit, ...args], root, { environment: { ...environment, ...over } });
    expect((await ask({}, '--version')).stdout.trim()).toBe('devkit 0.99.1');
    /* What devkit starts by name finds the same Bun. */
    expect((await ask()).stdout.trim()).toBe(path.join(bunHome, 'bun'));
    expect(JSON.parse((await install()).stdout.trim())).toMatchObject({
      action: 'noop',
      repaired: false,
    });
    await rm(path.join(bunHome, 'bun'));
    const missing = await ask({}, '--version');
    expect(missing.exitCode).toBe(127);
    expect(missing.stderr.trim()).toBe(
      `devkit: Bun is not installed; it was looked for on PATH and at ${bunHome}/bun`,
    );
    const elsewhere = path.join(root, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(process.execPath, path.join(elsewhere, 'bun'));
    expect(
      (await ask({ PATH: `${elsewhere}:${system}` }, '--version')).stdout.trim(),
    ).toBe('devkit 0.99.1');
  });
});

describe('contrib/install.sh ownership and uninstall controls', () => {
  test('uninstall refuses foreign, ambiguous, and symlink targets without mutating any bytes', async () => {
    const root = await tempRoot('install-uninstall-guard-');
    const posixBinDir = await createPosixOnlyBinDir(root);

    // 1. Clean prefix with no install and a foreign devkit shim targeting another prefix is a safe no-op.
    const emptyPrefix = path.join(root, 'empty-prefix');
    const sharedBin = path.join(root, 'shared-bin');
    await mkdir(emptyPrefix, { recursive: true });
    await mkdir(sharedBin, { recursive: true });
    const otherShimContent = [
      '#!/bin/sh',
      '# stitchdevkit-install-shim',
      'set -eu',
      'exec bun \'/some/other/prefix/package/release/src/devkit-cli.js\' "$@"',
      '',
    ].join('\n');
    const foreignShimPath = path.join(sharedBin, 'devkit');
    await writeFile(foreignShimPath, otherShimContent);
    await chmod(foreignShimPath, 0o755);

    const noopUninstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        emptyPrefix,
        '--bin-dir',
        sharedBin,
        '--json',
      ],
      root,
    );
    expect(noopUninstall.exitCode, noopUninstall.stderr).toBe(0);
    expect(JSON.parse(noopUninstall.stdout.trim())).toMatchObject({
      tool: 'stitchdevkit',
      fromVersion: null,
      toVersion: null,
      action: 'noop',
    });
    expect(await readFile(foreignShimPath, 'utf8')).toBe(otherShimContent);

    // 2. Foreign product directory without .install-state is refused (also without bun/node on PATH).
    const foreignPrefix = path.join(root, 'foreign-prefix');
    const foreignPkg = path.join(foreignPrefix, 'package');
    await mkdir(foreignPkg, { recursive: true });
    const foreignManifest = '{"name":"unrelated-product","version":"2.0.0"}\n';
    await writeFile(path.join(foreignPkg, 'package.json'), foreignManifest);
    await writeFile(path.join(foreignPkg, 'keep.txt'), 'precious-data\n');

    const foreignRefused = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        foreignPrefix,
        '--bin-dir',
        path.join(root, 'foreign-bin'),
      ],
      root,
      { environment: { PATH: posixBinDir, HOME: root } },
    );
    expect(foreignRefused.exitCode).not.toBe(0);
    expect(foreignRefused.stderr).toContain('unrelated-product');
    expect(await readFile(path.join(foreignPkg, 'keep.txt'), 'utf8')).toBe(
      'precious-data\n',
    );
    expect(await readFile(path.join(foreignPkg, 'package.json'), 'utf8')).toBe(
      foreignManifest,
    );

    // 3. Ambiguous directory: package.json claims stitchdevkit, but lacks both .install-state and matching shim.
    const ambiguousPrefix = path.join(root, 'ambiguous-prefix');
    const ambiguousPkg = path.join(ambiguousPrefix, 'package');
    await mkdir(ambiguousPkg, { recursive: true });
    await writeFile(
      path.join(ambiguousPkg, 'package.json'),
      '{\n  "name": "stitchdevkit",\n  "version": "0.99.1"\n}\n',
    );
    await writeFile(path.join(ambiguousPkg, 'checkout-file.txt'), 'unowned\n');

    const ambiguousRefused = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        ambiguousPrefix,
        '--bin-dir',
        sharedBin,
      ],
      root,
      { environment: { PATH: posixBinDir, HOME: root } },
    );
    expect(ambiguousRefused.exitCode).not.toBe(0);
    expect(ambiguousRefused.stderr).toContain('lacks both a valid .install-state');
    expect(await readFile(path.join(ambiguousPkg, 'checkout-file.txt'), 'utf8')).toBe(
      'unowned\n',
    );
    expect(await readFile(foreignShimPath, 'utf8')).toBe(otherShimContent);

    // 4. Symlink .install-state is refused even when package.json and shim match, leaving all bytes intact.
    const symlinkPrefix = path.join(root, 'symlink-prefix');
    const symlinkBin = path.join(root, 'symlink-bin');
    const release = await buildSignedReleaseFixture(root, 'sym-ok');
    const installed = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release.releaseDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        symlinkPrefix,
        '--bin-dir',
        symlinkBin,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    expect(installed.exitCode, installed.stderr).toBe(0);

    const externalState = path.join(root, 'external-state.txt');
    await writeFile(externalState, 'tarball_sha256=abc\ndeps_installed=0\n');
    await rm(path.join(symlinkPrefix, '.install-state'));
    await symlink(externalState, path.join(symlinkPrefix, '.install-state'));

    const symlinkStateRefused = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        symlinkPrefix,
        '--bin-dir',
        symlinkBin,
      ],
      root,
    );
    expect(symlinkStateRefused.exitCode).not.toBe(0);
    expect(symlinkStateRefused.stderr).toContain('symbolic link');
    expect(
      await Bun.file(path.join(symlinkPrefix, 'package/package.json')).exists(),
    ).toBe(true);
    expect(await Bun.file(path.join(symlinkBin, 'devkit')).exists()).toBe(true);
    expect(await readFile(externalState, 'utf8')).toBe(
      'tarball_sha256=abc\ndeps_installed=0\n',
    );

    // 5. Symlink package directory is also refused with zero mutations.
    const linkPkgPrefix = path.join(root, 'link-pkg-prefix');
    const realTarget = path.join(root, 'real-target');
    await mkdir(linkPkgPrefix, { recursive: true });
    await mkdir(realTarget, { recursive: true });
    await writeFile(
      path.join(realTarget, 'package.json'),
      '{"name":"stitchdevkit","version":"0.99.1"}\n',
    );
    await writeFile(path.join(realTarget, 'sentinel.txt'), 'safe\n');
    await symlink(realTarget, path.join(linkPkgPrefix, 'package'));
    await writeFile(
      path.join(linkPkgPrefix, '.install-state'),
      'tarball_sha256=deadbeef\ndeps_installed=0\n',
    );

    const linkPkgRefused = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        linkPkgPrefix,
        '--bin-dir',
        path.join(root, 'link-pkg-bin'),
      ],
      root,
    );
    expect(linkPkgRefused.exitCode).not.toBe(0);
    expect(linkPkgRefused.stderr).toContain('not a regular directory');
    expect(await readFile(path.join(realTarget, 'sentinel.txt'), 'utf8')).toBe('safe\n');
    expect(await Bun.file(path.join(linkPkgPrefix, '.install-state')).exists()).toBe(
      true,
    );
  });

  test('confirmed install uninstalls cleanly and repeat uninstall reports noop', async () => {
    const root = await tempRoot('install-uninstall-ok-');
    const release = await buildSignedReleaseFixture(root, 'clean');
    const prefix = path.join(root, 'prefix');
    const binDir = path.join(root, 'bin');

    const first = await runProcess(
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
    expect(first.exitCode, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout.trim())).toMatchObject({
      action: 'installed',
      toVersion: release.version,
    });

    const removed = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--json',
      ],
      root,
    );
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(JSON.parse(removed.stdout.trim())).toMatchObject({
      tool: 'stitchdevkit',
      fromVersion: release.version,
      toVersion: null,
      action: 'uninstalled',
    });
    expect(await Bun.file(path.join(prefix, 'package/package.json')).exists()).toBe(
      false,
    );
    expect(await Bun.file(path.join(prefix, '.install-state')).exists()).toBe(false);
    expect(await Bun.file(path.join(binDir, 'devkit')).exists()).toBe(false);

    const repeat = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--json',
      ],
      root,
    );
    expect(repeat.exitCode, repeat.stderr).toBe(0);
    expect(JSON.parse(repeat.stdout.trim())).toMatchObject({
      tool: 'stitchdevkit',
      fromVersion: null,
      toVersion: null,
      action: 'noop',
    });

    // Compatibility: deleting .install-state while keeping a valid matching shim still uninstalls cleanly.
    const reinstall = await runProcess(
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
    expect(reinstall.exitCode, reinstall.stderr).toBe(0);
    await rm(path.join(prefix, '.install-state'));

    const withoutState = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--uninstall',
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--json',
      ],
      root,
    );
    expect(withoutState.exitCode, withoutState.stderr).toBe(0);
    expect(JSON.parse(withoutState.stdout.trim())).toMatchObject({
      fromVersion: release.version,
      toVersion: null,
      action: 'uninstalled',
    });
    expect(await Bun.file(path.join(prefix, 'package/package.json')).exists()).toBe(
      false,
    );
    expect(await Bun.file(path.join(binDir, 'devkit')).exists()).toBe(false);
  });
});

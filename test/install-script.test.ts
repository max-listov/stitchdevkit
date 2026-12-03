import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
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
import { fileSha256 } from 'stitchdevkit';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '..');
const INSTALL_SCRIPT = path.join(REPOSITORY_ROOT, 'contrib/install.sh');
const tempRoot = temporaryRoots();

const signingKeys = generateKeyPairSync('ed25519');
const publicKeyPem = String(
  signingKeys.publicKey.export({ type: 'spki', format: 'pem' }),
);

interface SyntheticReleaseOptions {
  version?: string;
  packageName?: string;
  binRel?: string;
  cliBody?: string;
  omitCli?: boolean;
}

interface SyntheticRelease {
  releaseDir: string;
  pubKeyPath: string;
  tarballPath: string;
  version: string;
}

async function buildSignedReleaseFixture(
  root: string,
  name: string,
  options: SyntheticReleaseOptions = {},
): Promise<SyntheticRelease> {
  const version = options.version ?? '0.99.1';
  const packageName = options.packageName ?? 'stitchdevkit';
  const binRel = options.binRel ?? 'release/src/devkit-cli.js';
  const stageDir = path.join(root, `${name}-stage`);
  const pkgDir = path.join(stageDir, 'package');
  const releaseDir = path.join(root, `${name}-release`);
  await mkdir(pkgDir, { recursive: true });
  await mkdir(releaseDir, { recursive: true });

  await writeFile(
    path.join(pkgDir, 'package.json'),
    `${JSON.stringify(
      {
        name: packageName,
        version,
        type: 'module',
        bin: { devkit: binRel },
      },
      null,
      2,
    )}\n`,
  );

  if (!options.omitCli) {
    const cliRel = binRel.replace(/^\.\//, '');
    const cliPath = path.join(pkgDir, cliRel);
    await mkdir(path.dirname(cliPath), { recursive: true });
    await writeFile(
      cliPath,
      options.cliBody ??
        `if (process.argv.includes('--version')) {\n  console.log('devkit ${version}');\n  process.exit(0);\n}\nconsole.log('ok');\n`,
    );
  }

  const tarballName = `stitchdevkit-${version}.tgz`;
  const tarballPath = path.join(releaseDir, tarballName);
  await requireProcess(['tar', '-czf', tarballPath, '-C', stageDir, 'package'], root);
  const digest = await fileSha256(tarballPath);
  const sumsText = `${digest}  ${tarballName}\n`;
  const sumsPath = path.join(releaseDir, 'SHA256SUMS');
  await writeFile(sumsPath, sumsText);
  const signature = sign(null, Buffer.from(sumsText, 'utf8'), signingKeys.privateKey);
  await writeFile(path.join(releaseDir, 'SHA256SUMS.sig'), signature);

  const pubKeyPath = path.join(root, `${name}-public.pem`);
  await writeFile(pubKeyPath, publicKeyPem);

  return { releaseDir, pubKeyPath, tarballPath, version };
}

async function createPosixOnlyBinDir(root: string): Promise<string> {
  const binDir = path.join(root, 'posix-only-bin');
  await mkdir(binDir, { recursive: true });
  const tools = ['uname', 'awk', 'sed', 'head', 'grep', 'rm', 'rmdir', 'cat'];
  for (const tool of tools) {
    const resolved = Bun.which(tool);
    if (!resolved) throw new Error(`Missing required POSIX tool on host: ${tool}`);
    await symlink(resolved, path.join(binDir, tool));
  }
  return binDir;
}

describe('contrib/install.sh ownership and integrity controls', () => {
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
      previousVersion: null,
      installedVersion: null,
      changed: false,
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
        '--dir',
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

  test('confirmed install uninstalls cleanly and repeat uninstall reports changed: false', async () => {
    const root = await tempRoot('install-uninstall-ok-');
    const release = await buildSignedReleaseFixture(root, 'clean');
    const prefix = path.join(root, 'prefix');
    const binDir = path.join(root, 'bin');

    const first = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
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
      changed: true,
      installedVersion: release.version,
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
      previousVersion: release.version,
      installedVersion: null,
      changed: true,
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
      previousVersion: null,
      installedVersion: null,
      changed: false,
    });

    // Compatibility: deleting .install-state while keeping a valid matching shim still uninstalls cleanly.
    const reinstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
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
      previousVersion: release.version,
      installedVersion: null,
      changed: true,
    });
    expect(await Bun.file(path.join(prefix, 'package/package.json')).exists()).toBe(
      false,
    );
    expect(await Bun.file(path.join(binDir, 'devkit')).exists()).toBe(false);
  });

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
        '--dir',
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
    expect(JSON.parse(install1.stdout.trim())).toMatchObject({ changed: true });

    const ver1 = await runProcess([shimPath, '--version'], root);
    expect(ver1.exitCode, ver1.stderr).toBe(0);
    expect(ver1.stdout.trim()).toBe(`devkit ${release.version}`);

    // Intact repeat install takes fast-path (changed: false) even when archive is absent from a sums-only dir.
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
        '--dir',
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
      previousVersion: release.version,
      installedVersion: release.version,
      changed: false,
    });

    // Deleting cli.js with intact shim and .install-state breaks fast-path -> explicit error if archive unavailable.
    await rm(cliPath);
    const missingArchiveFail = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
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

    // With archive available, deleted cli.js triggers recovery (changed: true) and restores working CLI.
    const recoverDeleted = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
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
      previousVersion: release.version,
      installedVersion: release.version,
      changed: true,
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
        '--dir',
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
    expect(JSON.parse(recoverEmpty.stdout.trim())).toMatchObject({ changed: true });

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
        '--dir',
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
    expect(JSON.parse(depsFastHit.stdout.trim())).toMatchObject({ changed: false });

    // Negative control: syntax-corrupted non-empty cli.js fails `shim --version` and triggers recovery.
    await writeFile(cliPath, 'export const broken = ;\n');
    const recoverCorrupt = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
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
    expect(JSON.parse(recoverCorrupt.stdout.trim())).toMatchObject({ changed: true });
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
        '--dir',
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
        '--dir',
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
        '--dir',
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
        '--dir',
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
        '--dir',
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
        '--dir',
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
      previousVersion: null,
      installedVersion: '0.99.1',
      changed: true,
    });
    const ver1 = await runProcess([path.join(ownedBin, 'devkit'), '--version'], root);
    expect(ver1.exitCode, ver1.stderr).toBe(0);
    expect(ver1.stdout.trim()).toBe('devkit 0.99.1');

    // 5. Updating a verified existing stitchdevkit installation succeeds.
    const updateInstall = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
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
      previousVersion: '0.99.1',
      installedVersion: '0.99.2',
      changed: true,
    });
    const ver2 = await runProcess([path.join(ownedBin, 'devkit'), '--version'], root);
    expect(ver2.exitCode, ver2.stderr).toBe(0);
    expect(ver2.stdout.trim()).toBe('devkit 0.99.2');
  });
});

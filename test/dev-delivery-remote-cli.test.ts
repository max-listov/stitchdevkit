import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatDevGenerationName } from '../packages/sdk/release/src/node/update/dev-build.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import {
  deliverDevBuildLocally,
  resolveDevDeliveryPaths,
} from '../scripts/dev-delivery/local-node.ts';
import {
  parseRemoteDevDeliveryArgs,
  runRemoteDevDeliveryCli,
} from '../scripts/dev-delivery/remote-cli.ts';
import { writeNodeZone } from './fixtures/node-zone.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const VERSION = '0.297.0';
const HASH = sha256Hex('remote-cli-build');
const GENERATION = formatDevGenerationName(VERSION, HASH);

/*
 * The remote runner is the program `dev:deliver --ssh` copies to a node and runs there; the SSH
 * tests drive it as a bundle in a child process. Its own arguments and its read-only dry-run are
 * read here directly, so the module the node executes is one a test loads.
 */
describe('the dev delivery remote runner', () => {
  test('reads a deliver and a restore and refuses what it does not know', () => {
    expect(
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--dry-run',
        '--version',
        VERSION,
        '--build-hash',
        HASH,
      ]),
    ).toMatchObject({ command: 'deliver', dryRun: true, tarball: undefined });
    expect(parseRemoteDevDeliveryArgs(['restore', '--dry-run'])).toMatchObject({
      command: 'restore',
      dryRun: true,
    });
    expect(() =>
      parseRemoteDevDeliveryArgs(['deliver', '--version', VERSION, '--build-hash', HASH]),
    ).toThrow('dev-delivery-remote-usage');
    expect(() =>
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--dry-run',
        '--version',
        VERSION,
        '--build-hash',
        HASH.slice(0, 12),
      ]),
    ).toThrow('dev-delivery-remote-build-hash-invalid');
    expect(() => parseRemoteDevDeliveryArgs(['restore', '--force'])).toThrow(
      'dev-delivery-remote-unknown-option',
    );
    expect(() => parseRemoteDevDeliveryArgs(['wipe'])).toThrow(
      'dev-delivery-remote-unknown-command',
    );
    const switchSha = sha256Hex('switch-bytes');
    expect(
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--tarball',
        '/tmp/stitchdevkit.tgz',
        '--version',
        VERSION,
        '--build-hash',
        HASH,
        '--traffic-switch-asset',
        `/tmp/devkit-switch-${VERSION}-linux-amd64`,
        '--traffic-switch-sha256',
        switchSha,
      ]),
    ).toMatchObject({
      command: 'deliver',
      trafficSwitch: {
        path: `/tmp/devkit-switch-${VERSION}-linux-amd64`,
        sha256: switchSha,
        version: VERSION,
      },
    });
    expect(() =>
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--tarball',
        '/tmp/stitchdevkit.tgz',
        '--version',
        VERSION,
        '--build-hash',
        HASH,
        '--traffic-switch-asset',
        `/tmp/devkit-switch-${VERSION}-linux-amd64`,
      ]),
    ).toThrow('are given together');
    expect(() =>
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--tarball',
        '/tmp/stitchdevkit.tgz',
        '--version',
        VERSION,
        '--build-hash',
        HASH,
        '--traffic-switch-asset',
        `/tmp/devkit-switch-${VERSION}-linux-amd64`,
        '--traffic-switch-sha256',
        'not-a-digest',
      ]),
    ).toThrow('dev-delivery-remote-traffic-switch-invalid');
    expect(() =>
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--tarball',
        '/tmp/stitchdevkit.tgz',
        '--version',
        VERSION,
        '--build-hash',
        HASH,
        '--traffic-switch-asset',
        '/tmp/devkit-switch-0.999.0-linux-amd64',
        '--traffic-switch-sha256',
        switchSha,
      ]),
    ).toThrow('dev-delivery-remote-traffic-switch-version-mismatch');
    expect(() =>
      parseRemoteDevDeliveryArgs([
        'restore',
        '--traffic-switch-asset',
        `/tmp/devkit-switch-${VERSION}-linux-amd64`,
        '--traffic-switch-sha256',
        switchSha,
      ]),
    ).toThrow('dev-delivery-remote-unknown-option');
  });

  test('a dry-run deliver accepts an outer node and refuses a machine without a zone mark', async () => {
    const targetRoot = await tempRoot('dev-delivery-remote-outer-');
    const homeDirectory = path.join(targetRoot, 'home');
    await mkdir(homeDirectory, { recursive: true });
    const args = [
      'deliver',
      '--dry-run',
      '--version',
      VERSION,
      '--build-hash',
      HASH,
      '--target-root',
      targetRoot,
      '--home-directory',
      homeDirectory,
    ];
    await expect(runRemoteDevDeliveryCli(args)).rejects.toThrow('node-zone-missing');

    await writeNodeZone(targetRoot, 'outer\n');
    const result = await runRemoteDevDeliveryCli(args);
    expect(result).toMatchObject({
      status: 'dry-run',
      buildHash: HASH,
      generationName: GENERATION,
      version: VERSION,
    });
  });

  test('a tarball that is not the one the hash names is not installed', async () => {
    const root = await tempRoot('dev-delivery-remote-other-');
    const tarball = path.join(root, 'stitchdevkit.tgz');
    await writeFile(tarball, 'half of it');
    await expect(
      runRemoteDevDeliveryCli([
        ...['deliver', '--version', VERSION, '--build-hash', HASH],
        ...['--tarball', tarball, '--target-root', root, '--home-directory', root],
      ]),
    ).rejects.toThrow('dev-delivery-remote-tarball-mismatch');
  });

  test('a dry-run restore on a node without a dev build answers that nothing is to restore', async () => {
    const targetRoot = await tempRoot('dev-delivery-remote-clean-');
    const homeDirectory = path.join(targetRoot, 'home');
    await mkdir(homeDirectory, { recursive: true });
    const result = await runRemoteDevDeliveryCli([
      'restore',
      '--dry-run',
      '--target-root',
      targetRoot,
      '--home-directory',
      homeDirectory,
    ]);
    expect(result.status).toBe('already-release');
  });

  test('deliver installs a dev-suffixed --tarball without renaming and surfaces the bun add cause on failure', async () => {
    const workRoot = await tempRoot('dev-delivery-remote-tarball-');
    const targetRoot = path.join(workRoot, 'target');
    const homeDirectory = path.join(workRoot, 'home');
    const bundleDir = path.join(workRoot, 'bundle');
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(bundleDir, { recursive: true });
    const { paths } = resolveDevDeliveryPaths({ targetRoot, homeDirectory });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(paths.libraryRoot, { recursive: true });
    await writeNodeZone(targetRoot, 'inner\n');

    const devTarball = path.join(bundleDir, `stitchdevkit-${GENERATION}.tgz`);
    await writeFile(devTarball, 'fake-dev-tarball');

    const recordedAddArgFile = path.join(workRoot, 'recorded-add-arg.txt');
    const fakeRuntime = path.join(workRoot, 'fake-bun.sh');
    await writeFile(
      fakeRuntime,
      [
        '#!/bin/sh',
        'set -eu',
        'if [ "$1" = "add" ]; then',
        `  printf '%s' "$2" > ${JSON.stringify(recordedAddArgFile)}`,
        '  test -f "$2"',
        '  mkdir -p node_modules/stitchdevkit',
        `  printf '%s\\n' '{"name":"stitchdevkit","entrypoints":{"apps-install":"install.js"}}' > node_modules/stitchdevkit/package.json`,
        '  printf "" > node_modules/stitchdevkit/install.js',
        '  exit 0',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(fakeRuntime, 0o755);

    const delivered = await deliverDevBuildLocally({
      build: {
        version: VERSION,
        buildHash: HASH,
        generationName: GENERATION,
        tarballName: path.basename(devTarball),
        tarballPath: devTarball,
        suiteRoot: bundleDir,
        release: async () => {},
      },
      confirm: true,
      targetRoot,
      homeDirectory,
      runtime: fakeRuntime,
    });
    expect(delivered.status).toBe('delivered');
    expect(await readFile(recordedAddArgFile, 'utf8')).toBe(devTarball);

    /* Negative control: missing dev-suffixed tarball fails with both code and bun add cause on stderr. */
    const missingTarball = path.join(bundleDir, `missing-stitchdevkit-${GENERATION}.tgz`);
    const failed = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, '../scripts/dev-delivery/remote-cli.ts'),
        'deliver',
        '--tarball',
        missingTarball,
        '--version',
        VERSION,
        '--build-hash',
        HASH,
        '--target-root',
        targetRoot,
        '--home-directory',
        homeDirectory,
      ],
      workRoot,
    );
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain('node-update-candidate-package-failed');
    expect(failed.stderr).toContain(' <- ');
    expect(failed.stderr).toContain(path.basename(missingTarball));
  });
});

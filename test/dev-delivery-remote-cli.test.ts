import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { formatDevGenerationName } from '../packages/sdk/release/src/node/update/dev-build.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import {
  parseRemoteDevDeliveryArgs,
  runRemoteDevDeliveryCli,
} from '../scripts/dev-delivery/remote-cli.ts';
import { writeNodeZone } from './fixtures/node-zone.ts';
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
        '--generation-name',
        GENERATION,
      ]),
    ).toMatchObject({ command: 'deliver', dryRun: true, tarball: undefined });
    expect(parseRemoteDevDeliveryArgs(['restore', '--dry-run'])).toMatchObject({
      command: 'restore',
      dryRun: true,
    });
    expect(() =>
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--version',
        VERSION,
        '--build-hash',
        HASH,
        '--generation-name',
        GENERATION,
      ]),
    ).toThrow('dev-delivery-remote-usage');
    expect(() =>
      parseRemoteDevDeliveryArgs([
        'deliver',
        '--dry-run',
        '--version',
        VERSION,
        '--build-hash',
        HASH,
        '--generation-name',
        `${VERSION}-dev.000000000000`,
      ]),
    ).toThrow('dev-delivery-remote-generation-mismatch');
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
        '--generation-name',
        GENERATION,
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
        '--generation-name',
        GENERATION,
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
        '--generation-name',
        GENERATION,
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
        '--generation-name',
        GENERATION,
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
      '--generation-name',
      GENERATION,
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
});

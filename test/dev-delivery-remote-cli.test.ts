import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatDevGenerationName } from '../packages/sdk/release/src/node/update/dev-build.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import {
  parseRemoteDevDeliveryArgs,
  runRemoteDevDeliveryCli,
} from '../scripts/dev-delivery/remote-cli.ts';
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
  });

  test('a dry-run deliver on a client node refuses by the marker and writes nothing', async () => {
    const targetRoot = await tempRoot('dev-delivery-remote-client-');
    const homeDirectory = path.join(targetRoot, 'home');
    await mkdir(path.join(targetRoot, 'etc/stitchdevkit'), { recursive: true });
    await mkdir(homeDirectory, { recursive: true });
    await writeFile(path.join(targetRoot, 'etc/stitchdevkit/client-node'), 'client\n');
    await expect(
      runRemoteDevDeliveryCli([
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
      ]),
    ).rejects.toThrow('dev-delivery-client-node-refused');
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

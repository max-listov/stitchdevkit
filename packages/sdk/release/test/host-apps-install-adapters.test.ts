import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

const tempRoot = temporaryRoots();

const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

describe('installed node profile and installer CLI options', () => {
  test('writes a systemd profile on Linux without removed adapter fields', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');

    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-gamma',
    });

    const onDisk = await readHostAppsProfile({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json'),
    });
    expect(receipt.profile.mode).toBe('systemd');
    expect(onDisk.mode).toBe('systemd');
  }, 120_000);

  test('accepts --runtime-owner-declaration and refuses removed legacy adapter flags by name', async () => {
    const root = await tempRoot.shortRoot('rc-');
    const declaration = path.join(root, 'runtime-owner.json');
    await writeFile(
      declaration,
      `${JSON.stringify({
        nodeConfigFile: '/Users/example-user/.config/stitchwire/node.json',
        callers: [
          {
            caller: 'base-dev',
            scopes: ['runtime-read', 'runtime-control'],
            targets: ['media-stack'],
          },
        ],
      })}\n`,
    );
    let received: Parameters<typeof installHostApps>[0] | null = null;

    await runHostAppsInstallCli({
      args: ['--node-id', 'node-gamma', '--runtime-owner-declaration', declaration],
      uid: 0,
      platform: 'linux',
      install: async (options) => {
        received = options;
        throw new Error('stop after arguments');
      },
      write: () => undefined,
    }).catch(() => undefined);

    expect(received).toMatchObject({
      runtimeOwnerService: {
        nodeConfigFile: '/Users/example-user/.config/stitchwire/node.json',
        callers: [
          {
            caller: 'base-dev',
            scopes: ['runtime-read', 'runtime-control'],
            targets: ['media-stack'],
          },
        ],
      },
    });

    for (const badArgs of [
      ['--node-id', 'node-gamma', '--adapters', 'systemd'],
      ['--node-id', 'node-gamma', '--legacy-command', '/usr/bin/true'],
      ['--node-id', 'node-gamma', '--profile', 'unsupported'],
    ]) {
      await expect(
        runHostAppsInstallCli({
          args: badArgs,
          uid: 0,
          platform: 'linux',
          install: async () => {
            throw new Error('must not install on invalid arguments');
          },
          write: () => undefined,
        }),
      ).rejects.toThrow();
    }
  });
});

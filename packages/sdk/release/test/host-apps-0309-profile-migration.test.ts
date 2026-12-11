import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { HostAppsInstallInput } from '../src/host-apps/install/contract.ts';
import {
  ensureHostAppsStateRoot,
  resolveInstalledProfile,
} from '../src/host-apps/install/profile.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../src/node/update/scheduler-policy.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { createUpdateLaunchd } from './fixtures/node-update-launchd.ts';
import { signedBundleStandIn } from './fixtures/signed-bundle.ts';

const tempRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '../..');
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

async function readCurrentVersion(): Promise<string> {
  return z
    .object({ version: z.string() })
    .parse(JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')))
    .version;
}

async function prepareDarwinProfileFixture(extraProfile: Record<string, unknown> = {}) {
  const targetRoot = await tempRoot.shortRoot('dp');
  const homeDirectory = '/Users/example-user';
  const paths = hostAppsPlatformPaths({
    platform: 'darwin',
    targetRoot,
    homeDirectory,
  });
  const rootedHome = path.join(targetRoot, homeDirectory.slice(1));
  const nodeConfigFile = '/Users/example-user/.config/stitchwire/node.json';
  const rootedNodeConfig = path.join(targetRoot, nodeConfigFile.slice(1));
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(path.dirname(rootedNodeConfig), { recursive: true });
  await writeFile(rootedNodeConfig, `${JSON.stringify({ services: {} })}\n`);
  const rawProfile = {
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    adapters: ['pm2'],
    pm2Command: '/opt/homebrew/bin/pm2',
    nodeId: 'mac-workstation',
    environment: 'development',
    stateRoot: paths.stateRoot,
    portQuarantineMs: 45_000,
    observedScopes: {
      pm2: [{ managerScope: '/Users/example-user/.pm2', osUid: 501 }],
      launchd: [{ domain: 'gui', osUid: 501 }],
    },
    sockets: { 'project-metrics': '/tmp/example-metrics.sock' },
    directories: { 'telegram-bot-api-files': '/tmp/example-files' },
    observableWorktreeRoots: ['/Users/example-user/worktrees'],
    runtimeOwnerService: {
      nodeConfigFile,
      callers: [
        {
          caller: 'controller-dev',
          scopes: ['runtime-read', 'runtime-open', 'runtime-control'],
          targets: ['example-stack'],
        },
      ],
    },
    ...extraProfile,
  };
  const rawProfileText = `${JSON.stringify(rawProfile, null, 2)}\n`;
  await writeFile(paths.profileFile, rawProfileText);
  return { targetRoot, homeDirectory, rootedHome, paths, rawProfileText };
}

function makeDarwinInstallSeams(input: {
  rootedHome: string;
  applicationRoot: string;
  packageVersion: string;
  verifyCandidate?: HostAppsInstallInput['verifyCandidate'];
}): Pick<
  HostAppsInstallInput,
  | 'activateLaunchd'
  | 'ensureBundle'
  | 'verifyCandidate'
  | 'verifyCatalog'
  | 'verifyResident'
  | 'launchd'
> {
  const bundleExecutable = path.join(
    input.rootedHome,
    'Applications/StitchDevKit.app/Contents/MacOS/stitchdevkit-launcher',
  );
  const residentExecutable = path.join(
    input.applicationRoot,
    'bin',
    input.packageVersion,
    'node-read-service',
  );
  let launchdPrints = 0;
  const updateLaunchd = createUpdateLaunchd({
    plist: path.join(
      input.rootedHome,
      'Library/LaunchAgents',
      `${NODE_UPDATE_LAUNCHD_LABEL}.plist`,
    ),
    binRoot: path.join(input.rootedHome, '.local/bin'),
    launcher: path.join(
      input.rootedHome,
      'Library/Application Support/StitchDevKit/apps/launchers/node-update',
    ),
    bundleExecutable,
  });
  return {
    activateLaunchd: true,
    ensureBundle: signedBundleStandIn({
      state: 'installed',
      bundlePath: path.join(input.rootedHome, 'Applications/StitchDevKit.app'),
      executablePath: bundleExecutable,
    }),
    verifyCandidate:
      input.verifyCandidate ??
      (async ({ version, paths }) => {
        const plane = JSON.parse(
          await readFile(path.join(paths.stateRoot, 'node-plane.json'), 'utf8'),
        );
        expect(plane.engineVersion).toBe(version);
        return {
          version,
          planeVersion: version,
          resident: 'ready',
          inventory: { outcome: 'ok', errors: 0 },
        };
      }),
    verifyCatalog: async () => {},
    verifyResident: async (_socket: string, pid: number) => {
      expect(pid).toBe(4242);
    },
    launchd: {
      run: async (command: Parameters<typeof updateLaunchd.controller.run>[0]) => {
        if (command.args.some((argument) => argument.includes(NODE_UPDATE_LAUNCHD_LABEL)))
          return updateLaunchd.controller.run(command);
      },
      capture: async (
        command: Parameters<typeof updateLaunchd.controller.capture>[0],
      ) => {
        if (command.args.some((argument) => argument.includes(NODE_UPDATE_LAUNCHD_LABEL)))
          return updateLaunchd.controller.capture(command);
        launchdPrints += 1;
        return launchdPrints === 1
          ? { exitCode: 113, stdout: '', stderr: 'not loaded' }
          : {
              exitCode: 0,
              stdout: [
                'gui/501/com.stitchdevkit.runtime-owner = {',
                '\tstate = running',
                `\tprogram = ${bundleExecutable}`,
                '\targuments = {',
                `\t\t${bundleExecutable}`,
                `\t\t${residentExecutable}`,
                '\t}',
                '\tpid = 4242',
                '}',
              ].join('\n'),
              stderr: '',
            };
      },
      sleep: async () => {},
    },
  };
}

describe('0.309.x to current profile.json migration during apps-install', () => {
  test('migrates a macOS 0.309.x pm2 profile to launchd, strips legacy PM2 keys, preserves operator sections, and stays idempotent', async () => {
    const { targetRoot, homeDirectory, rootedHome, paths, rawProfileText } =
      await prepareDarwinProfileFixture();
    const packageVersion = await readCurrentVersion();

    /* Strict runtime reader still rejects the unmigrated 0.309.x profile. */
    await expect(
      readHostAppsProfile({ profileFile: paths.profileFile }),
    ).rejects.toThrow();

    const receipt = await installHostApps({
      packageRoot,
      targetRoot,
      platform: 'darwin',
      homeDirectory,
      buildBinary,
      ...makeDarwinInstallSeams({
        rootedHome,
        applicationRoot: path.dirname(paths.profileFile),
        packageVersion,
      }),
    });

    expect(receipt.profile.mode).toBe('launchd');
    expect(receipt.profile.nodeId).toBe('mac-workstation');
    expect(receipt.profile.portQuarantineMs).toBe(45_000);
    expect(receipt.profile.observedScopes).toEqual({
      launchd: [{ domain: 'gui', osUid: 501 }],
    });
    expect(receipt.profile.sockets).toEqual({
      'project-metrics': '/tmp/example-metrics.sock',
    });
    expect(receipt.profile.directories).toEqual({
      'telegram-bot-api-files': '/tmp/example-files',
    });
    expect(receipt.profile.observableWorktreeRoots).toEqual([
      '/Users/example-user/worktrees',
    ]);
    expect(Object.hasOwn(receipt.profile, 'adapters')).toBe(false);
    expect(Object.hasOwn(receipt.profile, 'pm2Command')).toBe(false);

    const installed = await readHostAppsProfile({ profileFile: paths.profileFile });
    expect(installed.mode).toBe('launchd');
    expect(installed.observedScopes).toEqual({
      launchd: [{ domain: 'gui', osUid: 501 }],
    });

    const backupFile = `${paths.profileFile}.legacy-pm2`;
    expect(await readFile(backupFile, 'utf8')).toBe(rawProfileText);
    expect((await stat(backupFile)).mode & 0o777).toBe(0o600);

    /* Re-installing after migration is idempotent and leaves the one-time backup untouched. */
    const second = await installHostApps({
      packageRoot,
      targetRoot,
      platform: 'darwin',
      homeDirectory,
      buildBinary,
      ...makeDarwinInstallSeams({
        rootedHome,
        applicationRoot: path.dirname(paths.profileFile),
        packageVersion,
      }),
    });
    expect(second.profile.mode).toBe('launchd');
    expect(await readFile(backupFile, 'utf8')).toBe(rawProfileText);
  }, 180_000);

  test('omits observedScopes entirely when a legacy macOS profile declared only observedScopes.pm2', async () => {
    const { paths } = await prepareDarwinProfileFixture({
      observedScopes: {
        pm2: [{ managerScope: '/Users/example-user/.pm2', osUid: 501 }],
      },
    });
    const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    await ensureHostAppsStateRoot(paths.stateRoot, owner);
    const resolved = await resolveInstalledProfile({
      installer: { packageRoot },
      platform: 'darwin',
      paths,
      version: '0.311.1',
    });
    expect(resolved.profile.mode).toBe('launchd');
    expect(Object.hasOwn(resolved.profile, 'observedScopes')).toBe(false);
  });

  test('migrates a Linux 0.309.x systemd profile carrying legacy PM2 keys without losing operator sections', async () => {
    const targetRoot = await tempRoot.shortRoot('lp');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    const rawProfile = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      adapters: ['systemd', 'pm2'],
      pm2Command: '/usr/local/bin/pm2',
      nodeId: 'prod-linux-node',
      environment: 'production',
      stateRoot: paths.stateRoot,
      portQuarantineMs: 90_000,
      observedScopes: {
        pm2: [{ managerScope: '/root/.pm2', osUid: 0 }],
      },
      sockets: { 'project-metrics': '/run/metrics-agent/project-metrics.sock' },
      directories: { 'telegram-bot-api-files': '/srv/bot-api-files' },
      routes: {
        includeRoot: '/etc/nginx/stitchdevkit.d',
        exposureAddresses: { localhost: '127.0.0.1' },
        credentialRoots: ['/etc/letsencrypt/live'],
      },
    };
    const rawProfileText = `${JSON.stringify(rawProfile, null, 2)}\n`;
    await writeFile(paths.profileFile, rawProfileText);

    /* Strict runtime reader still rejects the unmigrated Linux 0.309.x profile. */
    await expect(
      readHostAppsProfile({ profileFile: paths.profileFile }),
    ).rejects.toThrow();

    const receipt = await installHostApps({
      packageRoot,
      targetRoot,
      platform: 'linux',
      buildBinary,
    });

    expect(receipt.profile.mode).toBe('systemd');
    expect(receipt.profile.nodeId).toBe('prod-linux-node');
    expect(receipt.profile.portQuarantineMs).toBe(90_000);
    expect(receipt.profile.sockets).toEqual(rawProfile.sockets);
    expect(receipt.profile.directories).toEqual(rawProfile.directories);
    expect(receipt.profile.routes).toEqual(rawProfile.routes);
    expect(Object.hasOwn(receipt.profile, 'adapters')).toBe(false);
    expect(Object.hasOwn(receipt.profile, 'pm2Command')).toBe(false);
    expect(Object.hasOwn(receipt.profile, 'observedScopes')).toBe(false);

    const installed = await readHostAppsProfile({ profileFile: paths.profileFile });
    expect(installed.mode).toBe('systemd');
    expect(Object.hasOwn(installed, 'adapters')).toBe(false);
    expect(Object.hasOwn(installed, 'pm2Command')).toBe(false);
    expect(Object.hasOwn(installed, 'observedScopes')).toBe(false);

    const backupFile = `${paths.profileFile}.legacy-pm2`;
    expect(await readFile(backupFile, 'utf8')).toBe(rawProfileText);
    expect((await stat(backupFile)).mode & 0o777).toBe(0o600);
  }, 180_000);

  test('rolls back the migrated macOS profile.json byte-for-byte when candidate proof fails', async () => {
    const { targetRoot, homeDirectory, rootedHome, paths, rawProfileText } =
      await prepareDarwinProfileFixture();
    const packageVersion = await readCurrentVersion();
    let proofAttempted = false;

    await expect(
      installHostApps({
        packageRoot,
        targetRoot,
        platform: 'darwin',
        homeDirectory,
        buildBinary,
        ...makeDarwinInstallSeams({
          rootedHome,
          applicationRoot: path.dirname(paths.profileFile),
          packageVersion,
          verifyCandidate: async () => {
            proofAttempted = true;
            throw new Error('induced-candidate-proof-failure');
          },
        }),
      }),
    ).rejects.toThrow(/candidate|induced-candidate-proof-failure/);

    expect(proofAttempted).toBe(true);
    expect(await readFile(paths.profileFile, 'utf8')).toBe(rawProfileText);
  }, 180_000);

  test('negative controls: refuses Linux mode=pm2, unknown keys, malformed legacy fields, Darwin launchd with stray pm2 keys, and corrupt JSON without writing backups', async () => {
    const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    const linuxBase = {
      schema: 'host-apps-profile/v1',
      nodeId: 'linux-node',
      environment: 'production',
      stateRoot: '/var/lib/stitchdevkit/apps',
    };
    const darwinBase = {
      schema: 'host-apps-profile/v1',
      mode: 'pm2',
      nodeId: 'mac-node',
      environment: 'development',
      stateRoot: '/tmp/state',
    };
    const cases: Array<{
      platform: NodeJS.Platform;
      body: string;
      expectedSnippet?: string;
    }> = [
      {
        platform: 'linux',
        body: JSON.stringify({
          ...linuxBase,
          mode: 'pm2',
          adapters: ['pm2'],
          pm2Command: '/usr/local/bin/pm2',
        }),
      },
      {
        platform: 'linux',
        body: JSON.stringify({
          ...linuxBase,
          mode: 'systemd',
          adapters: ['systemd', 'pm2'],
          pm2Command: '/usr/local/bin/pm2',
          garbageField: 123,
        }),
        expectedSnippet: 'garbageField',
      },
      {
        platform: 'linux',
        body: JSON.stringify({
          ...linuxBase,
          mode: 'systemd',
          pm2Command: 'relative/pm2',
        }),
      },
      {
        platform: 'linux',
        body: JSON.stringify({
          ...linuxBase,
          mode: 'systemd',
          adapters: ['systemd', 'pm2'],
          observationEpochs: [],
        }),
        expectedSnippet: 'observationEpochs',
      },
      {
        platform: 'darwin',
        body: JSON.stringify({ ...darwinBase, garbageField: 123 }),
        expectedSnippet: 'garbageField',
      },
      {
        platform: 'darwin',
        body: JSON.stringify({ ...darwinBase, pm2Command: 'relative/pm2' }),
      },
      {
        platform: 'darwin',
        body: JSON.stringify({ ...darwinBase, adapters: [] }),
      },
      {
        platform: 'darwin',
        body: JSON.stringify({
          ...darwinBase,
          observedScopes: { pm2: [{ managerScope: 'relative', osUid: -1 }] },
        }),
      },
      {
        platform: 'darwin',
        body: JSON.stringify({
          ...darwinBase,
          observedScopes: {
            pm2: [{ managerScope: '/Users/example-user/.pm2', osUid: 501 }],
            bogusScope: [],
          },
        }),
        expectedSnippet: 'bogusScope',
      },
      {
        platform: 'darwin',
        body: JSON.stringify({
          ...darwinBase,
          mode: 'launchd',
          pm2Command: '/opt/homebrew/bin/pm2',
        }),
      },
      { platform: 'darwin', body: '{corrupt' },
    ];

    for (const entry of cases) {
      const targetRoot = await tempRoot.shortRoot('nc');
      const paths = hostAppsPlatformPaths({
        platform: entry.platform,
        targetRoot,
        homeDirectory: '/Users/example-user',
      });
      await ensureHostAppsStateRoot(paths.stateRoot, owner);
      await mkdir(path.dirname(paths.profileFile), { recursive: true });
      await writeFile(paths.profileFile, `${entry.body}\n`);

      const refusal = await resolveInstalledProfile({
        installer: { packageRoot },
        platform: entry.platform,
        paths,
        version: '0.311.1',
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(Error);
      const message = refusal instanceof Error ? refusal.message : '';
      expect(message).toContain('host-apps-installed-profile-unreadable');
      if (entry.expectedSnippet) expect(message).toContain(entry.expectedSnippet);
      expect(await Bun.file(`${paths.profileFile}.legacy-pm2`).exists()).toBe(false);
    }
  });

  test('refuses live and dangling symlinks at <profile>.legacy-pm2 without following or clobbering targets', async () => {
    const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    const legacyLinuxProfile = `${JSON.stringify(
      {
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'sym-node',
        environment: 'production',
        stateRoot: '/var/lib/stitchdevkit/apps',
        adapters: ['systemd', 'pm2'],
        pm2Command: '/usr/local/bin/pm2',
      },
      null,
      2,
    )}\n`;

    /* Case 1: live symlink planted at backup path must fail closed and leave victim untouched. */
    const liveRoot = await tempRoot.shortRoot('ps-');
    const livePaths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: liveRoot });
    await ensureHostAppsStateRoot(livePaths.stateRoot, owner);
    await mkdir(path.dirname(livePaths.profileFile), { recursive: true });
    await writeFile(livePaths.profileFile, legacyLinuxProfile);
    const victim = path.join(liveRoot, 'victim.txt');
    await writeFile(victim, 'untouched\n');
    await symlink(victim, `${livePaths.profileFile}.legacy-pm2`);

    await expect(
      resolveInstalledProfile({
        installer: { packageRoot },
        platform: 'linux',
        paths: livePaths,
        version: '0.311.1',
      }),
    ).rejects.toThrow('host-apps-profile-backup-unwritable');
    expect(await readFile(victim, 'utf8')).toBe('untouched\n');

    /* Case 2: dangling symlink at backup path must fail closed without creating the target. */
    const danglingRoot = await tempRoot.shortRoot('pd-');
    const danglingPaths = hostAppsPlatformPaths({
      platform: 'linux',
      targetRoot: danglingRoot,
    });
    await ensureHostAppsStateRoot(danglingPaths.stateRoot, owner);
    await mkdir(path.dirname(danglingPaths.profileFile), { recursive: true });
    await writeFile(danglingPaths.profileFile, legacyLinuxProfile);
    const danglingTarget = path.join(danglingRoot, 'never-created.txt');
    await symlink(danglingTarget, `${danglingPaths.profileFile}.legacy-pm2`);

    await expect(
      resolveInstalledProfile({
        installer: { packageRoot },
        platform: 'linux',
        paths: danglingPaths,
        version: '0.311.1',
      }),
    ).rejects.toThrow('host-apps-profile-backup-unwritable');
    expect(await Bun.file(danglingTarget).exists()).toBe(false);
  });
});

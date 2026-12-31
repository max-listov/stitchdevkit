import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

/* Installed nodes keep service and supervisor sockets under these roots: each must fit 103 bytes. */
const tempRoot = temporaryRoots();

const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

describe('host apps installation', () => {
  test('each installation keeps its resident socket under the target root', () => {
    for (const targetRoot of ['/', '/tmp/projected-host']) {
      expect(
        hostAppsPlatformPaths({ platform: 'linux', targetRoot }).residentReadSocket,
      ).toBe(path.join(targetRoot, 'run/stitchdevkit/node-read.sock'));
      expect(
        hostAppsPlatformPaths({
          platform: 'darwin',
          targetRoot,
          homeDirectory: '/fixture-home',
        }).residentReadSocket,
      ).toBe(
        path.join(
          targetRoot,
          'fixture-home/Library/Application Support/StitchDevKit/apps/run/resident-read.sock',
        ),
      );
    }
  });

  test('failed reader activation restores the previous surface and proves its live read before returning failure', async () => {
    const targetRoot = await tempRoot.shortRoot('rr-');
    const paths = hostAppsPlatformPaths({ targetRoot });
    const packageRoot = path.resolve(import.meta.dir, '../..');
    await installHostApps({ packageRoot, targetRoot, nodeId: 'fixture', buildBinary });
    const current = path.join(paths.libraryRoot, 'current');
    const previous = path.join(paths.libraryRoot, '0.1.0');
    await mkdir(previous);
    await rm(current);
    await symlink(previous, current);
    const profile = await readFile(paths.profileFile);
    const unit = await readFile(paths.readServiceUnit);
    const apps = await readlink(paths.executable);
    const catalogFile = path.join(paths.stateRoot, 'catalog.json');
    const catalog = '{"schema":"host-apps-catalog/v1","revision":7,"deployments":[]}';
    await writeFile(catalogFile, catalog);
    let restarts = 0;
    let restored: Awaited<ReturnType<typeof startResidentNodeReadService>> | undefined;
    try {
      await expect(
        installHostApps({
          packageRoot,
          targetRoot,
          nodeId: 'fixture',
          buildBinary,
          activateSystemd: true,
          systemd: {
            run: async (command) => {
              if (command.args?.[0] === 'restart') {
                restarts += 1;
                if (restarts === 2) {
                  expect(await readlink(current)).toBe(previous);
                  restored = await startResidentNodeReadService({
                    profileFile: paths.profileFile,
                    socketPath: paths.residentReadSocket,
                  });
                }
              }
            },
            capture: async (command) => ({
              exitCode: 0,
              stdout: command.args?.includes('--value')
                ? '4242\n'
                : 'ActiveState=active\nMainPID=4242\n',
              stderr: '',
            }),
            readExecutable: async () =>
              path.join(await readlink(current), 'stitchdevkit-node'),
          },
          verifyResident: async () => {
            throw new Error('fixture-required-endpoint-unavailable');
          },
        }),
      ).rejects.toThrow('fixture-required-endpoint-unavailable');
      expect(restarts).toBe(2);
      expect(restored).toBeDefined();
      expect(await readFile(catalogFile, 'utf8')).toBe(catalog);
      expect(await readlink(current)).toBe(previous);
      expect(await readlink(paths.executable)).toBe(apps);
      expect(await readFile(paths.profileFile)).toEqual(profile);
      expect(await readFile(paths.readServiceUnit)).toEqual(unit);
      expect(await Bun.file(`${catalogFile}.reader.json`).exists()).toBe(false);
    } finally {
      await restored?.close();
    }
  });

  test('the real compiled candidate refuses invalid catalog before switch and PID alone cannot complete activation', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');
    const paths = hostAppsPlatformPaths({ targetRoot });
    await mkdir(paths.stateRoot, { recursive: true });
    const catalogFile = path.join(paths.stateRoot, 'catalog.json');
    await writeFile(catalogFile, '{"schema":"future-catalog"}');
    const options = {
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      nodeId: 'fixture',
      buildBinary,
      activateSystemd: true,
    };
    await expect(installHostApps(options)).rejects.toThrow(
      'installed-reader-catalog-incompatible',
    );
    expect(
      await readlink(path.join(paths.libraryRoot, 'current')).catch(() => null),
    ).toBeNull();
    expect(await readFile(catalogFile, 'utf8')).toBe('{"schema":"future-catalog"}');
    await writeFile(
      catalogFile,
      '{"schema":"host-apps-catalog/v1","revision":0,"deployments":[]}',
    );
    const version = z
      .object({ version: z.string() })
      .parse(
        await Bun.file(path.join(options.packageRoot, 'package.json')).json(),
      ).version;
    await expect(
      installHostApps({
        ...options,
        systemd: {
          run: async () => {},
          capture: async () => ({
            exitCode: 0,
            stdout: 'ActiveState=active\nMainPID=4242\n',
            stderr: '',
          }),
          readExecutable: async () =>
            path.join(paths.libraryRoot, version, 'stitchdevkit-node'),
        },
        verifyResident: async () => {
          throw new Error('fixture-required-endpoint-unavailable');
        },
      }),
    ).rejects.toThrow('fixture-required-endpoint-unavailable');
    expect(await Bun.file(`${catalogFile}.reader.json`).exists()).toBe(false);
    expect(
      await readlink(path.join(paths.libraryRoot, 'current')).catch(() => null),
    ).toBeNull();
    expect(
      await readlink(
        path.join(
          targetRoot,
          'etc/systemd/system/multi-user.target.wants/stitchdevkit-node-read.service',
        ),
      ).catch(() => null),
    ).toBeNull();
  });

  test('publishes the runtime owner once with exact caller scopes and targets', async () => {
    /* The runtime owner socket lives under this root and must fit 103 bytes. */
    const targetRoot = await tempRoot.shortRoot('ro-');
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/profile.json');
    const wireConfig = path.join(targetRoot, 'etc/wire/node.json');
    await mkdir(path.dirname(profileFile), { recursive: true });
    await mkdir(path.dirname(wireConfig), { recursive: true });
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-runtime',
        environment: 'development',
        stateRoot: path.join(targetRoot, 'var/lib/stitchdevkit/apps'),
        runtimeOwnerService: {
          nodeConfigFile: '/etc/wire/node.json',
          callers: [
            {
              caller: 'base-dev',
              scopes: ['runtime-read', 'runtime-open', 'runtime-control'],
              targets: ['media-stack'],
            },
          ],
        },
      })}\n`,
    );
    await writeFile(wireConfig, `${JSON.stringify({ services: { descriptors: [] } })}\n`);
    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
    });
    const declarationPath = path.join(
      targetRoot,
      'usr/local/lib/stitchdevkit/services/stitchdevkit.runtime-owner.json',
    );
    const declaration = JSON.parse(await readFile(declarationPath, 'utf8'));
    expect(declaration.binding.socketPath).toBe(
      path.join(targetRoot, 'run/stitchdevkit/wire/runtime-owner.sock'),
    );
    expect(declaration.binding.socketPath).not.toBe(
      path.join(targetRoot, 'run/stitchdevkit/wire/node-observation.sock'),
    );
    expect(declaration.callers).toEqual(
      [
        'capabilities',
        'list',
        'describe',
        'search',
        'observed-targets',
        'plan',
        'transition-preview',
        'restart-preview',
        'operation',
        'logs',
        'target-logs',
        'target-logs-follow',
        /*
         * The read half of the job surface arrives in a `runtime-read` grant, because
         * the declaration expands a scope into the operations that carry it. Starting
         * and cancelling a job do not appear here: they take `runtime-job`, and this
         * caller was not granted it — which is the whole reason that scope exists
         * apart from `runtime-control`.
         */
        'jobs',
        'job-status',
        'job-observe',
        'observe',
        'external-close-review',
        'open',
        'external-close',
        'transition-execute',
        'restart-execute',
        'start',
        'cancel',
      ].map((operation) => ({
        caller: 'base-dev',
        scope: { kind: 'operation', operation },
      })),
    );
    expect(JSON.parse(await readFile(wireConfig, 'utf8')).services.descriptors).toEqual([
      declarationPath,
    ]);
    expect(receipt.runtimeOwnerDeclaration).toMatchObject({
      service: 'stitchdevkit.runtime-owner',
      path: declarationPath,
      callers: 23,
      listing: 'listed',
    });
    expect(receipt.capabilities.capabilities).toContain('declared-runtime-owner');
  });

  test('removes only obsolete links proven to belong to the prior managed surface', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');
    const libraryRoot = path.join(targetRoot, 'usr/local/lib/stitchdevkit/apps');
    const binRoot = path.join(targetRoot, 'usr/local/bin');
    const priorRoot = path.join(libraryRoot, '0.62.31');
    await mkdir(priorRoot, { recursive: true });
    await mkdir(binRoot, { recursive: true });
    await writeFile(path.join(priorRoot, 'stitchdevkit-node'), 'prior');
    await symlink('stitchdevkit-node', path.join(priorRoot, 'retired-command'));
    await symlink('stitchdevkit-node', path.join(priorRoot, 'operator-tool'));
    await symlink(priorRoot, path.join(libraryRoot, 'current'));
    await symlink(
      path.join(priorRoot, 'retired-command'),
      path.join(binRoot, 'retired-command'),
    );
    await writeFile(path.join(binRoot, 'operator-tool'), 'foreign');

    await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      nodeId: 'node-gamma',
      buildBinary,
    });

    expect(
      await readlink(path.join(binRoot, 'retired-command')).catch(() => null),
    ).toBeNull();
    expect(await readFile(path.join(binRoot, 'operator-tool'), 'utf8')).toBe('foreign');
  });

  /* The subject is the systemd unit of the resident reader; a Mac installs a LaunchAgent instead. */
  testRequiring(needs.linux())(
    'reloads and restarts a running resident reader before old bytes can be reclaimed',
    async () => {
      const targetRoot = await tempRoot.shortRoot('ha-');
      const calls: string[] = [];
      const packageVersion = z
        .object({ version: z.string() })
        .parse(
          JSON.parse(
            await readFile(path.resolve(import.meta.dir, '../../package.json'), 'utf8'),
          ),
        ).version;
      let observations = 0;
      const receipt = await installHostApps({
        packageRoot: path.resolve(import.meta.dir, '../..'),
        targetRoot,
        nodeId: 'node-upgrade',
        activateSystemd: true,
        verifyCatalog: async () => {},
        verifyResident: async (_socket, pid) => {
          expect(pid).toBe(4242);
        },
        buildBinary,
        systemd: {
          run: async (command) => {
            calls.push(`${command.command} ${command.args.join(' ')}`);
          },
          capture: async (command) => {
            calls.push(`${command.command} ${command.args.join(' ')}`);
            if (command.command === 'getent') {
              return {
                exitCode: 0,
                stdout: 'stitchdevkit-read:x:998:\n',
                stderr: '',
                durationMs: 0,
              };
            }
            observations += 1;
            return {
              exitCode: 0,
              stdout: `ActiveState=active\nMainPID=${observations === 1 ? 41 : 4242}\n`,
              stderr: '',
              durationMs: 0,
            };
          },
          readExecutable: async (pid) =>
            pid === 41
              ? '/usr/lib/systemd/systemd-executor'
              : path.join(
                  targetRoot,
                  'usr/local/lib/stitchdevkit/apps',
                  packageVersion,
                  'stitchdevkit-node',
                ),
          sleep: async () => {},
        },
      });
      expect(calls).toEqual([
        'getent group stitchdevkit-read',
        'systemctl daemon-reload',
        'systemctl restart stitchdevkit-node-read.service',
        'systemctl show stitchdevkit-node-read.service --no-pager --property=ActiveState --property=MainPID',
        'systemctl show stitchdevkit-node-read.service --no-pager --property=ActiveState --property=MainPID',
        'systemctl start stitchdevkit-apps-update.timer',
        'systemctl show stitchdevkit-apps-update.timer --no-pager --property=ActiveState --property=NextElapseUSecRealtime --timestamp=utc',
      ]);
      expect(receipt.residentReadActivation).toMatchObject({
        status: 'active',
        pid: 4242,
      });
      expect(receipt.updateScheduler).toMatchObject({
        manager: 'systemd',
        status: 'scheduled',
      });
    },
    // The separate conformance run has a cold compiled-binary cache, like the other installs below.
    120_000,
  );
});

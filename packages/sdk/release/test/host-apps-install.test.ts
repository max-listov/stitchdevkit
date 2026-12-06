import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, writeFileExactMode } from 'stitchdevkit';
import { z } from 'zod';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { hostAppsPlatformPaths, residentNodeReadSocket } from '../src/host-apps/paths.ts';
import { hostAppsAdapters, readHostAppsProfile } from '../src/host-apps/profile.ts';
import { createInstalledHostAppsOperator } from '../src/host-apps/runtime.ts';
import { NODE_COMMANDS } from '../src/node/commands/commands.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../src/node/update/scheduler-policy.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { runInstalledWorkloadGuard } from './fixtures/installed-workload-guard.ts';
import { createUpdateLaunchd } from './fixtures/node-update-launchd.ts';
import { signedBundleStandIn } from './fixtures/signed-bundle.ts';

/** One deployment, supervised by PM2, declared exactly as a node would declare it. */
function pm2DeploymentManifest() {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'legacy-shop',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: 'a'.repeat(40),
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        id: 'api',
        kind: 'pm2',
        processName: 'legacy-shop-api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      },
    ],
    routes: [],
  });
}

/* Installed nodes keep service and supervisor sockets under these roots: each must fit 103 bytes. */
const tempRoot = temporaryRoots();

/*
 * Real binaries, compiled once for the whole run.
 *
 * Every one of these installs used to compile the same nine standalone
 * executables from the same bytes — sixty-three compiles and about six
 * gigabytes across the suite. The first case below deliberately passes nothing
 * and lets the installer compile, so the compilation path itself stays under
 * test; the rest take the cache.
 */
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

describe('host apps installation', () => {
  test('the Linux installer asks the same default endpoint the service and client use', () => {
    for (const targetRoot of ['/', '/tmp/projected-host']) {
      expect(
        hostAppsPlatformPaths({ platform: 'linux', targetRoot }).residentReadSocket,
      ).toBe(residentNodeReadSocket(targetRoot));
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
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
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
      path.join(targetRoot, 'run/stitchdevkit/runtime-owner.sock'),
    );
    expect(declaration.binding.socketPath).not.toBe(
      path.join(targetRoot, 'run/stitchdevkit/node-observation.sock'),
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
      callers: 22,
      listing: 'listed',
    });
    expect(receipt.capabilities.capabilities).toContain('declared-runtime-owner');
  });

  test('publishes projected Darwin runtime owner files and models LaunchAgent activation at stable user paths', async () => {
    const targetRoot = await tempRoot.shortRoot('m');
    const homeDirectory = '/Users/example-user';
    const rootedHome = path.join(targetRoot, homeDirectory.slice(1));
    const applicationRoot = path.join(
      rootedHome,
      'Library/Application Support/StitchDevKit/apps',
    );
    const profileFile = path.join(applicationRoot, 'profile.json');
    const nodeConfigFile = '/Users/example-user/.config/stitchwire/node.json';
    const rootedNodeConfig = path.join(targetRoot, nodeConfigFile.slice(1));
    await mkdir(path.dirname(profileFile), { recursive: true });
    await mkdir(path.dirname(rootedNodeConfig), { recursive: true });
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        nodeId: 'mac-runtime',
        environment: 'development',
        stateRoot: path.join(applicationRoot, 'state'),
        runtimeOwnerService: {
          nodeConfigFile,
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
    await writeFile(rootedNodeConfig, `${JSON.stringify({ services: {} })}\n`);
    const packageVersion = z
      .object({ version: z.string() })
      .parse(
        JSON.parse(
          await readFile(path.resolve(import.meta.dir, '../../package.json'), 'utf8'),
        ),
      ).version;
    const residentExecutable = path.join(
      applicationRoot,
      'bin',
      packageVersion,
      'node-read-service',
    );
    let launchdPrints = 0;
    const updateLaunchd = createUpdateLaunchd({
      plist: path.join(
        rootedHome,
        'Library/LaunchAgents',
        `${NODE_UPDATE_LAUNCHD_LABEL}.plist`,
      ),
      binRoot: path.join(rootedHome, '.local/bin'),
      launcher: path.join(
        rootedHome,
        'Library/Application Support/StitchDevKit/apps/launchers/node-update',
      ),
      bundleExecutable: path.join(
        rootedHome,
        'Applications/StitchDevKit.app/Contents/MacOS/stitchdevkit-launcher',
      ),
    });
    const bundleExecutable = path.join(
      rootedHome,
      'Applications/StitchDevKit.app/Contents/MacOS/stitchdevkit-launcher',
    );
    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      platform: 'darwin',
      homeDirectory,
      buildBinary,
      activateLaunchd: true,
      ensureBundle: signedBundleStandIn({
        state: 'installed',
        bundlePath: path.join(rootedHome, 'Applications/StitchDevKit.app'),
        executablePath: bundleExecutable,
      }),
      // A Linux-hosted layout/controller fixture does not prove native Darwin executables.
      verifyCandidate: async ({ version, paths }) => {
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
      },
      verifyCatalog: async () => {},
      verifyResident: async (_socket, pid) => {
        expect(pid).toBe(4242);
      },
      launchd: {
        run: async () => {},
        capture: async (command) => {
          if (
            command.args.some((argument) => argument.includes(NODE_UPDATE_LAUNCHD_LABEL))
          )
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
    });
    const serviceRoot = path.join(applicationRoot, 'services');
    const descriptorPath = path.join(
      serviceRoot,
      'stitchdevkit.runtime-owner.descriptor.json',
    );
    const declarationPath = path.join(serviceRoot, 'stitchdevkit.runtime-owner.json');
    const launchAgent = path.join(
      rootedHome,
      'Library/LaunchAgents/com.stitchdevkit.runtime-owner.plist',
    );
    expect(JSON.parse(await readFile(descriptorPath, 'utf8'))).toEqual(
      RUNTIME_OWNER_DESCRIPTOR,
    );
    expect(JSON.parse(await readFile(declarationPath, 'utf8')).binding).toMatchObject({
      socketPath: path.join(applicationRoot, 'run/runtime-owner.sock'),
      endpointPath: '/v1/runtime-owner',
    });
    const launchAgentBody = await readFile(launchAgent, 'utf8');
    expect(launchAgentBody).toContain('com.stitchdevkit.runtime-owner');
    expect(launchAgentBody).toContain('DEVKIT_NODE_OBSERVATION_SOCKET');
    expect(launchAgentBody).toContain(
      path.join(applicationRoot, 'run/node-observation.sock'),
    );
    /*
     * launchd DISCARDS the output of a job that declares no path for it, and this job
     * declared none — so the resident's own complaints went nowhere on macOS and a
     * reader that died left no trace. Found by the operator of such a node reading
     * this plist. Two files rather than one, because launchd writes the streams
     * separately and merging them here would be the invented merge refused elsewhere.
     */
    expect(launchAgentBody).toContain('<key>StandardOutPath</key>');
    expect(launchAgentBody).toContain(
      path.join(applicationRoot, 'logs/resident-read.out.log'),
    );
    expect(launchAgentBody).toContain('<key>StandardErrorPath</key>');
    expect(launchAgentBody).toContain(
      path.join(applicationRoot, 'logs/resident-read.err.log'),
    );
    /* And the directory exists before launchd needs it, not after it complains. */
    expect((await stat(path.join(applicationRoot, 'logs'))).isDirectory()).toBe(true);
    expect(receipt.readServiceUnit).toBe(launchAgent);
    expect(receipt.runtimeOwnerDeclaration?.listing).toBe('listed');
    expect(receipt.residentReadActivation).toEqual({
      status: 'active',
      manager: 'launchd',
      executable: residentExecutable,
      bundleExecutable,
      generation: packageVersion,
      pid: 4242,
      bootstrap: 'initial',
      bootstrapAttempts: 1,
    });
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

  test('atomically publishes standalone command and boot oneshot in a host-shaped root', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');
    /* Both services are declared, which is what makes them exist at all. */
    await mkdir(path.join(targetRoot, 'etc/stitchwire'), { recursive: true });
    await writeFile(
      path.join(targetRoot, 'etc/stitchwire/node.json'),
      `${JSON.stringify({ node: 'node-gamma', services: { descriptors: [] } })}\n`,
    );
    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      nodeId: 'node-gamma',
      observationService: {
        nodeConfigFile: '/etc/stitchwire/node.json',
        callers: ['reader-one'],
      },
      runtimeOwnerService: {
        nodeConfigFile: '/etc/stitchwire/node.json',
        callers: [
          { caller: 'reader-one', scopes: ['runtime-read'], targets: ['example-app'] },
        ],
      },
    });
    expect(receipt.schema).toBe('host-apps-install-receipt/v2');
    expect(receipt.profile.mode).toBe('systemd');
    expect(receipt.identity).toMatchObject({
      schema: 'node-identity/v1',
      nodeId: 'node-gamma',
    });
    expect(receipt.capabilities).toMatchObject({
      schema: 'release-node-capabilities/v1',
      nodeId: 'node-gamma',
      revision: 0,
      /*
       * `declared-node-observation` and `declared-runtime-owner` are here because
       * this node declares those services. A node that declares neither claims
       * neither capability — a capability nothing can serve is a promise the
       * caller discovers only after asking.
       */
      capabilities: [
        'declared-node-observation',
        'declared-runtime-owner',
        'host-apps-catalog',
        'host-apps-presentation-asset-read',
        'node-dev-stands-read',
        'node-release-live-log-read',
        'node-release-observation',
        'release-log-follow',
        'resident-node-read',
        'systemd',
      ],
    });
    const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
    const state = await stat(stateRoot);
    const currentUid = process.getuid?.();
    const currentGid = process.getgid?.();
    expect(state.mode & 0o777).toBe(
      process.platform === 'linux' && currentUid === 0 ? 0o751 : 0o750,
    );
    // Root observer traversal must never grant state listing/writing or catalog reads.
    expect(state.mode & 0o006).toBe(0);
    const privateRecord = path.join(stateRoot, 'private-owner-record.json');
    await writeFileExactMode(privateRecord, '{"private":true}\n', { mode: 0o640 });
    const catalog = await stat(privateRecord);
    expect(catalog.mode & 0o007).toBe(0);
    if (currentUid !== undefined) expect(state.uid).toBe(currentUid);
    if (currentGid !== undefined) expect(state.gid).toBe(currentGid);
    const descriptorPath = path.join(
      targetRoot,
      'usr/local/lib/stitchdevkit/services/stitchdevkit.node-observation.descriptor.json',
    );
    const descriptorBody = await readFile(descriptorPath, 'utf8');
    expect(JSON.parse(descriptorBody)).toEqual(NODE_OBSERVATION_DESCRIPTOR);
    expect(receipt.observationDescriptor).toEqual({
      service: 'stitchdevkit.node-observation',
      path: descriptorPath,
      sha256: createHash('sha256').update(descriptorBody).digest('hex'),
    });
    const runtimeDescriptorPath = path.join(
      targetRoot,
      'usr/local/lib/stitchdevkit/services/stitchdevkit.runtime-owner.descriptor.json',
    );
    const runtimeDescriptorBody = await readFile(runtimeDescriptorPath, 'utf8');
    expect(JSON.parse(runtimeDescriptorBody)).toEqual(RUNTIME_OWNER_DESCRIPTOR);
    expect(receipt.runtimeOwnerDescriptor).toEqual({
      service: 'stitchdevkit.runtime-owner',
      path: runtimeDescriptorPath,
      sha256: createHash('sha256').update(runtimeDescriptorBody).digest('hex'),
    });
    /*
     * And the binding beside each description, because the binding is the half the
     * wire agent reads. A service published as one file is presented by name to
     * everyone who lists the directory and to nobody who has to dispatch a call.
     */
    for (const service of [
      'stitchdevkit.node-observation',
      'stitchdevkit.runtime-owner',
    ]) {
      const declaration = JSON.parse(
        await readFile(
          path.join(targetRoot, `usr/local/lib/stitchdevkit/services/${service}.json`),
          'utf8',
        ),
      );
      expect(declaration.binding).toMatchObject({
        service,
        descriptorPath: path.join(
          targetRoot,
          `usr/local/lib/stitchdevkit/services/${service}.descriptor.json`,
        ),
      });
    }
    expect(await readlink(path.join(targetRoot, 'usr/local/bin/apps'))).toContain(
      `/apps/${receipt.version}/apps`,
    );
    expect(receipt.commands).toEqual({
      apps: path.join(targetRoot, 'usr/local/bin/apps'),
      'event-capture': path.join(
        targetRoot,
        'usr/local/lib/stitchdevkit/apps/current/event-capture',
      ),
      'node-read-service': path.join(
        targetRoot,
        'usr/local/lib/stitchdevkit/apps/current/node-read-service',
      ),
      ...Object.fromEntries(
        Object.values(NODE_COMMANDS).map((entry) => [
          entry.command,
          path.join(targetRoot, 'usr/local/bin', entry.command),
        ]),
      ),
    });
    /*
     * Every command the node declares is installed, so a command that exists in
     * source and on no machine is a red test rather than a consumer discovering
     * it by trying to run it.
     */
    expect(Object.keys(receipt.commands).sort()).toEqual(
      [
        'apps',
        'event-capture',
        'node-read-service',
        ...Object.values(NODE_COMMANDS).map((entry) => entry.command),
      ].sort(),
    );
    const commandFiles = await Promise.all(
      Object.values(receipt.commands).map((executable) => stat(executable)),
    );
    expect(new Set(commandFiles.map((file) => `${file.dev}:${file.ino}`)).size).toBe(1);
    expect(receipt.binary).toMatchObject({
      logicalCommands: Object.keys(receipt.commands).length,
      bytes: commandFiles[0]?.size,
    });
    expect(receipt.binary.sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const [name, executable] of Object.entries(receipt.commands)) {
      expect((await stat(executable)).mode & 0o111).not.toBe(0);
      /* Every command is a link into this exact version's directory. */
      const target = await readlink(executable);
      if (name === 'event-capture' || name === 'node-read-service')
        expect(target).toBe('stitchdevkit-node');
      else expect(target).toContain(`/apps/${receipt.version}/${name}`);
    }
    expect(
      await readlink(path.join(targetRoot, 'usr/local/lib/stitchdevkit/apps/current')),
    ).toBe(path.join(targetRoot, 'usr/local/lib/stitchdevkit/apps', receipt.version));
    const internalRunner = path.join(
      targetRoot,
      'usr/local/lib/stitchdevkit/apps',
      receipt.version,
      'project-runner',
    );
    expect(await readlink(internalRunner)).toBe('stitchdevkit-node');
    expect(
      await readlink(path.join(path.dirname(internalRunner), 'node-workload-guard')),
    ).toBe('stitchdevkit-node');
    const {
      exitCode: guardCode,
      stdout: guardStdout,
      stderr: guardStderr,
    } = await runProcess(
      [path.join(path.dirname(internalRunner), 'node-workload-guard')],
      process.cwd(),
    );
    expect(guardCode).not.toBe(0);
    expect(guardStdout).toBe('');
    expect(guardStderr).toContain('run-workload-guard-argument-invalid');
    if (
      process.platform === 'linux' &&
      process.getuid?.() === 0 &&
      existsSync('/run/systemd/system')
    ) {
      const workload = await runInstalledWorkloadGuard({
        root: targetRoot,
        executable: path.join(path.dirname(internalRunner), 'node-workload-guard'),
      });
      expect(workload.status).toBe('completed');
      if (workload.status === 'completed') {
        expect(workload.exitCode).toBe(0);
        expect([...workload.stdout]).toEqual([0, 128, 255]);
        expect(new TextDecoder().decode(workload.stderr)).toBe('error');
      }
    }
    const runnerFixture = path.join(targetRoot, 'runner-fixture');
    await mkdir(runnerFixture, { recursive: true });
    const identityFile = path.join(runnerFixture, 'identity.json');
    const manifestFile = path.join(runnerFixture, 'launch.json');
    await writeFile(
      manifestFile,
      `${JSON.stringify({
        executable: '/usr/bin/true',
        args: [],
        cwd: runnerFixture,
        port: null,
        stateRoot: runnerFixture,
        identityFile,
        inheritEnvironment: false,
        environmentNames: [],
      })}\n`,
    );
    await requireProcess([internalRunner, manifestFile], process.cwd());
    expect(JSON.parse(await readFile(identityFile, 'utf8'))).toMatchObject({
      pid: expect.any(Number),
      processGroupId: expect.any(Number),
      birth: expect.any(String),
    });
    const capture = await stat(
      path.join(
        targetRoot,
        'usr/local/lib/stitchdevkit/apps',
        receipt.version,
        'event-capture',
      ),
    );
    expect(capture.mode & 0o111).not.toBe(0);
    if (!receipt.bootUnit) throw new Error('Linux fixture did not install boot unit');
    const unit = await readFile(receipt.bootUnit, 'utf8');
    expect(unit).toContain('ExecStart=/usr/local/bin/apps reconcile --json');
    /*
     * The sandbox must cover what this reconcile writes, which is more than its
     * state root: it owns systemd drop-ins for boot-owned targets. Generated with
     * `/var/lib/stitchdevkit/apps` alone, the unit failed at every boot on a live
     * node with `EROFS` on `/etc/systemd/system/<unit>.d`, while the same command
     * outside the sandbox reconciled ten targets. A hardened unit that cannot do
     * its own job never worked.
     */
    expect(unit).toContain('ProtectSystem=strict');
    expect(unit).toContain('ReadWritePaths=/var/lib/stitchdevkit /etc/systemd/system');
    expect(
      await readlink(
        path.join(
          targetRoot,
          'etc/systemd/system/multi-user.target.wants/stitchdevkit-apps-reconcile.service',
        ),
      ),
    ).toBe('../stitchdevkit-apps-reconcile.service');
    /*
     * And the thing that notices a release. It is installed whether or not this
     * machine is bound to an authority: an unbound node reports that it has no
     * authority and changes nothing, so binding it later starts working without
     * anybody reinstalling the surface — which is the state every node in the
     * measured fleet was in.
     */
    if (!receipt.updateTimer) throw new Error('Linux fixture did not install the timer');
    expect(await readFile(receipt.updateTimer, 'utf8')).toContain(
      'Unit=stitchdevkit-apps-update.service',
    );
    expect(
      await readFile(
        path.join(targetRoot, 'etc/systemd/system/stitchdevkit-apps-update.service'),
        'utf8',
      ),
    ).toContain(
      `ExecStart=${path.join(targetRoot, 'usr/local/bin/node-surface-update')}`,
    );
    expect(
      await readlink(
        path.join(
          targetRoot,
          'etc/systemd/system/timers.target.wants/stitchdevkit-apps-update.timer',
        ),
      ),
    ).toBe('../stitchdevkit-apps-update.timer');
    if (!receipt.readServiceUnit)
      throw new Error('Linux fixture did not install read service');
    expect(await readFile(receipt.readServiceUnit, 'utf8')).toContain(
      `ExecStart=${path.join(
        targetRoot,
        'usr/local/lib/stitchdevkit/apps',
        receipt.version,
        'node-read-service',
      )}`,
    );
    expect(await readFile(receipt.readServiceUnit, 'utf8')).toContain(
      'TimeoutStopSec=10s',
    );
    const readerUnit = await readFile(receipt.readServiceUnit, 'utf8');
    expect(readerUnit).toContain('PrivateTmp=false');
    expect(readerUnit).toContain('ProtectSystem=strict');
    expect(readerUnit).toContain('ProtectHome=read-only');
    expect(readerUnit).toContain('ReadWritePaths=/var/lib/stitchdevkit\n');
    expect(receipt.residentReadActivation).toMatchObject({
      status: 'projected',
      pid: null,
    });
    expect(
      await readlink(
        path.join(
          targetRoot,
          'etc/systemd/system/multi-user.target.wants/stitchdevkit-node-read.service',
        ),
      ),
    ).toBe('../stitchdevkit-node-read.service');
    const { exitCode, stdout } = await runProcess(
      [receipt.executable, '--json'],
      process.cwd(),
      { environmentWith: { [NODE_ROOT_ENVIRONMENT]: targetRoot } },
    );
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout).schema).toBe('host-apps-snapshot/v2');
    const { exitCode: versionExitCode, stdout: versionOutput } = await runProcess(
      [receipt.executable, '--version'],
      process.cwd(),
      { environmentWith: { [NODE_ROOT_ENVIRONMENT]: targetRoot } },
    );
    expect(versionExitCode).toBe(0);
    expect(versionOutput).toContain(receipt.version);

    const retained = ['catalog.json', 'events.jsonl', 'last-reconcile.json'];
    /* The installer reads the catalog to find the runtime roots it brings to one form. */
    const content = (name: string) =>
      name === 'catalog.json'
        ? '{"schema":"host-apps-catalog/v1","revision":0,"deployments":[]}\n'
        : `${name}\n`;
    for (const name of retained) {
      await writeFile(path.join(stateRoot, name), content(name));
    }
    /*
     * Generations this node once installed, in the shape a real one accumulates
     * them: the installer compiled one per install and removed none, so a live
     * node reached twenty of them and 14 GB while its disk stood at 98%.
     */
    const libraryRoot = path.join(targetRoot, 'usr/local/lib/stitchdevkit/apps');
    for (const version of ['0.1.0', '0.2.0', '0.3.0', '0.4.0']) {
      await mkdir(path.join(libraryRoot, version), { recursive: true });
      await writeFile(path.join(libraryRoot, version, 'apps'), version.repeat(64));
    }
    const second = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
    });
    expect(await readlink(path.join(targetRoot, 'usr/local/bin/apps'))).toContain(
      `/apps/${second.version}/apps`,
    );
    const secondCommands = await Promise.all(
      Object.values(second.commands).map((executable) => stat(executable)),
    );
    expect(new Set(secondCommands.map((file) => `${file.dev}:${file.ino}`)).size).toBe(1);
    for (const name of retained) {
      expect(await readFile(path.join(stateRoot, name), 'utf8')).toBe(content(name));
    }
    /* The declared bound holds, the active generation is inside it, and the
     * receipt says what was given back rather than leaving it to `df`. */
    expect(second.reclaimedSurfaces.map((one) => one.version)).toEqual([
      '0.2.0',
      '0.1.0',
    ]);
    const generations = (await readdir(libraryRoot)).filter((name) =>
      /^\d+\.\d+\.\d+$/.test(name),
    );
    expect(generations.sort()).toEqual(['0.3.0', '0.4.0', second.version].sort());

    if (currentUid === 0) {
      await rm(path.join(stateRoot, 'catalog.json'));
      const reconcile = await createHostAppsOperator({
        catalogFile: path.join(stateRoot, 'catalog.json'),
      }).reconcile();
      expect(reconcile.schema).toBe('host-apps-reconcile-receipt/v1');
      expect(
        JSON.parse(await readFile(path.join(stateRoot, 'last-reconcile.json'), 'utf8'))
          .catalogRevision,
      ).toBe(0);

      const { exitCode: namespaceExit, stderr: namespaceError } = await runProcess(
        [
          'systemd-run',
          '--collect',
          '--wait',
          '--quiet',
          '--property=ProtectSystem=strict',
          `--property=ReadWritePaths=${stateRoot}`,
          '/usr/bin/test',
          '-d',
          stateRoot,
        ],
        process.cwd(),
      );
      expect(namespaceError).toBe('');
      expect(namespaceExit).toBe(0);
    }

    let output = '';
    expect(
      await runHostAppsInstallCli({
        args: [],
        uid: 0,
        install: async () => receipt,
        write: (value) => (output += value),
      }),
    ).toBe(0);
    expect(JSON.parse(output)).toEqual(receipt);
    expect(
      runHostAppsInstallCli({ args: [], uid: 1, install: async () => receipt }),
    ).rejects.toThrow('requires the host root privilege boundary');
    expect(runHostAppsInstallCli({ args: ['unexpected'], uid: 0 })).rejects.toThrow(
      'Usage:',
    );
    /*
     * The budget is stated because the work is real: this compiles every node
     * command as a standalone binary, and the count grows as the node learns to
     * answer more questions. Two minutes is not a measurement of anything — it
     * is the point past which the compiler is stuck rather than busy.
     */
  }, 120_000);

  test('a macOS node gets the publication ledger lane, rooted in the user library', async () => {
    /*
     * Stated as its own case because a machine was missing it and nobody could
     * see that from here: releases published from a Mac reached no ledger at all,
     * so the hub that reads publications showed that source as undeclared — which
     * looks identical to a node that has the lane and nothing to say. The lane is
     * two commands, a writer and a reader, and on macOS its ledger cannot be
     * /var/lib: the install is user-owned and would have no business writing there.
     */
    const targetRoot = await tempRoot.shortRoot('ha-');
    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      platform: 'darwin',
      homeDirectory: '/Users/example-user',
      nodeId: 'node-mac',
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
    });
    const binary = (command: string) =>
      path.join(targetRoot, 'Users/example-user/.local/bin', command);
    expect(receipt.commands['publication-observe']).toBe(binary('publication-observe'));
    expect(receipt.commands['publication-runs-read']).toBe(
      binary('publication-runs-read'),
    );
    for (const command of ['publication-observe', 'publication-runs-read']) {
      expect(await Bun.file(binary(command)).exists()).toBe(true);
    }
    expect(
      hostAppsPlatformPaths({
        platform: 'darwin',
        homeDirectory: '/Users/example-user',
        targetRoot,
      }).publicationRoot,
    ).toBe(
      path.join(
        targetRoot,
        'Users/example-user/Library/Application Support/StitchDevKit/apps/publications',
      ),
    );
  }, 180_000);

  test('the CLI accepts an address declaration without an nginx include root', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');
    const declaration = path.join(targetRoot, 'exposure-addresses.json');
    await writeFile(
      declaration,
      `${JSON.stringify({ tailnet: 'node.tailnet.example', localhost: '127.0.0.1' })}\n`,
    );
    let seen: unknown = null;

    await runHostAppsInstallCli({
      args: ['--exposure-addresses', declaration],
      uid: 501,
      platform: 'darwin',
      install: async (input) => {
        seen = input.exposureAddresses;
        throw new Error('stop after the argument check');
      },
    }).catch(() => undefined);

    expect(seen).toEqual({
      tailnet: 'node.tailnet.example',
      localhost: '127.0.0.1',
    });
  });

  test('installs a user-owned transitional PM2 command on macOS without systemd', async () => {
    const targetRoot = await tempRoot.shortRoot('n');
    /*
     * The node declares the observation service, because that is what makes the
     * service exist — and it is the thing this case is here to check on Darwin.
     * A Mac that declares none is the neighbouring suite, where it publishes
     * neither file rather than half of them.
     */
    await mkdir(path.join(targetRoot, 'etc/stitchwire'), { recursive: true });
    await writeFile(
      path.join(targetRoot, 'etc/stitchwire/node.json'),
      `${JSON.stringify({ node: 'node-alpha', services: { descriptors: [] } })}\n`,
    );
    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      platform: 'darwin',
      homeDirectory: '/Users/example',
      nodeId: 'node-alpha',
      observationService: {
        nodeConfigFile: '/etc/stitchwire/node.json',
        callers: ['reader-one'],
      },
      /* This case is about the profile it writes, not about the bytes. */
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
    });
    expect(receipt).toMatchObject({
      schema: 'host-apps-install-receipt/v2',
      profile: {
        mode: 'pm2',
        nodeId: 'node-alpha',
        environment: 'development',
      },
      bootUnit: null,
      updateTimer: null,
      updateScheduler: { manager: 'launchd', status: 'projected' },
    });
    /*
     * Both halves of the service, under THIS platform's service root.
     *
     * Both, because a descriptor alone is not a service: the binding is what the
     * wire agent's configuration lists, so a node carrying only the description
     * refuses `node-plane-read` with `delivery: "not-dispatched"` while presenting
     * the service's name to everyone who reads the directory. A panel reading node
     * versions then shows such a node as unknown beside the ones that answer, and
     * the name in the listing is what makes the cause look like anything but this.
     */
    const macDescriptorPath = path.join(
      targetRoot,
      'Users/example/Library/Application Support/StitchDevKit/apps/services/stitchdevkit.node-observation.descriptor.json',
    );
    const macDescriptorBody = await readFile(macDescriptorPath, 'utf8');
    expect(JSON.parse(macDescriptorBody)).toEqual(NODE_OBSERVATION_DESCRIPTOR);
    expect(receipt.observationDescriptor).toEqual({
      service: 'stitchdevkit.node-observation',
      path: macDescriptorPath,
      sha256: createHash('sha256').update(macDescriptorBody).digest('hex'),
    });
    const macDeclarationPath = path.join(
      targetRoot,
      'Users/example/Library/Application Support/StitchDevKit/apps/services/stitchdevkit.node-observation.json',
    );
    expect(JSON.parse(await readFile(macDeclarationPath, 'utf8')).binding).toMatchObject({
      service: 'stitchdevkit.node-observation',
      descriptorPath: macDescriptorPath,
    });
    expect(receipt.observationDeclaration).toMatchObject({
      service: 'stitchdevkit.node-observation',
      path: macDeclarationPath,
      callers: 1,
      listing: 'listed',
    });
    /* And the capability follows the declaration, not the platform. */
    expect(receipt.capabilities.capabilities).toContain('declared-node-observation');
    expect(receipt.executable).toBe(
      path.join(targetRoot, 'Users/example/.local/bin/apps'),
    );
    expect(receipt.commands['node-release-runs-read']).toBe(
      path.join(targetRoot, 'Users/example/.local/bin/node-release-runs-read'),
    );
    expect(
      JSON.parse(
        await readFile(
          path.join(
            targetRoot,
            'Users/example/Library/Application Support/StitchDevKit/apps/profile.json',
          ),
          'utf8',
        ),
      ),
    ).toEqual(receipt.profile);
    expect(
      await Bun.file(
        path.join(targetRoot, 'etc/systemd/system/stitchdevkit-apps-reconcile.service'),
      ).exists(),
    ).toBe(false);

    let installed = false;
    expect(
      await runHostAppsInstallCli({
        args: [],
        uid: 501,
        platform: 'darwin',
        install: async () => {
          installed = true;
          return receipt;
        },
        write: () => undefined,
      }),
    ).toBe(0);
    expect(installed).toBe(true);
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
        'systemctl daemon-reload',
        'systemctl restart stitchdevkit-node-read.service',
        'systemctl show stitchdevkit-node-read.service --no-pager --property=ActiveState --property=MainPID',
        'systemctl show stitchdevkit-node-read.service --no-pager --property=ActiveState --property=MainPID',
      ]);
      expect(receipt.residentReadActivation).toMatchObject({
        status: 'active',
        pid: 4242,
      });
    },
    // The separate conformance run has a cold compiled-binary cache, like the other installs below.
    120_000,
  );
});

describe('installed adapters reach the machine', () => {
  /*
   * The profile has carried `adapters` since per-deployment adapters landed and the
   * installed operator has composed them since then — but the installer never
   * wrote the field, so a Linux node got `systemd` alone and every PM2
   * deployment on the machine stayed `unsupported-contract`. The mechanism existed
   * and nothing called it.
   */
  test('writes the declared adapters into the profile on disk', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');

    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-gamma',
      adapters: ['systemd', 'pm2'],
    });

    const onDisk = await readHostAppsProfile({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json'),
    });
    expect(receipt.profile.adapters).toEqual(['systemd', 'pm2']);
    expect(hostAppsAdapters(onDisk)).toEqual(['systemd', 'pm2']);
    /*
     * This installs, which means it compiles every node command as a standalone
     * binary. The default budget is five seconds, which is not a statement about
     * compilation at all — the test was red on a loaded machine and green on the
     * next run, which teaches re-running rather than reading. The budget its
     * sibling states is the honest one for the same work.
     */
  }, 120_000);

  test('keeps a node that declared none exactly as it was', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');

    await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-gamma',
    });

    const onDisk = await readHostAppsProfile({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json'),
    });
    expect(onDisk.adapters).toBeUndefined();
    expect(hostAppsAdapters(onDisk)).toEqual(['systemd']);
    /*
     * This installs, so it compiles every node command as a standalone binary.
     * The default five seconds is not a statement about compilation: it held
     * only while the shared binary cache happened to be warm, and the first
     * source edit that invalidated the cache turned it red — with a `chmod`
     * ENOENT on a staging directory the timeout had killed halfway through,
     * which names nothing about the cause. The budget its sibling states is the
     * honest one for the same work.
     */
  }, 120_000);

  /**
   * The timer belongs to the platform, not to how the node supervises what it
   * runs. Gated on `systemd` at first, and the fleet said so at once:
   * two of three nodes run the transitional PM2 profile on real systemd, so two
   * of three would never have noticed a release — the drift the timer exists to
   * remove, reintroduced by the condition meant to install it.
   */
  test('a node on the transitional profile still gets the thing that notices a release', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');

    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      profileMode: 'pm2',
      nodeId: 'node-gamma',
    });

    expect(receipt.profile.mode).toBe('pm2');
    /* Its deployments are not systemd's, so the reconcile unit stays away. */
    expect(receipt.bootUnit).toBe(null);
    expect(
      await Bun.file(
        path.join(targetRoot, 'etc/systemd/system/stitchdevkit-apps-reconcile.service'),
      ).exists(),
    ).toBe(false);
    /* Its surface is still this machine's, so the timer belongs here. */
    expect(receipt.updateTimer).toBe(
      path.join(targetRoot, 'etc/systemd/system/stitchdevkit-apps-update.timer'),
    );
    expect(
      await readlink(
        path.join(
          targetRoot,
          'etc/systemd/system/timers.target.wants/stitchdevkit-apps-update.timer',
        ),
      ),
    ).toBe('../stitchdevkit-apps-update.timer');
  }, 120_000);

  test('accepts the declaration through the installer command line', async () => {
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
      args: [
        '--node-id',
        'node-gamma',
        '--adapters',
        'systemd,pm2',
        '--runtime-owner-declaration',
        declaration,
      ],
      uid: 0,
      platform: 'linux',
      install: async (options) => {
        received = options;
        throw new Error('stop after arguments');
      },
      write: () => undefined,
    }).catch(() => undefined);

    expect(received).toMatchObject({
      adapters: ['systemd', 'pm2'],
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
  });
});

/**
 * The chain the previous half stopped one step short of.
 *
 * Composing adapters was proven; what the composition was written for — an
 * installed operator reporting a real PM2 state — was proven only by handing
 * the operator an observer the test had made itself, which is exactly the shape
 * of evidence that lets a broken machine pass.
 *
 * PM2 itself is not ours to test, so the seam is its protocol: a real
 * subprocess, invoked by the real operator through the profile written by the
 * real installer, answering `jlist` in PM2's own JSON. Everything on our side
 * of that line is the shipped code.
 */
describe('installation to snapshot, without a hand-made observer', () => {
  async function fakePm2(root: string): Promise<{ command: string; log: string }> {
    const command = path.join(root, 'pm2');
    const log = path.join(root, 'pm2-invocations');
    await writeFileExactMode(
      command,
      [
        '#!/usr/bin/bash',
        `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
        'if [ "$1" = "jlist" ]; then',
        '  printf \'%s\' \'[{"name":"legacy-shop-api","pid":4242,"pm_id":0,"monit":{},"pm2_env":{"status":"online","restart_time":3,"pm_uptime":1}}]\'',
        '  exit 0',
        'fi',
        'exit 1',
      ].join('\n'),
      { mode: 0o755 },
    );
    return { command, log };
  }

  test('an installed operator reports the PM2 state PM2 reported', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');
    const supervisorRoot = await tempRoot.shortRoot('pm-');
    const pm2 = await fakePm2(supervisorRoot);

    await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-gamma',
      adapters: ['systemd', 'pm2'],
      pm2Command: pm2.command,
    });

    /*
     * Installation sees PM2 and does not touch it. Not read from the source —
     * read from PM2 itself, which has recorded nothing at all.
     */
    expect(await Bun.file(pm2.log).exists()).toBeFalse();

    const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
    const runtimeRoot = path.join(targetRoot, 'srv/legacy-shop');
    const sealed = pm2DeploymentManifest();
    await mkdir(path.join(runtimeRoot, 'releases', sealed.releaseSha, '.release'), {
      recursive: true,
    });
    await writeFile(
      path.join(
        runtimeRoot,
        'releases',
        sealed.releaseSha,
        '.release/runtime-manifest.json',
      ),
      JSON.stringify(sealed),
    );
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: sealed.identity,
            releaseSha: sealed.releaseSha,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(sealed))
              .digest('hex'),
            activatedAt: '2026-08-24T05:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile: path.join(stateRoot, 'catalog.json'),
      runtimeRoot,
      manifest: sealed,
      registeredAt: '2026-08-24T05:00:00.000Z',
    });

    const operator = await createInstalledHostAppsOperator({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json'),
      targetRoot,
    });
    const snapshot = await operator.snapshot();

    const row = snapshot.rows.find((entry) => entry.identity.targetId === 'api');
    expect(row).toMatchObject({ state: 'running', pid: 4242, restarts: 3 });
    /* And the only thing ever asked of PM2 was a question. */
    const asked = (await readFile(pm2.log, 'utf8')).trim().split('\n');
    expect(asked).toEqual(['jlist']);
  }, 300_000);
});

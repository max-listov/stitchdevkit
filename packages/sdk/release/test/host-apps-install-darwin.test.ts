import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../src/node/update/scheduler-policy.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { createUpdateLaunchd } from './fixtures/node-update-launchd.ts';
import { signedBundleStandIn } from './fixtures/signed-bundle.ts';

/* Installed nodes keep service and supervisor sockets under these roots: each must fit 103 bytes. */
const tempRoot = temporaryRoots();

const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

describe('host apps macOS installation', () => {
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
        mode: 'launchd',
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
        '.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher',
      ),
    });
    const bundleExecutable = path.join(
      rootedHome,
      '.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher',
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
        bundlePath: path.join(rootedHome, '.local/libexec/StitchDevKit Service.app'),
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

  test('installs a user-owned launchd command on macOS without systemd', async () => {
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
        mode: 'launchd',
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
    const moved: string[] = [];
    const run = async (...args: string[]) => {
      moved.length = 0;
      return runHostAppsInstallCli({
        args,
        uid: 501,
        platform: 'darwin',
        homeDirectory: '/Users/example-user',
        install: async () => {
          installed = true;
          return receipt;
        },
        moveJobs: async ({ homeDirectory }) => {
          moved.push(homeDirectory);
          return {
            moved: [],
            kept: [],
            previousBundle: { state: 'absent' },
            onReplaced: [],
          };
        },
        write: () => undefined,
      });
    };
    /* The development jobs follow the bundle, also when an update names this machine's root. */
    for (const args of [[], ['--target-root', '/']]) {
      expect(await run(...args)).toBe(0);
      expect(moved).toEqual(['/Users/example-user']);
    }
    /* Control: another root is a layout, and no launchd keeps its jobs. */
    expect(await run('--target-root', '/tmp/staged-root')).toBe(0);
    expect(moved).toEqual([]);
    expect(installed).toBe(true);
  });
});

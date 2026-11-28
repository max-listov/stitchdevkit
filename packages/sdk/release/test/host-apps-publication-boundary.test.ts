import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { HostAppsInstallInput } from '../src/host-apps/install/contract.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../src/node/update/scheduler-policy.ts';
import { readNodeUnitDeclarations } from '../src/runtime/target/unit-declarations.ts';
import { createUpdateLaunchd } from './fixtures/node-update-launchd.ts';
import { signedBundleStandIn } from './fixtures/signed-bundle.ts';

const temporaryRoot = temporaryRoots();
const platforms: NodeJS.Platform[] = ['linux', 'darwin'];

async function fixture(platform: NodeJS.Platform) {
  const root = await temporaryRoot.shortRoot('p');
  const targetRoot = path.join(root, 'n');
  const packageRoot = path.join(root, 'package');
  const homeDirectory = '/Users/fixture';
  const paths = hostAppsPlatformPaths({ platform, targetRoot, homeDirectory });
  const wire = path.join(targetRoot, 'etc/wire.json');
  const original = '{"marker":"preserve","services":{}}\n';
  await mkdir(packageRoot, { recursive: true });
  await writeFile(path.join(packageRoot, 'package.json'), '{"version":"8.0.0"}');
  await mkdir(path.dirname(wire), { recursive: true });
  await writeFile(wire, original);
  const activations: string[] = [];
  let proofs = 0;
  let loaded = false;
  const updater = createUpdateLaunchd({
    plist: paths.updateUnit ?? 'unused',
    binRoot: paths.binRoot,
    launcher: paths.updateLauncher ?? 'unused',
    bundleExecutable: paths.bundleExecutable,
  });
  const observe = async (activation: string) => {
    activations.push(activation);
    const plane = await Bun.file(path.join(paths.stateRoot, 'node-plane.json')).json();
    expect(plane.engineVersion).toBe('8.0.0');
    for (const name of ['node-capabilities.json', 'node-surface.json'])
      expect(await Bun.file(path.join(paths.stateRoot, name)).exists()).toBeTrue();
    for (const name of ['node-observation', 'runtime-owner']) {
      for (const suffix of ['.json', '.descriptor.json'])
        expect(
          await Bun.file(
            path.join(paths.serviceRoot, `stitchdevkit.${name}${suffix}`),
          ).exists(),
        ).toBeTrue();
    }
    expect((await Bun.file(wire).json()).services.descriptors).toHaveLength(2);
    expect((await readNodeUnitDeclarations(paths.stateRoot)).declarations).toHaveLength(
      1,
    );
  };
  const input: HostAppsInstallInput = {
    packageRoot,
    targetRoot,
    platform,
    homeDirectory,
    nodeId: 'fixture',
    activateSystemd: platform === 'linux',
    activateLaunchd: platform === 'darwin',
    ...(platform === 'darwin'
      ? {
          ensureBundle: signedBundleStandIn({
            bundlePath: paths.bundlePath ?? '',
            executablePath: paths.bundleExecutable ?? '',
          }),
        }
      : {}),
    observationService: { nodeConfigFile: '/etc/wire.json', callers: ['fixture'] },
    runtimeOwnerService: {
      nodeConfigFile: '/etc/wire.json',
      callers: [{ caller: 'fixture', scopes: ['runtime-read'], targets: ['fixture'] }],
    },
    buildBinary: async (_source, destination) => {
      await writeFile(destination, '#!/bin/sh\nexit 0\n');
    },
    verifyCatalog: async () => {},
    verifyResident: async (_socket, pid) => {
      expect(pid).toBe(4242);
    },
    verifyCandidate: async () => {
      proofs++;
      return {
        version: '8.0.0',
        planeVersion: '8.0.0',
        resident: 'ready',
        available: null,
        inventory: { outcome: 'ok', errors: 0 },
      };
    },
    systemd: {
      run: async ({ args }) => {
        if (args[0] === 'restart') await observe('resident');
      },
      capture: async () => ({
        exitCode: 0,
        stdout: 'ActiveState=active\nMainPID=4242\n',
        stderr: '',
      }),
      readExecutable: async () => path.join(paths.libraryRoot, '8.0.0/stitchdevkit-node'),
    },
    launchd: {
      run: async (command) => {
        if (command.args.some((v) => v.includes(NODE_UPDATE_LAUNCHD_LABEL)))
          return updater.controller.run(command);
        if (command.args[0] === 'kickstart') await observe('resident');
        if (command.args[0] === 'bootout') loaded = false;
      },
      capture: async (command) => {
        if (command.args.some((v) => v.includes(NODE_UPDATE_LAUNCHD_LABEL))) {
          if (command.args[0] === 'bootstrap') await observe('scheduler');
          return updater.controller.capture(command);
        }
        if (command.args[0] === 'bootstrap') {
          await observe('resident-bootstrap');
          loaded = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return loaded
          ? {
              exitCode: 0,
              stdout: [
                'gui/501/com.stitchdevkit.runtime-owner = {',
                '\tstate = running',
                `\tprogram = ${paths.bundleExecutable}`,
                '\targuments = {',
                `\t\t${paths.bundleExecutable}`,
                `\t\t${path.join(paths.libraryRoot, '8.0.0/node-read-service')}`,
                '\t}',
                '\tpid = 4242',
                '}',
              ].join('\n'),
              stderr: '',
            }
          : { exitCode: 113, stdout: '', stderr: 'not loaded' };
      },
    },
  };
  return { input, paths, wire, original, activations, proofs: () => proofs };
}

for (const platform of platforms) {
  test(`${platform}: the first resident and scheduler activation sees the complete candidate`, async () => {
    const node = await fixture(platform);
    const receipt = await installHostApps(node.input);
    expect(node.activations).toEqual(
      platform === 'linux'
        ? ['resident']
        : ['scheduler', 'resident-bootstrap', 'resident'],
    );
    expect(node.proofs()).toBe(1);
    expect(receipt.residentReadActivation?.status).toBe('active');
    expect(receipt.nodePlane.manifest.engineVersion).toBe('8.0.0');
  });

  for (const stage of ['documents', 'plane']) {
    test(`${platform}: ${stage} publication refusal never activates the candidate`, async () => {
      const node = await fixture(platform);
      if (stage === 'documents') await writeFile(node.wire, 'invalid JSON');
      const before = await readFile(node.wire, 'utf8');
      await expect(
        installHostApps({
          ...node.input,
          ...(stage === 'plane'
            ? {
                originBinding: {
                  originRoot: path.join(node.input.targetRoot ?? '', 'missing-origin'),
                  publicKeyPath: path.join(node.input.targetRoot ?? '', 'missing-key'),
                },
              }
            : {}),
        }),
      ).rejects.toThrow();
      expect(node.activations).toEqual([]);
      expect(node.proofs()).toBe(0);
      expect(await readFile(node.wire, 'utf8')).toBe(before);
      expect(await Bun.file(node.paths.profileFile).exists()).toBeFalse();
      expect(
        await Bun.file(path.join(node.paths.stateRoot, 'node-plane.json')).exists(),
      ).toBeFalse();
      expect(
        await Bun.file(
          path.join(node.paths.serviceRoot, 'stitchdevkit.runtime-owner.json'),
        ).exists(),
      ).toBeFalse();
    });
  }
}

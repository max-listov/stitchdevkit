import { expect, test } from 'bun:test';
import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installHostApps } from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NodeUpdateCancelled } from '../src/node/update/cancellation.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { createUpdateNode } from './fixtures/node-update-origin.ts';

const packageRoot = path.resolve(import.meta.dir, '../..');
const buildBinary = cachedBuildBinary({
  sourceRoot: path.join(packageRoot, 'release/src'),
});

test('a final candidate proof failure restores plane, capabilities, surface, profile and PATH before reclaim', async () => {
  const node = await createUpdateNode(null);
  const paths = hostAppsPlatformPaths({ targetRoot: node.targetRoot });
  await installHostApps({
    packageRoot,
    targetRoot: node.targetRoot,
    nodeId: 'fixture',
    buildBinary,
  });
  const publications = [
    'node-plane.json',
    'node-capabilities.json',
    'node-surface.json',
  ].map((name) => path.join(paths.stateRoot, name));
  const oldPublications = await Promise.all(publications.map((file) => readFile(file)));
  const oldProfile = await readFile(paths.profileFile);
  const oldApps = await readlink(paths.executable);
  const oldCurrent = await readlink(path.join(paths.libraryRoot, 'current'));
  for (const generation of ['0.1.0', '0.2.0'])
    await mkdir(path.join(paths.libraryRoot, generation));
  let proofCalled = false;
  await expect(
    installHostApps({
      packageRoot,
      targetRoot: node.targetRoot,
      buildBinary,
      surfaceUpdateSource: { kind: 'local', root: path.join(node.root, 'new-source') },
      verifyCandidate: async () => {
        proofCalled = true;
        expect(await readFile(paths.profileFile)).not.toEqual(oldProfile);
        throw new Error('fixture-final-proof-rejected');
      },
    }),
  ).rejects.toMatchObject({
    message: 'node-update-candidate-self-verification-failed',
    cause: { message: 'fixture-final-proof-rejected' },
  });
  expect(proofCalled).toBe(true);
  expect(await Promise.all(publications.map((file) => readFile(file)))).toEqual(
    oldPublications,
  );
  expect(await readFile(paths.profileFile)).toEqual(oldProfile);
  expect(await readlink(paths.executable)).toBe(oldApps);
  expect(await readlink(path.join(paths.libraryRoot, 'current'))).toBe(oldCurrent);
  for (const generation of ['0.1.0', '0.2.0'])
    expect(await Bun.file(path.join(paths.libraryRoot, generation)).stat()).toBeDefined();
});

test('controlled cancellation in the critical switch waits for the installer terminal proof', async () => {
  const node = await createUpdateNode(null);
  const controller = new AbortController();
  let proved = false;
  const receipt = await installHostApps({
    packageRoot,
    targetRoot: node.targetRoot,
    nodeId: 'fixture',
    buildBinary,
    signal: controller.signal,
    onSwitch: () => controller.abort(),
    verifyCandidate: async ({ version }) => {
      expect(controller.signal.aborted).toBe(true);
      proved = true;
      return {
        version,
        planeVersion: version,
        resident: 'not-declared',
        inventory: { outcome: 'ok', errors: 0 },
      };
    },
  });
  expect(proved).toBe(true);
  expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(
    path.join(node.libraryRoot, receipt.version),
  );
});

nodeUpdateTest(
  'an already requested cancellation reaches the actual installer before a surface switch',
  async () => {
    const node = await createUpdateNode('0.1.0');
    const cancellationFile = path.join(node.root, 'cancel.json');
    await writeFile(
      cancellationFile,
      JSON.stringify({ schema: 'node-update-cancellation/v1', requested: true }),
    );
    await expect(
      runHostAppsInstallCli({
        args: ['--target-root', node.targetRoot, '--cancellation-file', cancellationFile],
        packageRoot,
        write: () => {},
      }),
    ).rejects.toBeInstanceOf(NodeUpdateCancelled);
    expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(
      path.join(node.libraryRoot, '0.1.0'),
    );
    expect(
      await Bun.file(path.join(node.targetRoot, 'usr/local/bin/apps')).exists(),
    ).toBe(false);
  },
);

test('a foreign devkit PATH command is refused before compiling or switching', async () => {
  const node = await createUpdateNode('0.1.0');
  const paths = hostAppsPlatformPaths({ targetRoot: node.targetRoot });
  await mkdir(paths.binRoot, { recursive: true });
  const foreignCommand = path.join(paths.binRoot, 'devkit');
  await writeFile(foreignCommand, 'foreign-owner');
  let builds = 0;
  await expect(
    installHostApps({
      packageRoot,
      targetRoot: node.targetRoot,
      nodeId: 'fixture',
      buildBinary: async () => {
        builds += 1;
      },
    }),
  ).rejects.toThrow('node-update-command-conflict');
  expect(builds).toBe(0);
  expect(await readFile(foreignCommand, 'utf8')).toBe('foreign-owner');
  expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(
    path.join(node.libraryRoot, '0.1.0'),
  );
});

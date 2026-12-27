import { expect } from 'bun:test';
import { mkdir, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeConsumerOriginProfile } from 'stitchdevkit';
import { runNativeCommand } from 'stitchkit/process';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { TREE_NPM_REGISTRY_ENVIRONMENT } from '../../../../test/fixtures/package-registry.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { waitForResidentReader } from '../src/host-apps/install/resident-reader.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { configureNodeUpdateSource } from '../src/node/update/configuration.ts';
import { NodeUpdateResultSchema } from '../src/node/update/contract.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { holdNodeSurface, releaseNodeSurfaceHold } from '../src/node/update/hold.ts';
import {
  nodeUpdateLaunchEnvironment,
  previousNodeUpdateLaunchArguments,
} from '../src/node/update/launch-agent.ts';
import {
  nodeUpdateChildEnvironment,
  verifyInstalledNodeSurface,
} from '../src/node/update/verification.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { nodeUpdateMissing } from './fixtures/node-update-native-gate.ts';
import { createUpdateNode } from './fixtures/node-update-origin.ts';
import { offerPackedNodeUpdate } from './fixtures/node-update-packed.ts';

async function observeOutside<T>(
  read: () => Promise<T>,
): Promise<{ status: 'missing' } | { status: 'present'; value: T }> {
  try {
    return { status: 'present', value: await read() };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return { status: 'missing' };
    throw error;
  }
}

/** Every failure the node filed, oldest first, for the message of a run that should have passed. */
async function filedNodeUpdateFailures(stateRoot: string): Promise<string> {
  const directory = path.join(stateRoot, NODE_UPDATE_FAILURES_DIRECTORY);
  const names = await readdir(directory).catch(() => []);
  return (
    await Promise.all(
      names.sort().map((name) => readFile(path.join(directory, name), 'utf8')),
    )
  ).join('\n');
}

/** The compiled facade installs into a projected Linux root, which takes the Linux host and the root identity. */
const nativeUpdateTest = testRequiring(missingFrom(needs.linux(), nodeUpdateMissing));

nativeUpdateTest(
  'actual compiled facade transfers signed packed bytes and installs only the declared projected Linux root',
  async () => {
    const node = await createUpdateNode('0.1.0'); // Synthetic previous generation; candidate bytes are real.
    const paths = hostAppsPlatformPaths({ targetRoot: node.targetRoot });
    const livePaths = hostAppsPlatformPaths({ targetRoot: '/' });
    const liveBefore = await Promise.all([
      observeOutside(() => readFile(livePaths.profileFile)),
      observeOutside(() => readlink(livePaths.executable)),
      observeOutside(() => readlink(path.join(livePaths.libraryRoot, 'current'))),
    ]);
    const offered = await offerPackedNodeUpdate(node);
    await writeConsumerOriginProfile({
      targetRoot: node.targetRoot,
      platform: 'linux',
      originRoot: path.join(node.root, 'replica'),
      publicKeyPath: node.publicKeyPath,
    });
    await writeFile(
      paths.profileFile,
      JSON.stringify(
        HostAppsProfileSchema.parse({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'fixture-native',
          environment: 'development',
          stateRoot: paths.stateRoot,
          surfaceUpdateSource: { kind: 'local', root: node.originRoot },
        }),
      ),
    );
    await writeFile(
      path.join(paths.stateRoot, 'catalog.json'),
      JSON.stringify({ schema: 'host-apps-catalog/v1', revision: 0, deployments: [] }),
    );
    const previewRoot = path.join(node.root, 'preview');
    await mkdir(previewRoot);
    const facade = path.join(previewRoot, 'devkit');
    await cachedBuildBinary({
      sourceRoot: path.resolve(import.meta.dir, '../src'),
    })(path.resolve(import.meta.dir, '../src/node/commands/multicall-cli.ts'), facade);
    const homeDirectory = path.join(node.root, 'home');
    await mkdir(homeDirectory);
    /* The update passes no registry on, so the node of a run with packages from a tree names it itself. */
    const registry = Bun.env[TREE_NPM_REGISTRY_ENVIRONMENT];
    if (registry !== undefined)
      await writeFile(path.join(homeDirectory, '.npmrc'), `registry=${registry}/\n`);
    const env = {
      ...nodeUpdateChildEnvironment({
        targetRoot: node.targetRoot,
        homeDirectory,
        runtime: process.execPath,
      }),
    };
    const fixture: { resident: Bun.Subprocess | null } = { resident: null };
    const controller = new AbortController();
    const logFile = Bun.file(path.join(node.root, 'candidate-resident.log'));
    const activateFixtureResident = async () => {
      const deadline = Date.now() + 180_000;
      while (!controller.signal.aborted && Date.now() < deadline) {
        const current = await readlink(path.join(paths.libraryRoot, 'current'));
        if (path.basename(current) === offered.version) {
          fixture.resident = spawnUnderTest([path.join(current, 'node-read-service')], {
            env: {
              ...env,
              DEVKIT_RESIDENT_READ_SOCKET: paths.residentReadSocket,
              DEVKIT_NODE_OBSERVATION_SOCKET: paths.nodeObservationSocket,
              DEVKIT_RUNTIME_OWNER_SOCKET: paths.runtimeOwnerSocket,
            },
            stdout: logFile,
            stderr: logFile,
          });
          return;
        }
        // sleeps: the poll interval of the resident activator that waits for the library switch.
        await Bun.sleep(10);
      }
      if (!controller.signal.aborted)
        throw new Error('fixture candidate did not switch before deadline');
    };
    const fixtureResident = activateFixtureResident();
    try {
      const applied = await runNativeCommand({
        executable: facade,
        args: ['update', '--runtime', process.execPath, '--json'],
        env,
        capture: true,
        maxOutputBytes: 1024 ** 2,
        timeoutMs: 240_000,
      });
      const result = NodeUpdateResultSchema.parse(
        JSON.parse(new TextDecoder().decode(applied.stdout)),
      );
      if (result.status !== 'updated')
        console.error(
          JSON.stringify(result),
          (await logFile.exists()) ? await logFile.text() : 'no resident started',
          await filedNodeUpdateFailures(paths.stateRoot),
        );
      expect(applied.exitCode).toBe(0);
      expect(result.status).toBe('updated');
      await fixtureResident;
      expect(result.observedVersion).toBe(offered.version);
      expect(result.selfVerification).toBe('verified');
      expect(result.proof?.resident).toBe('ready');
      expect(
        await verifyInstalledNodeSurface({
          paths,
          targetRoot: node.targetRoot,
          homeDirectory,
          version: offered.version,
        }),
      ).toMatchObject({ version: offered.version, resident: 'ready' });
      await expect(
        verifyInstalledNodeSurface({
          paths,
          targetRoot: node.targetRoot,
          homeDirectory,
          version: '999.0.0',
        }),
      ).rejects.toThrow('node-update-candidate-version-mismatch');
      const planeFile = path.join(paths.stateRoot, 'node-plane.json');
      const planeBytes = await readFile(planeFile);
      await writeFile(
        planeFile,
        JSON.stringify({
          ...JSON.parse(planeBytes.toString()),
          engineVersion: '999.0.0',
        }),
      );
      await expect(
        verifyInstalledNodeSurface({
          paths,
          targetRoot: node.targetRoot,
          homeDirectory,
          version: offered.version,
        }),
      ).rejects.toThrow('node-update-candidate-plane-mismatch');
      await writeFile(planeFile, planeBytes);
      expect(await readlink(path.join(paths.libraryRoot, 'current'))).toBe(
        path.join(paths.libraryRoot, offered.version),
      );
      const candidatePid = fixture.resident?.pid;
      expect(candidatePid).toBeDefined();
      if (candidatePid === undefined) throw new Error('fixture resident missing');
      expect(await readlink(`/proc/${candidatePid}/exe`)).toBe(
        path.join(paths.libraryRoot, offered.version, 'stitchdevkit-node'),
      );
      if (!fixture.resident) throw new Error('fixture resident missing');
      await stopProcessGroup(fixture.resident);
      await fixture.resident.exited;
      const staleResident = path.join(previewRoot, 'node-read-service');
      await symlink(facade, staleResident);
      const residentEnvironment = {
        ...env,
        DEVKIT_RESIDENT_READ_SOCKET: paths.residentReadSocket,
        DEVKIT_NODE_OBSERVATION_SOCKET: paths.nodeObservationSocket,
        DEVKIT_RUNTIME_OWNER_SOCKET: paths.runtimeOwnerSocket,
      };
      fixture.resident = spawnUnderTest([staleResident], {
        env: residentEnvironment,
        stdout: logFile,
        stderr: logFile,
      });
      await waitForResidentReader({
        socketPath: paths.residentReadSocket,
        pid: fixture.resident.pid,
      });
      await expect(
        verifyInstalledNodeSurface({
          paths,
          targetRoot: node.targetRoot,
          homeDirectory,
          version: offered.version,
        }),
      ).rejects.toThrow('node-update-resident-generation-mismatch');
      await stopProcessGroup(fixture.resident);
      await fixture.resident.exited;
      fixture.resident = spawnUnderTest(
        [path.join(paths.libraryRoot, offered.version, 'node-read-service')],
        { env: residentEnvironment, stdout: logFile, stderr: logFile },
      );
      await waitForResidentReader({
        socketPath: paths.residentReadSocket,
        pid: fixture.resident.pid,
      });
      expect(
        await Promise.all([
          observeOutside(() => readFile(livePaths.profileFile)),
          observeOutside(() => readlink(livePaths.executable)),
          observeOutside(() => readlink(path.join(livePaths.libraryRoot, 'current'))),
        ]),
      ).toEqual(liveBefore);
      expect(JSON.parse(offered.reviewEvidence).provenance).toBe('review-tree');
      const second = await runNativeCommand({
        executable: paths.nodeReleaseExecutables.devkit ?? facade,
        args: ['update', '--check', '--json'],
        env,
        capture: true,
        maxOutputBytes: 1024 ** 2,
        timeoutMs: 20_000,
      });
      expect(second.exitCode).toBe(0);
      expect(
        NodeUpdateResultSchema.parse(JSON.parse(new TextDecoder().decode(second.stdout)))
          .status,
      ).toBe('current');
      // Execute what the LaunchAgent's launcher runs, with the agent's PATH, through a noninteractive child.
      const bunRoot = path.join(homeDirectory, '.bun/bin');
      await mkdir(bunRoot, { recursive: true });
      await symlink(process.execPath, path.join(bunRoot, 'bun'));
      const [schedulerExecutable, ...schedulerArguments] =
        previousNodeUpdateLaunchArguments(paths.binRoot);
      if (!schedulerExecutable) throw new Error('Expected scheduler executable');
      const scheduled = () =>
        runNativeCommand({
          executable: schedulerExecutable,
          args: schedulerArguments,
          env: { ...env, ...nodeUpdateLaunchEnvironment(homeDirectory, paths.binRoot) },
          capture: true,
          timeoutMs: 20_000,
          maxOutputBytes: 1024 ** 2,
        });
      const current = await scheduled();
      const scheduledResult = NodeUpdateResultSchema.parse(
        JSON.parse(new TextDecoder().decode(current.stdout)),
      );
      expect(current.exitCode).toBe(0);
      expect(scheduledResult).toMatchObject({
        status: 'current',
        selfVerification: 'verified',
        observedVersion: offered.version,
      });
      await holdNodeSurface({
        stateRoot: paths.stateRoot,
        reason: 'fixture scheduled hold',
        version: offered.version,
      });
      const held = await scheduled();
      expect(held.exitCode).toBe(3);
      expect(
        NodeUpdateResultSchema.parse(JSON.parse(new TextDecoder().decode(held.stdout)))
          .status,
      ).toBe('held');
      await releaseNodeSurfaceHold(paths.stateRoot);
      await configureNodeUpdateSource({
        targetRoot: node.targetRoot,
        source: { kind: 'local', root: path.join(node.root, 'missing-source') },
      });
      const unavailable = await scheduled();
      expect(unavailable.exitCode).toBe(1);
      expect(
        NodeUpdateResultSchema.parse(
          JSON.parse(new TextDecoder().decode(unavailable.stdout)),
        ),
      ).toMatchObject({ status: 'unavailable', observedVersion: offered.version });
      expect(path.basename(await readlink(path.join(paths.libraryRoot, 'current')))).toBe(
        offered.version,
      );
    } finally {
      controller.abort();
      await fixtureResident;
      if (fixture.resident) {
        await stopProcessGroup(fixture.resident);
        await fixture.resident.exited;
      }
    }
  },
  300_000,
);

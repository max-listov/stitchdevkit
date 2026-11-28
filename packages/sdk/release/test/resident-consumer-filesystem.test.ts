import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  copyFile,
  readdir,
  readFile,
  readlink,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { generateReleaseOriginIdentity, isMissing, mkdirExactMode } from 'stitchdevkit';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NODE_OBSERVATION_SOCKET_ENV } from '../src/node/observation/policy.ts';
import { callResidentNodeRead } from '../src/node/resident/node-read-client.ts';
import { RESIDENT_READ_SOCKET_ENV } from '../src/runtime/owner/owner-policy.ts';
import { createConsumerIssuerTargetFixture } from './consumer-issuer-target-fixture.ts';
import { consumerUpdateIssuerFixture } from './consumer-update-issuer-fixture.ts';

const tempRoot = temporaryRoots();

const STATE_BASE = '/var/lib/stitchdevkit';
const STATE_PREFIX = 'filesystem-test-';

/**
 * What a run killed before its `finally` left behind.
 *
 * The probe's state has to live outside `/tmp` and `/home` (that is what it proves), so it is not
 * in the run's own scratch that a sweep gives back, and a gate killed mid-test left a directory
 * holding a private key there for good. A directory of this kind older than an hour belongs to no
 * run that is still going, and is removed before this one makes its own.
 */
async function removeAbandonedState(): Promise<void> {
  let names: string[];
  try {
    names = await readdir(STATE_BASE);
  } catch (error: unknown) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(STATE_PREFIX)) continue;
    const found = await stat(path.join(STATE_BASE, name)).catch(() => null);
    if (found && Date.now() - found.mtimeMs > 3_600_000)
      await rm(path.join(STATE_BASE, name), { recursive: true, force: true });
  }
}

testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    Bun.which('systemd-run') ? null : 'systemd-run on PATH',
  ),
)(
  'compiled issuer reads host temporary consumers and reconstructs only in its writable state',
  async () => {
    const host = await tempRoot('resident-host-view-');
    await removeAbandonedState();
    const stateBaseExisted = await stat(STATE_BASE).then(
      () => true,
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    );
    if (!stateBaseExisted)
      await mkdirExactMode(STATE_BASE, { mode: 0o755, recursive: false });
    const state = path.join(STATE_BASE, `${STATE_PREFIX}${randomUUID()}`);
    await mkdirExactMode(state, { mode: 0o700, recursive: false });
    try {
      const f = await consumerUpdateIssuerFixture();
      const profile = {
        ...f.input.profile,
        originRoot: path.join(state, 'origin'),
        privateKeyPath: path.join(state, 'private.pem'),
        publicKeyPath: path.join(state, 'public.pem'),
        stateRoot: path.join(state, 'issuer'),
      };
      await generateReleaseOriginIdentity(profile);
      await mkdirExactMode(profile.stateRoot, { mode: 0o700, recursive: false });
      const target = await createConsumerIssuerTargetFixture(profile, f.proof);
      const proof = structuredClone(f.proof);
      proof.lease.launch.suite.suiteDigest = target.suiteDigest;
      proof.lease.launch.updaterDigest = target.updaterDigest;
      proof.supportedMutatorRevision = target.updaterDigest;
      const inputFile = path.join(state, 'input.json');
      await writeFile(
        inputFile,
        JSON.stringify({
          profile,
          proof,
          publicKeyPem: await readFile(profile.publicKeyPath, 'utf8'),
        }),
      );
      const hostFile = path.join(host, 'consumer-canary');
      await writeFile(hostFile, 'visible host consumer');
      const { exitCode: code, stderr: error } = await runProcess(
        [
          process.execPath,
          'build',
          '--compile',
          '--bytecode',
          '--format=esm',
          path.join(import.meta.dir, 'fixtures/resident-consumer-filesystem.ts'),
          '--outfile',
          path.join(state, 'probe'),
        ],
        process.cwd(),
        { timeoutMs: 115_000 },
      );
      if (code !== 0) throw new Error(error);
      for (const privateTmp of [true, false]) {
        const unit = `devkit-filesystem-test-${randomUUID()}`;
        const { exitCode, stdout, stderr } = await runProcess(
          [
            'systemd-run',
            '--quiet',
            '--wait',
            '--pipe',
            '--collect',
            `--unit=${unit}`,
            '--property=NoNewPrivileges=true',
            `--property=PrivateTmp=${privateTmp}`,
            '--property=ProtectSystem=strict',
            '--property=ProtectHome=read-only',
            `--property=ReadWritePaths=${state}`,
            '--property=RuntimeMaxSec=30',
            path.join(state, 'probe'),
            hostFile,
            inputFile,
          ],
          process.cwd(),
          { exact: true },
        );
        if (privateTmp) {
          expect(exitCode).not.toBe(0);
          expect(stderr).toContain('ENOENT');
        } else {
          if (exitCode !== 0) throw new Error(stderr);
          expect(JSON.parse(stdout)).toEqual({
            hostBytes: 'visible host consumer',
            deniedWrite: true,
            target: 'verified',
          });
          expect(await readdir(profile.stateRoot)).toEqual([]);
        }
      }
      expect(await Bun.file(`${hostFile}.write`).exists()).toBeFalse();
      expect(await readFile(hostFile, 'utf8')).toBe('visible host consumer');

      // The real multicall compatibility check must exercise its compiled native graph.
      const candidate = path.join(state, 'node-read-service');
      const { exitCode: compiledCode, stderr: compiledError } = await runProcess(
        [
          process.execPath,
          'build',
          '--compile',
          '--bytecode',
          '--format=esm',
          Bun.resolveSync('../src/node/commands/multicall-cli.ts', import.meta.dir),
          '--outfile',
          candidate,
        ],
        process.cwd(),
        { timeoutMs: 115_000 },
      );
      if (compiledCode !== 0) throw new Error(compiledError);
      const catalog = path.join(state, 'catalog.json');
      await writeFile(
        catalog,
        JSON.stringify({ schema: 'host-apps-catalog/v1', revision: 0, deployments: [] }),
      );
      async function checkCandidate(
        executable: string,
        catalogFile: string,
        subset: string,
      ) {
        return await runProcess(
          [
            'systemd-run',
            '--quiet',
            '--wait',
            '--pipe',
            '--collect',
            `--unit=devkit-native-candidate-test-${randomUUID()}`,
            '--property=NoNewPrivileges=true',
            `--property=ProcSubset=${subset}`,
            '--property=RuntimeMaxSec=30',
            executable,
            '--check-catalog',
            catalogFile,
          ],
          process.cwd(),
        );
      }
      for (const subset of ['all', 'pid']) {
        const { exitCode, stderr } = await checkCandidate(candidate, catalog, subset);
        if (subset === 'all') {
          if (exitCode !== 0) throw new Error(stderr);
        } else {
          expect(exitCode).not.toBe(0);
          expect(stderr).toContain('node-native-process-proof-unavailable');
        }
      }
      expect(JSON.parse(await readFile(catalog, 'utf8')).revision).toBe(0);

      const targetRoot = path.join(host, 'node');
      const paths = hostAppsPlatformPaths({ targetRoot });
      const options = {
        packageRoot: devkitPackageRoot,
        targetRoot,
        nodeId: 'fixture',
        buildBinary: async (_entrypoint: string, destination: string) => {
          await copyFile(candidate, destination);
        },
      };
      const installed = await installHostApps(options);
      const current = path.join(paths.libraryRoot, 'current');
      const before = {
        current: await readlink(current),
        profile: await readFile(paths.profileFile),
        unit: await readFile(paths.readServiceUnit),
        executable: await readlink(paths.executable),
      };
      const live = spawnUnderTest([path.join(before.current, 'node-read-service')], {
        env: {
          ...Bun.env,
          [NODE_ROOT_ENVIRONMENT]: targetRoot,
          [RESIDENT_READ_SOCKET_ENV]: paths.residentReadSocket,
          [NODE_OBSERVATION_SOCKET_ENV]: path.join(host, 'observation.sock'),
        },
        stdout: 'ignore',
        stderr: 'pipe',
        timeout: 30_000,
      });
      const liveError = streamText(live.stderr);
      let managerCalls = 0;
      let switches = 0;
      const readLive = () =>
        callResidentNodeRead(
          {
            schema: 'resident-node-read-request/v1',
            requestId: randomUUID(),
            operation: 'catalog-reader-capability',
          },
          { socketPath: paths.residentReadSocket },
        );
      try {
        // The socket file appears at bind, before the resident listens: only an answered
        // read says it is live.
        await until(
          () =>
            readLive().then(
              (reply) => reply.status === 'ok',
              () => false,
            ),
          10_000,
          'the live resident answered a read',
        );
        await expect(
          installHostApps({
            ...options,
            activateSystemd: true,
            environment: 'next',
            onSwitch: () => {
              switches += 1;
            },
            verifyCatalog: async (executable, catalogFile) => {
              const check = await checkCandidate(executable, catalogFile, 'pid');
              expect(check.exitCode).not.toBe(0);
              expect(check.stderr).toContain('node-native-process-proof-unavailable');
              throw new Error('fixture-native-backend-unavailable');
            },
            systemd: {
              run: async () => {
                managerCalls += 1;
              },
              capture: async () => {
                managerCalls += 1;
                return { exitCode: 0, stdout: '', stderr: '' };
              },
            },
          }),
        ).rejects.toThrow('fixture-native-backend-unavailable');
        expect(switches).toBe(0);
        expect(managerCalls).toBe(0);
        expect(live.exitCode).toBeNull();
        expect((await readLive()).status).toBe('ok');
        expect(await readlink(current)).toBe(before.current);
        expect(await readlink(paths.executable)).toBe(before.executable);
        expect(await readFile(paths.profileFile)).toEqual(before.profile);
        expect(await readFile(paths.readServiceUnit)).toEqual(before.unit);
        expect(installed.version).toBe(path.basename(before.current));
      } finally {
        live.kill('SIGTERM');
        await live.exited;
        await stopProcessGroup(live);
        await liveError;
      }
      expect(live.exitCode, await liveError).toBe(0);
    } finally {
      await rm(state, { recursive: true, force: true });
      if (!stateBaseExisted) {
        await rmdir(STATE_BASE).catch((error: unknown) => {
          if (
            isMissing(error) ||
            (error instanceof Error &&
              'code' in error &&
              (error.code === 'ENOTEMPTY' || error.code === 'EEXIST'))
          )
            return;
          throw error;
        });
      }
    }
  },
  120_000,
);

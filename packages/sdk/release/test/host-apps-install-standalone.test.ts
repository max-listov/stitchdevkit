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
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NODE_COMMANDS } from '../src/node/commands/commands.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import type { NodeUpdateProof } from '../src/node/update/contract.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { runInstalledWorkloadGuard } from './fixtures/installed-workload-guard.ts';

/* Installed nodes keep service and supervisor sockets under these roots: each must fit 103 bytes. */
const tempRoot = temporaryRoots();

/*
 * The first install below deliberately omits `buildBinary` so the real compilation path itself
 * stays under test; the second install reuses the shared compiled binary cache.
 */
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

describe('host apps standalone command publication', () => {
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
    expect(receipt.updateScheduler).toEqual({
      manager: 'systemd',
      unit: receipt.updateTimer,
      status: 'projected',
      intervalSeconds: 900,
      nextRunAt: null,
      detail: 'Scheduler files are projected; native activation is not proved.',
    });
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

  test('activating Linux host-apps starts the update timer, refuses inactive timers, and stops newly started timers on rollback', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-timer-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const packageRoot = path.resolve(import.meta.dir, '../..');
    const stubBinary = async (_source: string, destination: string) => {
      await writeFileExactMode(destination, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    };
    const stubVerify = async (): Promise<NodeUpdateProof> => ({
      version: '0.0.0',
      planeVersion: '0.0.0',
      resident: 'ready',
      available: null,
      inventory: { outcome: 'ok', errors: 0 },
    });

    // 1. Fresh install with inactive timer refuses fail-closed and stops the timer on rollback.
    const failedCalls: string[] = [];
    await expect(
      installHostApps({
        packageRoot,
        platform: 'linux',
        targetRoot,
        nodeId: 'fixture',
        activateSystemd: true,
        buildBinary: stubBinary,
        verifyCatalog: async () => {},
        verifyResident: async () => {},
        verifyCandidate: stubVerify,
        systemd: {
          run: async (command) => {
            failedCalls.push(command.args.join(' '));
          },
          capture: async (command) => ({
            exitCode: 0,
            stdout: command.args.includes('stitchdevkit-apps-update.timer')
              ? 'ActiveState=inactive\n'
              : 'ActiveState=active\nMainPID=4242\n',
            stderr: '',
          }),
          readExecutable: async () =>
            path.join(
              await readlink(path.join(paths.libraryRoot, 'current')),
              'stitchdevkit-node',
            ),
          sleep: async () => {},
        },
      }),
    ).rejects.toThrow('node-update-timer-activation-failed');
    expect(failedCalls).toEqual([
      'daemon-reload',
      'restart stitchdevkit-node-read.service',
      'start stitchdevkit-apps-update.timer',
      'stop stitchdevkit-apps-update.timer',
      'daemon-reload',
      'stop stitchdevkit-node-read.service',
    ]);
    expect(await Bun.file(paths.updateTimer ?? '').exists()).toBe(false);

    // 2. Successful fresh install activates the timer and records updateScheduler.
    const activeCalls: string[] = [];
    const receipt = await installHostApps({
      packageRoot,
      platform: 'linux',
      targetRoot,
      nodeId: 'fixture',
      activateSystemd: true,
      buildBinary: stubBinary,
      verifyCatalog: async () => {},
      verifyResident: async () => {},
      verifyCandidate: stubVerify,
      systemd: {
        run: async (command) => {
          activeCalls.push(command.args.join(' '));
        },
        capture: async (command) => ({
          exitCode: 0,
          stdout: command.args.includes('stitchdevkit-apps-update.timer')
            ? 'ActiveState=active\nNextElapseUSecRealtime=Sun 2026-12-06 14:45:00 UTC\n'
            : 'ActiveState=active\nMainPID=4242\n',
          stderr: '',
        }),
        readExecutable: async () =>
          path.join(
            await readlink(path.join(paths.libraryRoot, 'current')),
            'stitchdevkit-node',
          ),
        sleep: async () => {},
      },
    });
    expect(activeCalls).toEqual([
      'daemon-reload',
      'restart stitchdevkit-node-read.service',
      'start stitchdevkit-apps-update.timer',
    ]);
    expect(receipt.updateScheduler).toEqual({
      manager: 'systemd',
      unit: paths.updateTimer ?? '',
      status: 'scheduled',
      intervalSeconds: 900,
      nextRunAt: '2026-12-06T14:45:00.000Z',
      detail: 'The systemd timer is enabled and active.',
    });

    // 3. Upgrade rollback preserves an already-installed timer instead of stopping it.
    const upgradeCalls: string[] = [];
    let upgradeRestarts = 0;
    let restored: Awaited<ReturnType<typeof startResidentNodeReadService>> | undefined;
    try {
      await expect(
        installHostApps({
          packageRoot,
          platform: 'linux',
          targetRoot,
          nodeId: 'fixture',
          activateSystemd: true,
          buildBinary: stubBinary,
          verifyCatalog: async () => {},
          verifyResident: async () => {},
          verifyCandidate: async () => {
            throw new Error('fixture-upgrade-proof-failed');
          },
          systemd: {
            run: async (command) => {
              upgradeCalls.push(command.args.join(' '));
              if (command.args[0] === 'restart') {
                upgradeRestarts += 1;
                if (upgradeRestarts === 2) {
                  restored = await startResidentNodeReadService({
                    profileFile: paths.profileFile,
                    socketPath: paths.residentReadSocket,
                  });
                }
              }
            },
            capture: async (command) => ({
              exitCode: 0,
              stdout: command.args.includes('--value')
                ? '4242\n'
                : 'ActiveState=active\nMainPID=4242\n',
              stderr: '',
            }),
            readExecutable: async () =>
              path.join(
                await readlink(path.join(paths.libraryRoot, 'current')),
                'stitchdevkit-node',
              ),
            sleep: async () => {},
          },
        }),
      ).rejects.toThrow('node-update-candidate-self-verification-failed');
      expect(upgradeRestarts).toBe(2);
      expect(upgradeCalls).not.toContain('stop stitchdevkit-apps-update.timer');
      expect(await Bun.file(paths.updateTimer ?? '').exists()).toBe(true);
    } finally {
      await restored?.close();
    }
  });
});

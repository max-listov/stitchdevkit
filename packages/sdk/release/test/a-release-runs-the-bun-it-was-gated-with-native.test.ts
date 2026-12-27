import { expect } from 'bun:test';
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { buildSliceName } from '../src/build/build-resource-host.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { parseProperties, scalarProperty } from '../src/foreign-text/systemctl.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { nodeRuntimesDirectory } from '../src/runtime/node-runtime-store.ts';
import { unitProperty } from './fixtures/real-systemd-release.ts';
import { unitOf } from './fixtures/real-systemd-release-run.ts';
import {
  expectServing,
  publish,
  release,
  releasePathHost,
} from './fixtures/release-path-host.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';

const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemctl'),
    needs.command('journalctl'),
  ),
);

const roots = temporaryRoots();

async function swapSymlink(linkPath: string, target: string): Promise<void> {
  const tempLink = `${linkPath}.next-${crypto.randomUUID().slice(0, 8)}`;
  await symlink(target, tempLink);
  await rename(tempLink, linkPath);
}

async function mainProcessExe(unit: string): Promise<string> {
  const pid = Number(await unitProperty(unit, 'MainPID'));
  expect(pid).toBeGreaterThan(0);
  return realpath(`/proc/${pid}/exe`);
}

async function expectUnitRunningWith(
  unit: string,
  expectedLauncher: string,
): Promise<void> {
  const shown = await runProcess(
    ['systemctl', 'show', '--property=ExecStart', '--property=MainPID', '--', unit],
    '/',
  );
  if (shown.exitCode !== 0)
    throw new Error(`systemctl show ${unit} failed: ${shown.stderr || shown.stdout}`);
  const properties = parseProperties(shown.stdout);
  expect(scalarProperty(properties, 'ExecStart') ?? '').toContain(expectedLauncher);
  const pid = Number(scalarProperty(properties, 'MainPID'));
  expect(pid).toBeGreaterThan(0);
  expect(await realpath(`/proc/${pid}/exe`)).toBe(expectedLauncher);
  /* The kernel names the process after its service and keeps 15 characters; its command line names the Bun. */
  const [comm, argv] = await Promise.all([
    readFile(`/proc/${pid}/comm`, 'utf8'),
    readFile(`/proc/${pid}/cmdline`, 'utf8'),
  ]);
  expect(comm.trim()).toBe(unit.replace(/\.service$/, '').slice(0, 15));
  expect(argv.split('\0')[0]).toBe(expectedLauncher);
}

async function createPeerDeploymentHoldingRuntime(input: {
  nodeStateRoot: string;
  peerRoot: string;
  launcher: string;
  launcherSha256: string;
}): Promise<{ releaseDir: string }> {
  const peerSha = 'd'.repeat(40);
  const releaseDir = path.join(input.peerRoot, 'releases', peerSha);
  await mkdir(releaseDir, { recursive: true });
  await writeFile(
    path.join(releaseDir, '.release.json'),
    JSON.stringify(
      {
        sha: peerSha,
        runtimeGenerations: {
          'peer-web': {
            boot: {
              interpreter: input.launcher,
              launcherSha256: input.launcherSha256,
            },
          },
        },
      },
      null,
      2,
    ),
  );
  await assignDeploymentRoot({
    stateRoot: input.nodeStateRoot,
    identity: {
      schemaVersion: 1,
      projectId: 'peer-app',
      deploymentId: 'primary',
      environment: 'production',
    },
    declaredRoot: input.peerRoot,
  });
  return { releaseDir };
}

nativeTest(
  'a release runs its gated Bun from the node store across host Bun upgrades, rollbacks, tampering refusal, and cross-deployment GC',
  async () => {
    const hostBinRoot = await roots('bun-161-host-bins-');
    const bun1Source = await realpath(process.execPath);
    const bun2Source = path.join(hostBinRoot, 'bun-second');
    const hostBunLink = path.join(hostBinRoot, 'bun');
    const [bun1Sha256, bun2Sha256, host] = await Promise.all([
      fileSha256(bun1Source),
      (async () => {
        await copyFile(bun1Source, bun2Source);
        await appendFile(bun2Source, Buffer.from('\0devkit-bun2-probe'));
        await chmod(bun2Source, 0o755);
        return fileSha256(bun2Source);
      })(),
      releasePathHost({ preset: true, nodeManagedLauncher: true }),
      symlink(bun1Source, hostBunLink),
    ]);
    expect(bun2Sha256).not.toBe(bun1Sha256);
    const unit = unitOf(host.config.probe);
    const runtimesDir = nodeRuntimesDirectory(host.config.nodeStateRoot);
    const bun1Id = `bun-${Bun.version}-${bun1Sha256.slice(0, 12)}`;
    const bun2Id = `bun-${Bun.version}-${bun2Sha256.slice(0, 12)}`;
    const bun1Installed = path.join(runtimesDir, bun1Id, 'bun');
    const bun2Installed = path.join(runtimesDir, bun2Id, 'bun');
    const catalogFile = path.join(host.config.nodeStateRoot, 'catalog.json');
    const doctorOptions: NonNullable<Parameters<typeof hostAppsDoctor>[1]> = {
      gitVersion: async () => 'git version 2.43.0',
      resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
      readMemoryPauses: async () => ({
        status: 'unmanaged',
        observedAt: '2026-12-09T00:00:00.000Z',
      }),
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      readUnitSecurity: async () => null,
    };

    await adoptProbeUnits([unit]);
    try {
      /* 1. Release 1 with host Bun 1 under strict umask 077 as non-root service `nobody`. */
      const first = await git(host.publisherRoot, 'rev-parse', 'HEAD');
      await release(host, '077', 'bootstrap', first, { bunExecutable: hostBunLink });
      await expectServing(host, first, 'first');

      const bun1Stat = await lstat(bun1Installed);
      expect(bun1Stat.mode & 0o777).toBe(0o755);
      expect(bun1Stat.uid).toBe(0);
      expect(bun1Stat.gid).toBe(0);
      await expectUnitRunningWith(unit, bun1Installed);

      const doctorAfterFirst = await hostAppsDoctor(
        createHostAppsOperator({ catalogFile }),
        doctorOptions,
      );
      expect(doctorAfterFirst.status).toBe('ok');
      expect(doctorAfterFirst.nodeRuntimes.status).toBe('ok');
      if (doctorAfterFirst.nodeRuntimes.status === 'ok') {
        expect(doctorAfterFirst.nodeRuntimes.runtimes.map((entry) => entry.id)).toEqual([
          bun1Id,
        ]);
        expect(doctorAfterFirst.nodeRuntimes.runtimes[0]?.heldBy[0]?.releaseSha).toBe(
          first,
        );
      }

      /* 2. Upgrade host Bun symlink to Bun 2: running release ExecStart and exe do NOT change, even after restart. */
      await swapSymlink(hostBunLink, bun2Source);
      await expectUnitRunningWith(unit, bun1Installed);
      const restarted = await runProcess(['systemctl', 'restart', '--', unit], '/');
      expect(restarted.exitCode).toBe(0);
      await expectServing(host, first, 'first');
      await expectUnitRunningWith(unit, bun1Installed);

      /* 3. Release v2 under Bun 2: ExecStart and exe switch to Bun 2; both Bun 1 & Bun 2 stay installed. */
      const second = await publish(host, 'second');
      await release(host, '077', 'update', second, { bunExecutable: hostBunLink });
      await expectServing(host, second, 'second');
      await expectUnitRunningWith(unit, bun2Installed);
      expect((await readdir(runtimesDir)).sort()).toEqual([bun1Id, bun2Id].sort());

      /* 4. Rollback to v1 while running under host Bun 2: restores Bun 1 in ExecStart and /proc/<pid>/exe. */
      await release(host, '077', 'rollback', first, {
        expectedCurrent: second,
        bunExecutable: hostBunLink,
      });
      await expectServing(host, first, 'first');
      await expectUnitRunningWith(unit, bun1Installed);

      /* 5. Negative control: tampering bun2 refuses rollback by name before touching the running unit, and degrades doctor. */
      const servingInvocation = await unitProperty(unit, 'InvocationID');
      const originalLastByte = Buffer.alloc(1);
      let lastOffset = 0;
      const tamper = await open(bun2Installed, 'r+');
      try {
        lastOffset = (await tamper.stat()).size - 1;
        await tamper.read(originalLastByte, 0, 1, lastOffset);
        const flipped = Buffer.from([(originalLastByte[0] ?? 0) ^ 0xff]);
        await tamper.write(flipped, 0, 1, lastOffset);
      } finally {
        await tamper.close();
      }
      try {
        const tamperFailure = await release(host, '077', 'rollback', second, {
          expectedCurrent: first,
          bunExecutable: hostBunLink,
        }).then(
          () => null,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
        expect(tamperFailure).toContain('runtime-generation-launcher-digest-mismatch');
        expect(await unitProperty(unit, 'InvocationID')).toBe(servingInvocation);
        expect(await mainProcessExe(unit)).toBe(bun1Installed);

        const doctorTampered = await hostAppsDoctor(
          createHostAppsOperator({ catalogFile }),
          doctorOptions,
        );
        expect(doctorTampered.status).toBe('degraded');
        if (doctorTampered.nodeRuntimes.status === 'ok') {
          expect(
            doctorTampered.nodeRuntimes.runtimes.find((entry) => entry.id === bun2Id)
              ?.integrity,
          ).toBe('digest-mismatch');
        }
      } finally {
        const restore = await open(bun2Installed, 'r+');
        try {
          await restore.write(originalLastByte, 0, 1, lastOffset);
        } finally {
          await restore.close();
        }
      }

      /* 6. Cross-deployment GC safety: restored bun2 rolls back cleanly, and peer holding bun1 keeps bun1 alive after app1 ages out v1. */
      const peerRoot = path.join(host.root, 'peer-app');
      const peer = await createPeerDeploymentHoldingRuntime({
        nodeStateRoot: host.config.nodeStateRoot,
        peerRoot,
        launcher: bun1Installed,
        launcherSha256: bun1Sha256,
      });
      await release(host, '077', 'rollback', second, {
        expectedCurrent: first,
        bunExecutable: hostBunLink,
      });
      await expectServing(host, second, 'second');
      await expectUnitRunningWith(unit, bun2Installed);
      const third = await publish(host, 'third');
      await release(host, '077', 'update', third, { bunExecutable: hostBunLink });
      await expectServing(host, third, 'third');
      expect((await readdir(runtimesDir)).sort()).toEqual([bun1Id, bun2Id].sort());

      /* 7. Once peer drops its retained release, cleanup deletes unused bun1 and keeps used bun2. */
      await rm(peer.releaseDir, { recursive: true, force: true });
      await release(host, '077', 'gc', third, { bunExecutable: hostBunLink });
      expect(await readdir(runtimesDir)).toEqual([bun2Id]);
      expect(await mainProcessExe(unit)).toBe(bun2Installed);

      const doctorFinal = await hostAppsDoctor(
        createHostAppsOperator({ catalogFile }),
        doctorOptions,
      );
      expect(doctorFinal.status).toBe('ok');
      if (doctorFinal.nodeRuntimes.status === 'ok') {
        expect(doctorFinal.nodeRuntimes.runtimes.map((entry) => entry.id)).toEqual([
          bun2Id,
        ]);
        expect(doctorFinal.nodeRuntimes.runtimes[0]?.integrity).toBe('verified');
      }
    } finally {
      await removeProbeUnits([unit]);
      await runProcess(
        ['systemctl', 'stop', '--', buildSliceName(host.config.nodeStateRoot)],
        '/',
      );
    }
  },
  900_000,
);

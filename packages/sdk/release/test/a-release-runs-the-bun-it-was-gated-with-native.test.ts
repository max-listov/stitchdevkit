import { expect } from 'bun:test';
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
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
    const bun1Sha256 = await fileSha256(bun1Source);
    const bun2Source = path.join(hostBinRoot, 'bun-second');
    await copyFile(bun1Source, bun2Source);
    await appendFile(bun2Source, Buffer.from('\0devkit-bun2-probe'));
    await chmod(bun2Source, 0o755);
    const bun2Sha256 = await fileSha256(bun2Source);
    expect(bun2Sha256).not.toBe(bun1Sha256);

    const hostBunLink = path.join(hostBinRoot, 'bun');
    await symlink(bun1Source, hostBunLink);

    const host = await releasePathHost({ preset: true, nodeManagedLauncher: true });
    const unit = unitOf(host.config.probe);
    const runtimesDir = nodeRuntimesDirectory(host.config.nodeStateRoot);
    const bun1Id = `bun-${Bun.version}-${bun1Sha256.slice(0, 12)}`;
    const bun2Id = `bun-${Bun.version}-${bun2Sha256.slice(0, 12)}`;
    const bun1Installed = path.join(runtimesDir, bun1Id, 'bun');
    const bun2Installed = path.join(runtimesDir, bun2Id, 'bun');
    const catalogFile = path.join(host.config.nodeStateRoot, 'catalog.json');
    const doctorOptions: NonNullable<Parameters<typeof hostAppsDoctor>[1]> = {
      gitVersion: async () => 'git version 2.43.0',
      measureOutsideQueue: async () => [],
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
      expect(await unitProperty(unit, 'ExecStart')).toContain(bun1Installed);
      expect(await mainProcessExe(unit)).toBe(bun1Installed);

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
      expect(await unitProperty(unit, 'ExecStart')).toContain(bun1Installed);
      expect(await mainProcessExe(unit)).toBe(bun1Installed);
      const restarted = await runProcess(['systemctl', 'restart', '--', unit], '/');
      expect(restarted.exitCode).toBe(0);
      await expectServing(host, first, 'first');
      expect(await unitProperty(unit, 'ExecStart')).toContain(bun1Installed);
      expect(await mainProcessExe(unit)).toBe(bun1Installed);

      /* 3. Release v2 under Bun 2: ExecStart and exe switch to Bun 2; both Bun 1 & Bun 2 stay installed. */
      const second = await publish(host, 'second');
      await release(host, '077', 'update', second, { bunExecutable: hostBunLink });
      await expectServing(host, second, 'second');
      expect(await unitProperty(unit, 'ExecStart')).toContain(bun2Installed);
      expect(await mainProcessExe(unit)).toBe(bun2Installed);
      expect((await readdir(runtimesDir)).sort()).toEqual([bun1Id, bun2Id].sort());

      /* 4. Rollback to v1 while running under host Bun 2: restores Bun 1 in ExecStart and /proc/<pid>/exe. */
      await release(host, '077', 'rollback', first, {
        expectedCurrent: second,
        bunExecutable: hostBunLink,
      });
      await expectServing(host, first, 'first');
      expect(await unitProperty(unit, 'ExecStart')).toContain(bun1Installed);
      expect(await mainProcessExe(unit)).toBe(bun1Installed);

      /* 5. Negative control: tampering bun2 refuses rollback by name before touching the running unit, and degrades doctor. */
      const servingInvocation = await unitProperty(unit, 'InvocationID');
      const originalBun2 = await readFile(bun2Installed);
      const tamperedBun2 = Buffer.from(originalBun2);
      tamperedBun2[tamperedBun2.length - 1] =
        (tamperedBun2[tamperedBun2.length - 1] ?? 0) ^ 0xff;
      await writeFileAtomic(bun2Installed, tamperedBun2, {
        mode: 0o755,
        durability: 'none',
      });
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
      await writeFileAtomic(bun2Installed, originalBun2, {
        mode: 0o755,
        durability: 'none',
      });
      await chmod(bun2Installed, 0o755);

      /* 6. Cross-deployment GC safety: peer deployment holding bun1 keeps bun1 alive after app1 ages out v1. */
      const peerRoot = path.join(host.root, 'peer-app');
      const peer = await createPeerDeploymentHoldingRuntime({
        nodeStateRoot: host.config.nodeStateRoot,
        peerRoot,
        launcher: bun1Installed,
        launcherSha256: bun1Sha256,
      });
      const third = await publish(host, 'third');
      await release(host, '077', 'update', third, { bunExecutable: hostBunLink });
      await expectServing(host, third, 'third');
      const fourth = await publish(host, 'fourth');
      await release(host, '077', 'update', fourth, { bunExecutable: hostBunLink });
      await expectServing(host, fourth, 'fourth');
      expect((await readdir(runtimesDir)).sort()).toEqual([bun1Id, bun2Id].sort());

      /* 7. Once peer drops its retained release, cleanup deletes unused bun1 and keeps used bun2. */
      await rm(peer.releaseDir, { recursive: true, force: true });
      const fifth = await publish(host, 'fifth');
      await release(host, '077', 'update', fifth, { bunExecutable: hostBunLink });
      await expectServing(host, fifth, 'fifth');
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

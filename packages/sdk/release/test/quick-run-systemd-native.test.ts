import { expect } from 'bun:test';
import {
  chmod,
  lstat,
  readdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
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
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { loadDevStandDeclaration } from '../src/dev-stand/discover.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { runQuickRunCli } from '../src/quick-run/cli.ts';
import { QuickRunRefusal, type QuickRunRefusalCode } from '../src/quick-run/contract.ts';
import { exportQuickRun } from '../src/quick-run/export.ts';
import {
  deleteQuickRun,
  restartQuickRun,
  startQuickRun,
  stopQuickRun,
} from '../src/quick-run/lifecycle.ts';
import { logsQuickRun } from '../src/quick-run/logs.ts';
import { listQuickRuns, statusQuickRun } from '../src/quick-run/observe.ts';
import { sliceCgroupPath } from '../src/run/envelope.ts';
import { PROBE_ACCOUNT, unitProperty } from './fixtures/real-systemd-release.ts';
import { freePort } from './fixtures/release-path-host.ts';

/*
 * Native end-to-end proof of declaration-free quick-run on the host's real systemd under the
 * non-root probe account (`nobody:nogroup`): start, journald logs, boot enablement, shared
 * host-apps snapshot visibility, restart + crash auto-recovery, export to a working `devkit.dev.ts`,
 * stop, delete, and fail-closed negative controls. Every probe unit uses the `devkit-probe-` prefix.
 */

const roots = temporaryRoots();
const WORKSPACE_ROOT = path.resolve(import.meta.dir, '../../../..');
const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemctl'),
    needs.command('journalctl'),
  ),
);

const BOT_SOURCE = `console.log(JSON.stringify({
  event: 'quick-run-started',
  uid: process.getuid(),
  pid: process.pid,
  tag: process.env.BOT_TAG ?? null,
  fromEnvFile: process.env.ENV_FILE_FLAG ?? null,
  port: process.env.PORT ?? null,
}));
setInterval(() => {}, 1 << 30);
`;

async function activeParents(slice: string): Promise<string[]> {
  const active: string[] = [];
  for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1)) {
    if ((await unitProperty(parent, 'ActiveState')) === 'active') active.push(parent);
  }
  return active;
}

nativeTest(
  'declaration-free quick-run completes full non-root systemd lifecycle, host-apps visibility, export roundtrip, and clean deletion',
  async () => {
    const dir = await roots.under('/run', 'devkit-probe-runtime-');
    await chmod(dir, 0o755);
    await writeFileExactMode(path.join(dir, 'bot.ts'), BOT_SOURCE, { mode: 0o644 });
    /* The file also names what the command names: `--env` and `--port` win over it, as on macOS. */
    await writeFileExactMode(
      path.join(dir, '.env'),
      'ENV_FILE_FLAG=from-env-file\nBOT_TAG=from-env-file\nPORT=1\n',
      { mode: 0o644 },
    );

    const tag = crypto.randomUUID().slice(0, 8);
    const probeName = `devkit-probe-qr-${tag}`;
    const quickUnit = `${probeName}.service`;
    const exportedSlice = `${probeName}.slice`;
    const exportedUnit = `${probeName}-app-dev.service`;
    const port = freePort();
    const bunPath = await realpath(process.execPath);

    const policyDir = await roots('qr-policy-');
    const stateRoot = await roots.under('/run', 'devkit-probe-runtime-');
    await chmod(stateRoot, 0o755);
    const driver = createDefaultDevStandHostDriver({
      systemdUnitDir: '/etc/systemd/system',
      policyDir,
      stateRoot,
    });
    const parentsBefore = await activeParents(exportedSlice);

    await adoptProbeUnits([quickUnit, exportedUnit, exportedSlice]);
    try {
      // 1. Start without any declaration file in `dir`
      const startOut: string[] = [];
      const startCode = await runQuickRunCli({
        cwd: dir,
        args: [
          'run',
          '--name',
          probeName,
          '--user',
          PROBE_ACCOUNT.user,
          '--group',
          PROBE_ACCOUNT.group,
          '--env',
          'BOT_TAG=quick-run-native',
          '--env-file',
          '.env',
          '--port',
          String(port),
          '--memory-mb',
          '256',
          '--cpu-percent',
          '50',
          '--bun-path',
          bunPath,
          '--json',
          './bot.ts',
        ],
        driver,
        write: (line) => startOut.push(line),
      });
      expect(startCode).toBe(0);
      const started = JSON.parse(startOut.join('\n'));
      expect(started.action).toBe('created');
      expect(started.process.unit).toBe(quickUnit);
      expect(started.process.enabledState).toBe('enabled');

      // 2. Verify live systemd properties, non-root execution, limits, isolation, and boot enablement
      await until(
        async () =>
          (await unitProperty(quickUnit, 'ActiveState')) === 'active' &&
          (await unitProperty(quickUnit, 'SubState')) === 'running',
        15_000,
        `${quickUnit} becomes active/running`,
      );
      expect(await unitProperty(quickUnit, 'User')).toBe(PROBE_ACCOUNT.user);
      expect(await unitProperty(quickUnit, 'Group')).toBe(PROBE_ACCOUNT.group);
      expect(await unitProperty(quickUnit, 'MemoryMax')).toBe(String(256 * 1_048_576));
      expect(await unitProperty(quickUnit, 'ProtectSystem')).toBe('strict');
      expect(await unitProperty(quickUnit, 'NoNewPrivileges')).toBe('yes');
      expect(await unitProperty(quickUnit, 'StandardOutput')).toBe('journal');

      const enabledCheck = await runProcess(
        ['systemctl', 'is-enabled', '--', quickUnit],
        '/',
      );
      expect(enabledCheck.exitCode).toBe(0);
      expect(enabledCheck.stdout.trim()).toBe('enabled');
      const wantsLink = await lstat(
        `/etc/systemd/system/multi-user.target.wants/${quickUnit}`,
      );
      expect(wantsLink.isSymbolicLink()).toBe(true);
      const multiUserDeps = await runProcess(
        ['systemctl', 'list-dependencies', '--plain', '--no-pager', 'multi-user.target'],
        '/',
      );
      expect(multiUserDeps.stdout).toContain(quickUnit);

      const firstPid = Number(await unitProperty(quickUnit, 'MainPID'));
      expect(firstPid).toBeGreaterThan(1);

      // 3. Read real journald logs produced by the non-root process
      let capturedLogs = '';
      await until(
        async () => {
          const read = await logsQuickRun({ name: probeName, lines: 50, driver });
          capturedLogs = read.output;
          return (
            capturedLogs.includes('"event":"quick-run-started"') &&
            capturedLogs.includes(`"pid":${firstPid}`)
          );
        },
        15_000,
        `${quickUnit} wrote startup JSON to journald`,
      );
      expect(capturedLogs).toContain(`"uid":${PROBE_ACCOUNT.uid}`);
      const search = (match: string) =>
        logsQuickRun({ name: probeName, lines: 50, match, driver });
      expect(await search('no line says this')).toMatchObject({
        exitCode: 0,
        output: '',
      });
      expect((await search('quick-run-started')).output).toContain('quick-run-started');
      expect(capturedLogs).toContain('"tag":"quick-run-native"');
      expect(capturedLogs).toContain('"fromEnvFile":"from-env-file"');
      expect(capturedLogs).toContain(`"port":"${port}"`);

      // 4. Verify `status`, `list`, AND shared `host-apps` inventory / `apps list` / `apps status`
      const status = await statusQuickRun({ name: probeName, driver });
      expect(status).toMatchObject({
        name: probeName,
        unit: quickUnit,
        activeState: 'active',
        subState: 'running',
        enabledState: 'enabled',
        mainPid: firstPid,
        port,
        memoryMb: 256,
        cpuPercent: 50,
      });
      const listed = await listQuickRuns({ driver });
      expect(listed.some((entry) => entry.name === probeName)).toBe(true);

      const catalogFile = path.join(stateRoot, 'catalog.json');
      await writeFile(
        catalogFile,
        JSON.stringify({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [],
        }),
      );
      const liveAppsDriver = createDefaultHostAppsDriver();
      const operator = withSystemdDevStandsObservation(
        createHostAppsOperator({ catalogFile, driver: liveAppsDriver }),
        {
          profileFile: path.join(policyDir, 'profile.json'),
          systemdUnitDir: '/etc/systemd/system',
          driver: liveAppsDriver,
        },
      );
      const snapshot = await operator.snapshot();
      expect(HostAppsSnapshotSchema.safeParse(snapshot).success).toBe(true);
      const snapshotRow = snapshot.rows.find((row) => row.unit === quickUnit);
      expect(snapshotRow).toBeDefined();
      expect(snapshotRow).toMatchObject({
        alias: probeName,
        process: probeName,
        management: 'ad-hoc',
        state: 'running',
        pid: firstPid,
        memoryLimitBytes: 256 * 1_048_576,
        contract: 'operator-v1',
        identity: {
          schemaVersion: 1,
          projectId: probeName,
          deploymentId: probeName,
          environment: 'local',
          targetId: probeName,
        },
      });

      let appsListJson = '';
      expect(
        await runHostAppsCli({
          args: ['list', '--json'],
          operator,
          write: (text) => {
            appsListJson += text;
          },
          stderr: () => {},
        }),
      ).toBe(0);
      expect(
        JSON.parse(appsListJson).rows.some(
          (row: { unit: string | null }) => row.unit === quickUnit,
        ),
      ).toBe(true);

      let appsStatusJson = '';
      expect(
        await runHostAppsCli({
          args: ['status', probeName, '--json'],
          operator,
          write: (text) => {
            appsStatusJson += text;
          },
          stderr: () => {},
        }),
      ).toBe(0);
      expect(JSON.parse(appsStatusJson).rows[0].unit).toBe(quickUnit);

      // 5. Restart, verify fresh PID + daemon-reload persistence + crash auto-recovery
      const restarted = await restartQuickRun({ name: probeName, driver });
      const secondPid = restarted.process.mainPid ?? 0;
      expect(secondPid).toBeGreaterThan(1);
      expect(secondPid).not.toBe(firstPid);

      expect((await runProcess(['systemctl', 'daemon-reload'], '/')).exitCode).toBe(0);
      expect(
        (
          await runProcess(['systemctl', 'is-enabled', '--', quickUnit], '/')
        ).stdout.trim(),
      ).toBe('enabled');
      expect(await unitProperty(quickUnit, 'ActiveState')).toBe('active');

      // Simulate unexpected process crash via SIGKILL and verify systemd brings it back
      process.kill(secondPid, 'SIGKILL');
      await until(
        async () => {
          const active = await unitProperty(quickUnit, 'ActiveState');
          const sub = await unitProperty(quickUnit, 'SubState');
          const pid = Number(await unitProperty(quickUnit, 'MainPID'));
          const restarts = Number(await unitProperty(quickUnit, 'NRestarts'));
          return (
            active === 'active' &&
            sub === 'running' &&
            pid > 1 &&
            pid !== secondPid &&
            restarts >= 1
          );
        },
        20_000,
        `${quickUnit} automatically restarted after SIGKILL`,
      );

      // 6. Export declaration and prove the unmodified exported devkit.dev.ts launches the same process
      const exportedPath = path.join(dir, 'devkit.dev.ts');
      const exported = await exportQuickRun({
        name: probeName,
        outPath: exportedPath,
        slice: exportedSlice,
        driver,
      });
      expect(exported.path).toBe(exportedPath);
      expect(await readFile(exportedPath, 'utf8')).toContain(
        "import { defineDevStand } from 'stitchdevkit/release/dev-stand';",
      );

      // Stop and delete the quick-run unit cleanly before raising the exported devkit.dev.ts
      const stopped = await stopQuickRun({ name: probeName, driver });
      expect(stopped.wasActive).toBe(true);
      expect(await unitProperty(quickUnit, 'ActiveState')).toBe('inactive');

      const deleted = await deleteQuickRun({ name: probeName, driver });
      expect(deleted.unit).toBe(quickUnit);
      expect(await readdir(path.join(stateRoot, 'quick-run-environment'))).toEqual([]);
      expect(await Bun.file(`/etc/systemd/system/${quickUnit}`).exists()).toBe(false);
      expect(
        await Bun.file(
          `/etc/systemd/system/multi-user.target.wants/${quickUnit}`,
        ).exists(),
      ).toBe(false);
      expect(
        (await runProcess(['systemctl', 'is-enabled', '--', quickUnit], '/')).exitCode,
      ).not.toBe(0);

      // Now bring up the exported devkit.dev.ts using `devkit dev` loader + `upDevStand`
      await symlink(
        path.join(WORKSPACE_ROOT, 'node_modules'),
        path.join(dir, 'node_modules'),
      );
      const loadedExport = await loadDevStandDeclaration({
        cwd: dir,
        bunPath,
        policyDir,
      });
      await upDevStand({
        declaration: loadedExport.declaration,
        repoRoot: loadedExport.projectRoot,
        driver,
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath,
      });
      await until(
        async () => {
          const out = await runProcess(
            ['journalctl', '--no-pager', '-u', exportedUnit, '-n', '30', '-o', 'cat'],
            '/',
          );
          return (
            out.stdout.includes('"event":"quick-run-started"') &&
            out.stdout.includes('"tag":"quick-run-native"') &&
            out.stdout.includes('"fromEnvFile":"from-env-file"') &&
            out.stdout.includes(`"port":"${port}"`)
          );
        },
        15_000,
        `exported ${exportedUnit} launched the exact same bot with identical env and port`,
      );
      expect(await unitProperty(exportedUnit, 'User')).toBe(PROBE_ACCOUNT.user);

      await removeDevStand({
        declaration: loadedExport.declaration,
        repoRoot: loadedExport.projectRoot,
        driver,
      });
    } finally {
      await removeProbeUnits([quickUnit, exportedUnit, exportedSlice]);
      for (const parent of sliceCgroupPath(exportedSlice)
        .split('/')
        .slice(0, -1)
        .reverse()) {
        if (parentsBefore.includes(parent)) continue;
        if ((await unitProperty(parent, 'SliceOf')) === '') {
          await runProcess(['systemctl', 'stop', '--', parent], '/');
        }
      }
    }
  },
  120_000,
);

nativeTest(
  'native negative controls refuse bad script, missing binary, reserved name, shell wrapper, and /tmp cwd without writing a unit',
  async () => {
    const dir = await roots.under('/run', 'devkit-probe-runtime-');
    await chmod(dir, 0o755);
    await writeFileExactMode(path.join(dir, 'bot.ts'), BOT_SOURCE, { mode: 0o644 });

    const tmpHiddenDir = await roots('devkit-probe-qr-hidden-');
    await chmod(tmpHiddenDir, 0o755);
    await writeFileExactMode(path.join(tmpHiddenDir, 'bot.ts'), BOT_SOURCE, {
      mode: 0o644,
    });

    const tag = crypto.randomUUID().slice(0, 8);
    const bunPath = await realpath(process.execPath);
    const driver = createDefaultDevStandHostDriver({
      systemdUnitDir: '/etc/systemd/system',
      policyDir: await roots('qr-neg-policy-'),
      stateRoot: await roots('qr-neg-state-'),
    });

    const cases: Array<{
      name: string;
      command: string[];
      cwd: string;
      expectedCode: QuickRunRefusalCode;
    }> = [
      {
        name: `devkit-probe-qr-missing-${tag}`,
        command: ['./does-not-exist.ts'],
        cwd: dir,
        expectedCode: 'quick-run-command-invalid',
      },
      {
        name: `devkit-probe-qr-nobin-${tag}`,
        command: [absentPath(dir, 'bin', 'worker')],
        cwd: dir,
        expectedCode: 'quick-run-executable-unsafe',
      },
      {
        name: `stitchdevkit-illegal-${tag}`,
        command: ['./bot.ts'],
        cwd: dir,
        expectedCode: 'quick-run-name-invalid',
      },
      {
        name: `devkit-probe-qr-shell-${tag}`,
        command: ['sh', '-c', 'sleep 60'],
        cwd: dir,
        expectedCode: 'quick-run-executable-unsafe',
      },
      {
        name: `devkit-probe-qr-tmp-${tag}`,
        command: ['./bot.ts'],
        cwd: tmpHiddenDir,
        expectedCode: 'quick-run-cwd-invalid',
      },
    ];

    for (const item of cases) {
      let caught: unknown;
      try {
        await startQuickRun({
          name: item.name,
          command: item.command,
          cwd: item.cwd,
          user: PROBE_ACCOUNT.user,
          group: PROBE_ACCOUNT.group,
          bunPath,
          driver,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(QuickRunRefusal);
      if (!(caught instanceof QuickRunRefusal)) {
        throw new Error(`expected QuickRunRefusal(${item.expectedCode})`);
      }
      expect(caught.code).toBe(item.expectedCode);
      expect(await Bun.file(`/etc/systemd/system/${item.name}.service`).exists()).toBe(
        false,
      );
    }
  },
  60_000,
);

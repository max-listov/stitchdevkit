import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import { DevStandDeclarationSchema } from '../src/dev-stand/contract.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import {
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { runQuickRunCli } from '../src/quick-run/cli.ts';
import {
  deriveQuickRunName,
  normalizeQuickRunCommand,
  QuickRunRefusal,
  type QuickRunRefusalCode,
} from '../src/quick-run/contract.ts';
import { exportQuickRun } from '../src/quick-run/export.ts';
import {
  deleteQuickRun,
  restartQuickRun,
  startQuickRun,
  stopQuickRun,
} from '../src/quick-run/lifecycle.ts';
import { logsQuickRun } from '../src/quick-run/logs.ts';
import { listQuickRuns, statusQuickRun } from '../src/quick-run/observe.ts';
import { parseQuickRunOwnership } from '../src/quick-run/ownership.ts';
import { renderQuickRunUnit } from '../src/quick-run/render.ts';
import {
  createMockHost,
  defaultSnapshot,
  okOutcome,
} from './fixtures/dev-stand-launcher-host.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

async function expectQuickRunRefusal(
  action: () => unknown | Promise<unknown>,
  expectedCode: QuickRunRefusalCode,
): Promise<QuickRunRefusal> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(QuickRunRefusal);
  if (!(caught instanceof QuickRunRefusal)) {
    throw new Error(`expected QuickRunRefusal(${expectedCode}), got ${String(caught)}`);
  }
  expect(caught.code).toBe(expectedCode);
  return caught;
}

describe('quick-run contract, deterministic naming, and pure rendering', () => {
  test('derives deterministic names from cwd and script/binary and refuses reserved names', () => {
    expect(
      deriveQuickRunName({
        cwd: '/srv/demo',
        command: normalizeQuickRunCommand(['./bot.ts']),
      }),
    ).toBe('demo-bot');
    expect(
      deriveQuickRunName({
        cwd: '/srv/my-bot',
        command: normalizeQuickRunCommand(['./index.ts']),
      }),
    ).toBe('my-bot');
    expect(
      deriveQuickRunName({
        cwd: '/srv/my-bot',
        command: normalizeQuickRunCommand(['bun', './my-bot.ts', '--poll']),
      }),
    ).toBe('my-bot');
    expect(
      deriveQuickRunName({
        cwd: '/tmp',
        command: normalizeQuickRunCommand(['./worker.ts']),
      }),
    ).toBe('worker');

    expect(() =>
      deriveQuickRunName({
        cwd: '/srv/stitchdevkit-core',
        command: normalizeQuickRunCommand(['./index.ts']),
      }),
    ).toThrow(QuickRunRefusal);
  });

  test('normalizes scripts, explicit bun commands, direct binaries, and rejects shells', () => {
    expect(normalizeQuickRunCommand(['./bot.ts', '--poll'])).toEqual({
      executable: 'bun',
      args: ['./bot.ts', '--poll'],
      inferredBunScript: true,
      scriptTarget: './bot.ts',
    });
    expect(normalizeQuickRunCommand(['bun', './bot.ts', '--once'])).toEqual({
      executable: 'bun',
      args: ['./bot.ts', '--once'],
      inferredBunScript: false,
      scriptTarget: './bot.ts',
    });
    expect(normalizeQuickRunCommand(['/usr/bin/python3', '-m', 'http.server'])).toEqual({
      executable: '/usr/bin/python3',
      args: ['-m', 'http.server'],
      inferredBunScript: false,
      scriptTarget: null,
    });

    for (const forbidden of [
      ['sh', '-c', 'echo hi'],
      ['/bin/bash', './run.sh'],
      ['env', 'bun'],
    ]) {
      expect(() => normalizeQuickRunCommand(forbidden)).toThrow(QuickRunRefusal);
    }
  });

  test('renders an isolated systemd unit with [X-StitchDevKit-QuickRun] ownership that round-trips cleanly', () => {
    const rendered = renderQuickRunUnit({
      name: 'demo-bot',
      cwd: '/srv/demo',
      declaredExecutable: 'bun',
      resolvedExecutable: '/usr/local/bin/bun',
      args: ['./bot.ts', '--poll'],
      user: 'devuser',
      group: 'devgroup',
      env: { LOG_LEVEL: 'info' },
      envFile: '/srv/demo/.env',
      environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
      port: 4010,
      memoryMb: 512,
      cpuPercent: 100,
      restart: 'on-failure',
    });

    expect(rendered.unit).toBe('demo-bot.service');
    expect(rendered.contents).toContain('Type=simple');
    expect(rendered.contents).toContain('User=devuser');
    expect(rendered.contents).toContain('Group=devgroup');
    expect(rendered.contents).toContain('WorkingDirectory=/srv/demo');
    const { environmentFile } = rendered;
    if (environmentFile === null) throw new Error('named values got no file');
    expect(environmentFile.contents).toContain('PORT="4010"');
    expect(environmentFile.contents).toContain('LOG_LEVEL="info"');
    /* systemd takes the last file that names a value, and any file over `Environment=`. */
    expect(rendered.contents).toContain(
      `EnvironmentFile=/srv/demo/.env\nEnvironmentFile=${environmentFile.path}\n`,
    );
    expect(rendered.contents).not.toContain('Environment="PORT=');
    expect(rendered.contents).toContain('Restart=on-failure');
    expect(rendered.contents).toContain('RestartSteps=5');
    expect(rendered.contents).toContain('RestartMaxDelaySec=60000ms');
    expect(rendered.contents).toContain('MemoryMax=512M');
    expect(rendered.contents).toContain('CPUQuota=100%');
    expect(rendered.contents).toContain('NoNewPrivileges=true');
    expect(rendered.contents).toContain('PrivateTmp=true');
    expect(rendered.contents).toContain('ProtectSystem=strict');
    expect(rendered.contents).toContain('ReadWritePaths=/srv/demo');
    expect(rendered.contents).toContain('StandardOutput=journal');
    expect(rendered.contents).toContain('StandardError=journal');
    expect(rendered.contents).toContain('WantedBy=multi-user.target');
    expect(rendered.contents).toContain('[X-StitchDevKit-QuickRun]');

    const parsed = parseQuickRunOwnership(rendered.contents);
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      name: 'demo-bot',
      cwd: '/srv/demo',
      executable: 'bun',
      args: ['./bot.ts', '--poll'],
      env: { LOG_LEVEL: 'info', PORT: '4010' },
      envFile: '/srv/demo/.env',
      port: 4010,
      memoryMb: 512,
      cpuPercent: 100,
      restart: 'on-failure',
    });

    expect(parseQuickRunOwnership('[Unit]\nDescription=foreign\n')).toBeNull();
    expect(
      parseQuickRunOwnership(
        `${rendered.contents}[X-StitchDevKit-QuickRun]\nName="dup"\n`,
      ),
    ).toBeNull();
  });
});

describe('quick-run lifecycle, node defaults, CLI dispatch, export, and host-apps discovery', () => {
  async function createQuickRunMockHost() {
    const enabledUnits = new Set<string>();
    const host = await createMockHost();
    const projectDir = await tempRoot.shortRoot('quick-run-cwd-');
    await chmod(projectDir, 0o755);
    host.repoRoot = projectDir;
    const baseRunSystemctl = host.driver.runSystemctl;
    host.driver.runSystemctl = async (args, options) => {
      const action = args[0];
      const sep = args.indexOf('--');
      const targets = sep >= 0 ? args.slice(sep + 1) : [];
      if (action === 'enable') {
        for (const unit of targets) {
          enabledUnits.add(unit);
          if (args.includes('--now')) {
            host.snapshots.set(
              unit,
              defaultSnapshot(unit, {
                loadState: 'loaded',
                activeState: 'active',
                subState: 'running',
                mainPid: 4201,
                memoryCurrentBytes: 64 * 1024 * 1024,
              }),
            );
          }
        }
        host.systemctlCalls.push({ args: [...args], timeoutMs: options?.timeoutMs });
        return okOutcome();
      }
      if (action === 'disable') {
        for (const unit of targets) enabledUnits.delete(unit);
        host.systemctlCalls.push({ args: [...args], timeoutMs: options?.timeoutMs });
        return okOutcome();
      }
      if (action === 'is-enabled') {
        const unit = targets[0] ?? '';
        host.systemctlCalls.push({ args: [...args], timeoutMs: options?.timeoutMs });
        return enabledUnits.has(unit)
          ? okOutcome('enabled\n')
          : {
              ...okOutcome('disabled\n'),
              exitCode: 1,
            };
      }
      if (action === 'restart') {
        for (const unit of targets) {
          host.snapshots.set(
            unit,
            defaultSnapshot(unit, {
              loadState: 'loaded',
              activeState: 'active',
              subState: 'running',
              mainPid: 4202,
              memoryCurrentBytes: 72 * 1024 * 1024,
            }),
          );
        }
        host.systemctlCalls.push({ args: [...args], timeoutMs: options?.timeoutMs });
        return okOutcome();
      }
      return await baseRunSystemctl(args, options);
    };
    return { host, enabledUnits };
  }

  test('runs full declaration-free lifecycle with node-profile defaults, export, and devkit-dev/devkit process CLIs', async () => {
    const { host, enabledUnits } = await createQuickRunMockHost();
    const botFile = path.join(host.repoRoot, 'bot.ts');
    const envFile = path.join(host.repoRoot, '.env');
    await writeFile(botFile, 'console.log("bot");\n');
    await chmod(botFile, 0o644);
    await writeFile(envFile, 'SECRET_KEY=demo\n');
    await chmod(envFile, 0o644);

    await writeNodeSettings(host.policyDir, {
      'apps-root': '/srv',
      'env-root': '/etc',
      'app-account': { user: 'devuser', group: 'devgroup' },
      'app-budget': { memoryMb: 384, cpuPercent: 75 },
    });

    // Start via `devkit process run` with NO devkit.dev.ts in the project
    const runOut: string[] = [];
    const runCode = await runQuickRunCli({
      cwd: host.repoRoot,
      args: [
        'run',
        '--name',
        'demo-bot',
        '--env',
        'MODE=polling',
        '--env-file',
        '.env',
        '--port',
        '4010',
        '--json',
        './bot.ts',
        '--verbose',
      ],
      driver: host.driver,
      write: (line) => runOut.push(line),
    });
    expect(runCode).toBe(0);
    const started = JSON.parse(runOut.join('\n'));
    expect(started.action).toBe('created');
    expect(started.user).toBe('devuser');
    expect(started.group).toBe('devgroup');
    expect(started.process).toMatchObject({
      name: 'demo-bot',
      unit: 'demo-bot.service',
      memoryMb: 384,
      cpuPercent: 75,
      port: 4010,
      activeState: 'active',
      subState: 'running',
      enabledState: 'enabled',
      mainPid: 4201,
    });
    expect(enabledUnits.has('demo-bot.service')).toBe(true);
    expect(
      host.systemctlCalls.some(
        (call) =>
          call.args[0] === 'enable' &&
          call.args.includes('--now') &&
          call.args.includes('demo-bot.service'),
      ),
    ).toBe(true);

    // List and status work without any declaration file
    const listed = await listQuickRuns({ driver: host.driver });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.name).toBe('demo-bot');

    const statusOut: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.repoRoot,
        args: ['status', 'demo-bot', '--json'],
        driver: host.driver,
        write: (line) => statusOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(statusOut.join('\n')).enabledState).toBe('enabled');

    // `devkit dev quick` and `devkit dev list` no longer shadow `devkit process`
    await expect(
      runDevkitDev({
        cwd: host.repoRoot,
        args: ['quick', 'list'],
        driver: host.driver,
        write: () => {},
      }),
    ).rejects.toThrow(/unknown command: quick/);

    // Logs (capture & follow)
    const logs = await logsQuickRun({ name: 'demo-bot', lines: 25, driver: host.driver });
    expect(logs.output).toContain('line-1');
    expect(host.journalCaptureCalls.at(-1)).toEqual([
      '-n',
      '25',
      '-u',
      'demo-bot.service',
    ]);

    const follow = await logsQuickRun({
      name: 'demo-bot',
      lines: 10,
      follow: true,
      driver: host.driver,
    });
    expect(follow.followed).toBe(true);
    expect(host.journalFollowCalls.at(-1)).toEqual([
      '-n',
      '10',
      '-f',
      '-u',
      'demo-bot.service',
    ]);

    // Restart
    const restarted = await restartQuickRun({ name: 'demo-bot', driver: host.driver });
    expect(restarted.process.mainPid).toBe(4202);

    // Export declaration and verify schema + overwrite guard
    const exportPath = path.join(host.repoRoot, 'devkit.dev.ts');
    const exported = await exportQuickRun({
      name: 'demo-bot',
      outPath: exportPath,
      driver: host.driver,
    });
    expect(exported.path).toBe(exportPath);
    expect(exported.contents).toContain(
      "import { defineDevStand } from 'stitchdevkit/release/dev-stand';",
    );
    expect(exported.contents).toContain('"./bot.ts","--verbose"');
    expect(DevStandDeclarationSchema.safeParse(exported.declaration).success).toBe(true);
    expect(exported.declaration.envFile).toBe('.env');
    expect(exported.declaration.roles[0]?.environment).toEqual({
      MODE: 'polling',
      PORT: '4010',
    });

    await expectQuickRunRefusal(
      () =>
        exportQuickRun({ name: 'demo-bot', outPath: exportPath, driver: host.driver }),
      'quick-run-export-refused',
    );
    const overwritten = await exportQuickRun({
      name: 'demo-bot',
      outPath: exportPath,
      force: true,
      driver: host.driver,
    });
    expect(overwritten.path).toBe(exportPath);

    // Stop keeps unit file on disk
    const stopped = await stopQuickRun({ name: 'demo-bot', driver: host.driver });
    expect(stopped.wasActive).toBe(true);
    expect(stopped.process.activeState).toBe('inactive');
    expect(await Bun.file(path.join(host.unitDir, 'demo-bot.service')).exists()).toBe(
      true,
    );

    // Delete disables, unlinks, reloads, and status now reports not-found
    const deleted = await deleteQuickRun({ name: 'demo-bot', driver: host.driver });
    expect(deleted.unit).toBe('demo-bot.service');
    expect(enabledUnits.has('demo-bot.service')).toBe(false);
    expect(await Bun.file(path.join(host.unitDir, 'demo-bot.service')).exists()).toBe(
      false,
    );
    await expectQuickRunRefusal(
      () => statusQuickRun({ name: 'demo-bot', driver: host.driver }),
      'quick-run-not-found',
    );

    // Verify `devkit process --help` and `devkit --help` surface the production entrypoint cleanly
    let devkitHelp = '';
    expect(
      await runDevkitCli({
        args: ['--help'],
        stdout: (text) => {
          devkitHelp += text;
        },
        stderr: () => {},
      }),
    ).toBe(0);
    expect(devkitHelp).toContain('process');

    let processHelp = '';
    expect(
      await runDevkitCli({
        args: ['process', '--help'],
        stdout: (text) => {
          processHelp += text;
        },
        stderr: () => {},
      }),
    ).toBe(0);
    expect(processHelp).toContain(
      'Usage: devkit process <run|start|update|list|status|logs|restart|stop|delete|export>',
    );
  });

  test('projects quick-run units into HostAppsSnapshot and apps list/status contract', async () => {
    const { host } = await createQuickRunMockHost();
    const botFile = path.join(host.repoRoot, 'worker.ts');
    await writeFile(botFile, 'setInterval(() => {}, 1000);\n');
    await chmod(botFile, 0o644);

    await startQuickRun({
      name: 'demo-worker',
      command: ['./worker.ts'],
      cwd: host.repoRoot,
      user: 'devuser',
      group: 'devgroup',
      memoryMb: 256,
      cpuPercent: 50,
      driver: host.driver,
    });

    const observation: HostAppsSystemdObservation = {
      unit: 'demo-worker.service',
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      result: 'success',
      pid: 4201,
      invocationId: '0123456789abcdef0123456789abcdef',
      restarts: 0,
      activeEnterTimestampMonotonic: 100_000_000,
      cpuUsageNSec: 250_000_000n,
      memoryCurrentBytes: 40 * 1024 * 1024,
      memoryPeakBytes: 48 * 1024 * 1024,
      memoryHighBytes: null,
      memoryLimitBytes: 256 * 1024 * 1024,
      memorySwapLimitBytes: 0,
      cpuQuotaPercent: 50,
      tasksCurrent: 4,
      tasksMax: 128,
      oomPolicy: 'stop',
      killMode: 'control-group',
      restart: 'on-failure',
      workingDirectory: host.repoRoot,
      restartDelayMs: 2_000,
      startLimitIntervalMs: 10_000,
      startLimitBurst: 5,
    };

    const fakeAppsDriver: HostAppsDriver = {
      async observe(unit) {
        if (unit === 'demo-worker.service') return observation;
        throw new Error(`unexpected unit: ${unit}`);
      },
      async observeMany(units) {
        const result = new Map<string, HostAppsSystemdObservation>();
        for (const unit of units) {
          if (unit === 'demo-worker.service') result.set(unit, observation);
        }
        return result;
      },
      async restart() {},
      async journal() {
        return { status: 'ok', lines: [], cursor: '' };
      },
      async proveBoot() {
        return true;
      },
      async start() {},
      async probe() {
        return true;
      },
    };

    const catalogFile = path.join(host.stateRoot, 'catalog.json');
    await writeFile(
      catalogFile,
      JSON.stringify({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [],
      }),
    );

    const baseOperator = createHostAppsOperator({
      catalogFile,
      driver: fakeAppsDriver,
      now: () => new Date('2026-12-09T10:00:00.000Z'),
      readUptimeSeconds: async () => 200,
    });
    const operator = withSystemdDevStandsObservation(baseOperator, {
      profileFile: path.join(host.policyDir, 'profile.json'),
      systemdUnitDir: host.unitDir,
      driver: fakeAppsDriver,
      now: () => new Date('2026-12-09T10:00:00.000Z'),
      readUptimeSeconds: async () => 200,
    });

    const snapshot: HostAppsSnapshot = await operator.snapshot();
    expect(HostAppsSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]).toMatchObject({
      alias: 'demo-worker',
      process: 'demo-worker',
      management: 'ad-hoc',
      unit: 'demo-worker.service',
      state: 'running',
      pid: 4201,
      memoryLimitBytes: 256 * 1024 * 1024,
      contract: 'operator-v1',
      identity: {
        schemaVersion: 1,
        projectId: 'demo-worker',
        deploymentId: 'demo-worker',
        environment: 'local',
        targetId: 'demo-worker',
      },
    });

    // Verify `apps list --json` and `apps status demo-worker --json` match the same row
    let listOut = '';
    expect(
      await runHostAppsCli({
        args: ['list', '--json'],
        operator,
        write: (text) => {
          listOut += text;
        },
        stderr: () => {},
      }),
    ).toBe(0);
    expect(JSON.parse(listOut).rows[0].unit).toBe('demo-worker.service');

    let statusOut = '';
    expect(
      await runHostAppsCli({
        args: ['status', 'demo-worker', '--json'],
        operator,
        write: (text) => {
          statusOut += text;
        },
        stderr: () => {},
      }),
    ).toBe(0);
    expect(JSON.parse(statusOut).rows[0].selector).toBe(
      'demo-worker/demo-worker/local/demo-worker',
    );
  });

  test('refuses invalid paths, missing scripts/executables, reserved names, foreign units, symlinks, and root by default', async () => {
    const { host } = await createQuickRunMockHost();
    const botFile = path.join(host.repoRoot, 'bot.ts');
    await writeFile(botFile, 'console.log("ok");\n');
    await chmod(botFile, 0o644);

    // Missing script
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'missing-script',
          command: ['./does-not-exist.ts'],
          cwd: host.repoRoot,
          user: 'devuser',
          driver: host.driver,
        }),
      'quick-run-command-invalid',
    );
    expect(
      await Bun.file(path.join(host.unitDir, 'missing-script.service')).exists(),
    ).toBe(false);

    // Missing executable
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'missing-bin',
          command: [absentPath(host.repoRoot, 'bin', 'worker')],
          cwd: host.repoRoot,
          user: 'devuser',
          driver: host.driver,
        }),
      'quick-run-executable-unsafe',
    );

    // Reserved infrastructure name
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'stitchdevkit-evil',
          command: ['./bot.ts'],
          cwd: host.repoRoot,
          user: 'devuser',
          driver: host.driver,
        }),
      'quick-run-name-invalid',
    );

    // Symlinked env-file refused
    const realSecret = path.join(await tempRoot('qr-secret-'), 'secret.env');
    await writeFile(realSecret, 'A=1\n');
    const linkEnv = path.join(host.repoRoot, 'link.env');
    await symlink(realSecret, linkEnv);
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'bad-env',
          command: ['./bot.ts'],
          cwd: host.repoRoot,
          envFile: 'link.env',
          user: 'devuser',
          driver: host.driver,
        }),
      'quick-run-env-file-unsafe',
    );

    // Foreign unit in systemdUnitDir refuses overwrite and delete
    await writeFile(
      path.join(host.unitDir, 'foreign.service'),
      '[Unit]\nDescription=Not managed\n[Service]\nExecStart=/usr/bin/true\n',
    );
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'foreign',
          command: ['./bot.ts'],
          cwd: host.repoRoot,
          user: 'devuser',
          driver: host.driver,
        }),
      'quick-run-ownership-refused',
    );
    await expectQuickRunRefusal(
      () => deleteQuickRun({ name: 'foreign', driver: host.driver }),
      'quick-run-ownership-refused',
    );

    // Vendor unit shadowing refused
    await writeFile(
      path.join(host.vendorDir, 'vendor-svc.service'),
      '[Unit]\nDescription=Vendor\n',
    );
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'vendor-svc',
          command: ['./bot.ts'],
          cwd: host.repoRoot,
          user: 'devuser',
          driver: host.driver,
        }),
      'quick-run-unit-shadows-host-unit',
    );

    // Root-owned cwd without --user or --allow-root refused
    host.driver.repoOwnerUid = async () => 0;
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'root-refused',
          command: ['./bot.ts'],
          cwd: host.repoRoot,
          driver: host.driver,
        }),
      'quick-run-root-user-refused',
    );

    // Untraversable parent directory (mode 0700 owned by another user) refused before writing any unit
    const privateParent = await tempRoot.shortRoot('quick-run-private-');
    await chmod(privateParent, 0o700);
    const hiddenSubdir = path.join(privateParent, 'sub');
    await mkdir(hiddenSubdir, { recursive: true });
    await writeFile(path.join(hiddenSubdir, 'bot.ts'), 'console.log("hidden");\n');
    await chmod(path.join(hiddenSubdir, 'bot.ts'), 0o644);
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'untraversable-cwd',
          command: ['./bot.ts'],
          cwd: hiddenSubdir,
          user: 'otheruser',
          driver: host.driver,
        }),
      'quick-run-cwd-invalid',
    );
    expect(
      await Bun.file(path.join(host.unitDir, 'untraversable-cwd.service')).exists(),
    ).toBe(false);

    // Invalid CLI flags refused cleanly
    await expectQuickRunRefusal(
      () =>
        runQuickRunCli({
          cwd: host.repoRoot,
          args: ['run', '--port', '99999', './bot.ts'],
          driver: host.driver,
        }),
      'quick-run-args-invalid',
    );
    for (const invalidTimeout of ['0', '500', '600001', 'abc']) {
      await expectQuickRunRefusal(
        () =>
          runQuickRunCli({
            cwd: host.repoRoot,
            args: ['run', '--stop-timeout-ms', invalidTimeout, './bot.ts'],
            driver: host.driver,
          }),
        'quick-run-args-invalid',
      );
    }
  });

  test('the values of --env lie in a file of their own beside --env-file, through update and delete', async () => {
    const { host } = await createQuickRunMockHost();
    await writeFileExactMode(path.join(host.repoRoot, 'bot.ts'), 'void 0;\n', {
      mode: 0o644,
    });
    await writeFileExactMode(path.join(host.repoRoot, '.env'), 'MODE=file\n', {
      mode: 0o644,
    });
    const run = async (...args: string[]) =>
      expect(
        await runQuickRunCli({
          cwd: host.repoRoot,
          args,
          driver: host.driver,
          write: () => {},
        }),
      ).toBe(0);
    const unitPath = path.join(host.unitDir, 'mode-bot.service');
    const place = path.join(host.stateRoot, 'quick-run-environment/mode-bot');
    const values = async () =>
      Promise.all(
        (await readdir(place)).map((name) => readFile(path.join(place, name), 'utf8')),
      );
    const start = ['run', '--name', 'mode-bot', '--user', 'devuser'];
    await run(...start, '--env', 'MODE=named', '--env-file', '.env', './bot.ts');
    expect(await values()).toEqual(['MODE="named"\n']);

    /* A unit an earlier version wrote names the values in `Environment=`; an update moves them. */
    const [name] = await readdir(place);
    const current = await readFile(unitPath, 'utf8');
    const earlier = current
      .replace(`EnvironmentFile=${path.join(place, name ?? '')}\n`, '')
      .replace('Environment="PATH=', 'Environment="MODE=named"\nEnvironment="PATH=')
      .replace(/Digest=.*\n$/u, '');
    await writeFile(unitPath, `${earlier}Digest=${sha256Hex(earlier)}\n`);
    await rm(place, { recursive: true });
    await run('update', 'mode-bot', '--memory-mb', '300');
    expect(await values()).toEqual(['MODE="named"\n']);

    await run('update', 'mode-bot', '--env', 'MODE=changed');
    expect(await values()).toEqual(['MODE="changed"\n']);
    /* Without a file of the project nothing could win over the unit, so it names them itself. */
    await run('update', 'mode-bot', '--clear-env-file');
    expect(await values()).toEqual([]);
    expect(await readFile(unitPath, 'utf8')).toContain('Environment="MODE=changed"');
    await run('delete', 'mode-bot');
    expect(await readdir(path.dirname(place))).toEqual([]);
  });

  test('supports --stop-timeout-ms on Linux systemd, displays it in status, preserves it in export, and reads legacy units without StopTimeoutMs', async () => {
    const { host } = await createQuickRunMockHost();
    const botFile = path.join(host.repoRoot, 'drain-bot.ts');
    await writeFile(botFile, 'console.log("drain");\n');
    await chmod(botFile, 0o644);

    const runLines: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.repoRoot,
        args: [
          'run',
          '--name',
          'drain-bot',
          '--stop-timeout-ms',
          '30000',
          '--user',
          'devuser',
          './drain-bot.ts',
        ],
        driver: host.driver,
        write: (line) => runLines.push(line),
      }),
    ).toBe(0);
    expect(runLines.join('\n')).toContain('stop=30000ms');

    const unitPath = path.join(host.unitDir, 'drain-bot.service');
    const unitContents = await Bun.file(unitPath).text();
    expect(unitContents).toContain('TimeoutStopSec=30000ms');
    expect(unitContents).toContain('StopTimeoutMs=30000');
    expect(parseQuickRunOwnership(unitContents)?.stopTimeoutMs).toBe(30_000);

    const statusText: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.repoRoot,
        args: ['status', 'drain-bot'],
        driver: host.driver,
        write: (line) => statusText.push(line),
      }),
    ).toBe(0);
    expect(statusText.join('\n')).toContain('stop=30000ms');

    const statusJson: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.repoRoot,
        args: ['status', 'drain-bot', '--json'],
        driver: host.driver,
        write: (line) => statusJson.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(statusJson.join('\n'))).toMatchObject({
      name: 'drain-bot',
      stopTimeoutMs: 30_000,
    });

    const exported = await exportQuickRun({ name: 'drain-bot', driver: host.driver });
    expect(exported.declaration.roles[0]?.stopTimeoutMs).toBe(30_000);
    expect(exported.contents).toContain('stopTimeoutMs: 30000');

    // Legacy unit without StopTimeoutMs line still parses cleanly with the 15000 ms default
    const legacyWithoutStop = unitContents.replace(/^StopTimeoutMs=\d+\n/mu, '');
    expect(parseQuickRunOwnership(legacyWithoutStop)?.stopTimeoutMs).toBe(15_000);
  });
});

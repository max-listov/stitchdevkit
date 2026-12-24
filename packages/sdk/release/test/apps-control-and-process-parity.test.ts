import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { createDefaultAppsUnitController } from '../src/apps/console-unit-controller.ts';
import { AppsControlCallSchema } from '../src/apps-control/contract.ts';
import { standsOfUnits } from '../src/apps-control/methods.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { DevStandDeclarationSchema } from '../src/dev-stand/contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  type DevStandSystemdUnitSnapshot,
} from '../src/dev-stand/host-driver.ts';
import { applyLaunchdDevStand } from '../src/dev-stand/launchd-reconcile.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import {
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  clearOperatorStoppedTarget,
  isTargetOperatorStopped,
  markOperatorStoppedTarget,
  readOperatorStoppedTargets,
} from '../src/host-apps/operator-stopped.ts';
import { runQuickRunCli } from '../src/quick-run/cli.ts';
import { QuickRunRefusal, type QuickRunRefusalCode } from '../src/quick-run/contract.ts';
import { exportQuickRunProject } from '../src/quick-run/export.ts';
import { startQuickRun, stopQuickRun } from '../src/quick-run/lifecycle.ts';
import { logsQuickRun } from '../src/quick-run/logs.ts';
import { listQuickRuns, statusQuickRun } from '../src/quick-run/observe.ts';
import { updateQuickRun } from '../src/quick-run/update.ts';
import {
  flushLaunchdLogFile,
  rotateAllManagedLaunchdLogs,
} from '../src/supervisor/launchd-log-maintenance.ts';
import {
  LAUNCHCTL_NO_SUCH_SERVICE,
  type LaunchctlRunner,
  restartLaunchdAgent,
} from '../src/supervisor/launchd-managed-agent.ts';
import { parseLaunchctlDisabledMap } from '../src/supervisor/launchd-managed-inspect.ts';
import {
  devStandLaunchdLabel,
  devStandLaunchdPlistFilename,
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';
import { fixtureLaunchdLauncher } from './fixtures/direct-launchd-plist.ts';
import { emptyNodeRuntimes } from './fixtures/empty-node-runtimes.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';

const tempRoot = temporaryRoots();

function cmdOutcome(exitCode: number, stdout = '', stderr = ''): CommandOutcome {
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: new TextEncoder().encode(stdout),
    stderr: new TextEncoder().encode(stderr),
  };
}

async function expectQuickRunRefusal(
  fn: () => Promise<unknown>,
  code: QuickRunRefusalCode,
): Promise<QuickRunRefusal> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(QuickRunRefusal);
    if (error instanceof QuickRunRefusal) {
      expect(error.code).toBe(code);
      return error;
    }
  }
  throw new Error(`expected QuickRunRefusal(${code})`);
}

async function createLinuxHarness() {
  const root = await tempRoot.shortRoot('proc-lin-');
  const unitDir = path.join(root, 'systemd');
  const policyDir = path.join(root, 'policy');
  const stateRoot = path.join(root, 'state');
  const projectDir = path.join(root, 'repo');
  for (const dir of [unitDir, policyDir, stateRoot, projectDir]) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
  }
  await chmod(root, 0o755);

  const workerScript = path.join(projectDir, 'worker.ts');
  await writeFile(workerScript, 'console.log("worker");\n');
  await chmod(workerScript, 0o644);

  const active = new Map<string, boolean>();
  const enabled = new Map<string, boolean>();
  const systemctlCalls: string[][] = [];
  const journalCalls: string[][] = [];
  let probeOk = true;
  let forceFailedOnShow = false;

  const driver: DevStandHostDriver = createDefaultDevStandHostDriver({
    platform: 'linux',
    systemdUnitDir: unitDir,
    vendorUnitDirs: [],
    policyDir,
    stateRoot,
    effectiveUid: () => 0,
    repoOwnerUid: async () => 1000,
    which: (name) => (name === 'bun' ? process.execPath : null),
    lookupPasswd: async (name) => ({
      name: String(name) === '1000' ? 'dev' : String(name),
      uid: String(name) === 'root' || String(name) === '0' ? 0 : 1000,
      gid: String(name) === 'root' || String(name) === '0' ? 0 : 1000,
    }),
    lookupGroup: async (name) => ({
      name: String(name) === '1000' ? 'dev' : String(name),
      gid: String(name) === 'root' || String(name) === '0' ? 0 : 1000,
    }),
    runSystemctl: async (args) => {
      systemctlCalls.push([...args]);
      const [cmd, second, third, fourth] = args;
      if (cmd === 'daemon-reload' || cmd === 'reset-failed') return cmdOutcome(0);
      if (cmd === 'enable' && second === '--now' && fourth) {
        enabled.set(fourth, true);
        active.set(fourth, true);
        return cmdOutcome(0);
      }
      if (cmd === 'enable' && third) {
        enabled.set(third, true);
        return cmdOutcome(0);
      }
      if (cmd === 'disable' && third) {
        enabled.set(third, false);
        return cmdOutcome(0);
      }
      if (cmd === 'start' && third) {
        active.set(third, true);
        return cmdOutcome(0);
      }
      if (cmd === 'restart' && third) {
        active.set(third, true);
        return cmdOutcome(0);
      }
      if (cmd === 'stop' && third) {
        active.set(third, false);
        return cmdOutcome(0);
      }
      if (cmd === 'is-enabled' && third) {
        const isEn = enabled.get(third) === true;
        return cmdOutcome(isEn ? 0 : 1, isEn ? 'enabled\n' : 'disabled\n');
      }
      return cmdOutcome(0);
    },
    showUnits: async (units) => {
      const map = new Map<string, DevStandSystemdUnitSnapshot>();
      for (const unit of units) {
        const unitPath = path.join(unitDir, unit);
        const exists = await Bun.file(unitPath).exists();
        const isOn = active.get(unit) === true;
        map.set(unit, {
          unit,
          loadState: exists ? 'loaded' : 'not-found',
          activeState: forceFailedOnShow ? 'failed' : isOn ? 'active' : 'inactive',
          subState: forceFailedOnShow ? 'failed' : isOn ? 'running' : 'dead',
          fragmentPath: exists ? unitPath : '',
          mainPid: isOn && !forceFailedOnShow ? 4242 : null,
          memoryCurrentBytes: isOn ? 12 * 1024 * 1024 : null,
        });
      }
      return map;
    },
    runJournalctlCapture: async (args) => {
      journalCalls.push([...args]);
      if (args.includes('--reverse')) {
        return cmdOutcome(0, 'line-2 error\nline-1 error\n');
      }
      return cmdOutcome(0, 'line-1\nline-2\n');
    },
    runJournalctlFollow: async (args) => {
      journalCalls.push(['follow', ...args]);
      return 0;
    },
    probeHttp: async () => ({ ok: probeOk, status: probeOk ? 200 : 503 }),
    now: () => new Date('2026-12-19T12:00:00.000Z'),
    sleep: async () => {},
  });

  return {
    root,
    unitDir,
    stateRoot,
    projectDir,
    driver,
    systemctlCalls,
    journalCalls,
    setProbeOk: (next: boolean) => {
      probeOk = next;
    },
    setForceFailedOnShow: (next: boolean) => {
      forceFailedOnShow = next;
    },
  };
}

async function createDarwinHarness() {
  const root = await tempRoot.shortRoot('proc-mac-');
  const homeDir = path.join(root, 'home');
  const projectDir = path.join(root, 'repo');
  const agentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
  const logRoot = path.join(
    homeDir,
    'Library',
    'Application Support',
    'StitchDevKit',
    'apps',
    'logs',
  );
  const policyDir = path.join(homeDir, 'Library', 'Application Support', 'stitchdevkit');
  const stateRoot = path.join(policyDir, 'apps');
  for (const dir of [homeDir, projectDir, agentsDir, logRoot, policyDir, stateRoot]) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
  }
  await chmod(root, 0o755);

  const workerScript = path.join(projectDir, 'worker.ts');
  await writeFile(workerScript, 'console.log("mac-worker");\n');
  await chmod(workerScript, 0o644);

  const jobs = new Map<string, { plistPath: string; pid: number; state: string }>();
  const disabledLabels = new Map<string, boolean>();
  const launchctlCalls: string[][] = [];
  let failPrintDisabled = false;
  let probeOk = true;
  let nextPid = 9100;
  const missing = cmdOutcome(LAUNCHCTL_NO_SUCH_SERVICE, '', 'no service');

  const runLaunchctl: LaunchctlRunner = async (args) => {
    launchctlCalls.push([...args]);
    const [cmd, target, third] = args;
    if (cmd === 'print' && target === 'gui/501') return cmdOutcome(0, 'gui/501 = {\n}\n');
    if (cmd === 'print-disabled' && target !== undefined) {
      if (failPrintDisabled) return cmdOutcome(1, '', 'launchctl print-disabled failed');
      const entries = [...disabledLabels.entries()].map(
        ([label, isDisabled]) => `\t"${label}" => ${isDisabled ? 'disabled' : 'enabled'}`,
      );
      return cmdOutcome(0, `disabled services = {\n${entries.join('\n')}\n}\n`);
    }
    if (cmd === 'print' && target !== undefined) {
      const job = jobs.get(target);
      if (!job) return missing;
      return cmdOutcome(
        0,
        `${target} = {\n\tpath = ${job.plistPath}\n\tstate = ${job.state}\n\tpid = ${job.pid}\n}\n`,
      );
    }
    if (cmd === 'enable' && target !== undefined) {
      const label = target.split('/').slice(2).join('/');
      if (label) disabledLabels.set(label, false);
      return cmdOutcome(0);
    }
    if (cmd === 'disable' && target !== undefined) {
      const label = target.split('/').slice(2).join('/');
      if (label) disabledLabels.set(label, true);
      return cmdOutcome(0);
    }
    if (cmd === 'bootstrap' && target !== undefined && third !== undefined) {
      const xml = await readFile(third, 'utf8');
      const labelMatch = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/u.exec(xml);
      const label = labelMatch?.[1];
      if (!label) return cmdOutcome(1, '', 'missing Label');
      const runAtLoadFalse = /<key>RunAtLoad<\/key>\s*<false\/>/u.test(xml);
      nextPid += 1;
      jobs.set(`${target}/${label}`, {
        plistPath: third,
        pid: nextPid,
        state: runAtLoadFalse ? 'not running' : 'running',
      });
      return cmdOutcome(0);
    }
    if (cmd === 'kickstart') {
      const service = target === '-k' ? third : target;
      const job = service !== undefined ? jobs.get(service) : undefined;
      if (!job) return missing;
      nextPid += 1;
      job.pid = nextPid;
      job.state = 'running';
      return cmdOutcome(0);
    }
    if (cmd === 'bootout' && target !== undefined) {
      return jobs.delete(target) ? cmdOutcome(0) : missing;
    }
    return cmdOutcome(1, '', `unexpected launchctl: ${args.join(' ')}`);
  };

  const driver: DevStandHostDriver = createDefaultDevStandHostDriver({
    platform: 'darwin',
    homeDir,
    signedLaunchdLauncher: async () => fixtureLaunchdLauncher(homeDir),
    launchdAgentsDir: agentsDir,
    launchdLogRoot: logRoot,
    policyDir,
    stateRoot,
    effectiveUid: () => 501,
    previewIdentity: () => ({ user: 'macos-dev', group: 'staff' }),
    which: (name) => (name === 'bun' ? process.execPath : null),
    sleep: async () => {},
    now: () => new Date('2026-12-19T12:00:00.000Z'),
    probeHttp: async () => ({ ok: probeOk, status: probeOk ? 200 : 503 }),
    readLaunchdProcessMetrics: async () => ({
      memoryCurrentBytes: 24 * 1024 * 1024,
      startedAt: '2026-12-19T11:00:00.000Z',
      cpuUsageNSec: 100_000_000,
    }),
    followLogFiles: async () => 0,
    runLaunchctl,
  });

  return {
    root,
    homeDir,
    projectDir,
    agentsDir,
    logRoot,
    stateRoot,
    driver,
    jobs,
    disabledLabels,
    launchctlCalls,
    runLaunchctl,
    setFailPrintDisabled: (next: boolean) => {
      failPrintDisabled = next;
    },
    setProbeOk: (next: boolean) => {
      probeOk = next;
    },
  };
}

describe('apps-control macOS launchd symmetry and honest enabledState', () => {
  test('AppsControlCallSchema accepts systemd units and managed launchd labels while refusing foreign labels', () => {
    const parseUnit = (unit: string) =>
      AppsControlCallSchema.safeParse({
        action: 'restart',
        kind: 'ad-hoc',
        units: [unit],
      });
    expect(parseUnit('demo-api-dev.service').success).toBe(true);
    expect(parseUnit('demo-sync-dev.timer').success).toBe(true);
    expect(parseUnit('com.stitchdevkit.dev.demo-api-dev').success).toBe(true);
    expect(parseUnit('com.stitchdevkit.process.my-bot').success).toBe(true);
    expect(parseUnit('com.apple.Finder').success).toBe(false);
    expect(parseUnit('com.stitchdevkit.process.bad/../x').success).toBe(false);
    expect(parseUnit('demo.socket').success).toBe(false);
  });

  test('standsOfUnits resolves macOS LaunchAgent plists and console-unit-controller routes darwin ad-hoc with persist', async () => {
    const mac = await createDarwinHarness();
    const unit = 'demo-api-dev.service';
    const label = devStandLaunchdLabel(unit);
    const logPath = path.join(mac.logRoot, 'dev-stand', 'demo', 'api.log');
    const plistXml = await renderManagedLaunchdPlist({
      label,
      programArguments: [process.execPath, './worker.ts'],
      launcher: fixtureLaunchdLauncher(mac.homeDir),
      workingDirectory: mac.projectDir,
      homeDir: mac.homeDir,
      env: {},
      port: null,
      runAtLoad: true,
      keepAlive: { successfulExit: false },
      throttleInterval: 2,
      exitTimeoutSec: 10,
      standardOutPath: logPath,
      standardErrorPath: logPath,
    });
    const stamped = stampManagedLaunchdPlist(plistXml, 'dev-stand', {
      id: 'demo',
      role: 'api',
      root: mac.projectDir,
      unit,
      kind: 'service',
      logPath,
    });
    const plistPath = path.join(mac.agentsDir, devStandLaunchdPlistFilename(unit));
    await writeFile(plistPath, stamped.contents, { mode: 0o600 });

    const placed = await standsOfUnits({
      units: [label, 'com.stitchdevkit.dev.unowned-other'],
      platform: 'darwin',
      systemdUnitDir: mac.root,
      launchdAgentsDir: mac.agentsDir,
    });
    expect(placed.unplaced).toEqual(['com.stitchdevkit.dev.unowned-other']);
    expect(placed.stands).toHaveLength(1);
    expect(placed.stands[0]?.roles).toEqual(['api']);
    expect(placed.stands[0]?.root).toBe(mac.projectDir);

    const seenQuickRunCalls: Array<{
      action: string;
      name: string;
      persist?: boolean;
      platform?: NodeJS.Platform;
    }> = [];
    const controller = createDefaultAppsUnitController('darwin', {
      stateRoot: mac.stateRoot,
      agentsDir: mac.agentsDir,
      persist: true,
      controlProcess: async (input) => {
        seenQuickRunCalls.push({
          action: input.action,
          name: input.name,
          ...(input.persist !== undefined ? { persist: input.persist } : {}),
          ...(input.platform !== undefined ? { platform: input.platform } : {}),
        });
        return {
          status: 'ok',
          detail: 'ok',
        };
      },
    });
    const adHocLabel = quickRunLaunchdLabel('helper-bot');
    const stopResult = await controller({
      action: 'stop',
      units: [adHocLabel],
      target: {
        kind: 'ad-hoc',
        id: 'helper-bot',
        roles: [],
        units: [adHocLabel],
      },
    });
    expect(stopResult.status).toBe('ok');
    expect(seenQuickRunCalls).toEqual([
      { action: 'stop', name: 'helper-bot', persist: true, platform: 'darwin' },
    ]);
  });

  test('parseLaunchctlDisabledMap and macOS observe return honest enabled/disabled/unknown states', async () => {
    const parsed = parseLaunchctlDisabledMap(
      [
        'disabled services = {',
        '\t"com.stitchdevkit.process.alpha" => disabled',
        '\t"com.stitchdevkit.process.beta" => enabled',
        '\t"com.stitchdevkit.process.legacy-off" => true',
        '\t"com.stitchdevkit.process.legacy-on" => false',
        '}',
      ].join('\n'),
    );
    expect(parsed.get('com.stitchdevkit.process.alpha')).toBe(true);
    expect(parsed.get('com.stitchdevkit.process.beta')).toBe(false);
    expect(parsed.get('com.stitchdevkit.process.legacy-off')).toBe(true);
    expect(parsed.get('com.stitchdevkit.process.legacy-on')).toBe(false);

    const mac = await createDarwinHarness();
    const started = await startQuickRun({
      name: 'honest-svc',
      command: ['./worker.ts'],
      cwd: mac.projectDir,
      driver: mac.driver,
    });
    expect(started.process.enabledState).toBe('enabled');

    // Persisted stop marks disabled in launchd and observe reports 'disabled' honestly
    const stopped = await stopQuickRun({
      name: 'honest-svc',
      persist: true,
      driver: mac.driver,
    });
    expect(stopped.persistedOffAtBoot).toBe(true);
    expect(stopped.process.enabledState).toBe('disabled');
    expect((await listQuickRuns({ driver: mac.driver }))[0]?.enabledState).toBe(
      'disabled',
    );

    // Failing print-disabled must report 'unknown', never fabricate 'enabled'
    mac.setFailPrintDisabled(true);
    expect(
      (await statusQuickRun({ name: 'honest-svc', driver: mac.driver })).enabledState,
    ).toBe('unknown');
  });
});

describe('devkit process lifecycle parity (--no-boot, --readiness, --dry-run, update, export --project, logs)', () => {
  test('Linux --no-boot, stop --persist, --readiness (pass/fail/external-refusal), and zero-mutation --dry-run', async () => {
    const lin = await createLinuxHarness();

    // Reject external readiness URL fail-closed
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'ext-probe',
          command: ['./worker.ts'],
          cwd: lin.projectDir,
          readinessUrl: 'https://example.com/health',
          driver: lin.driver,
        }),
      'quick-run-args-invalid',
    );
    const credUrl = new URL('http://127.0.0.1:4000/health');
    credUrl.username = 'user';
    credUrl.password = 'pass';
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'cred-probe',
          command: ['./worker.ts'],
          cwd: lin.projectDir,
          readinessUrl: credUrl.toString(),
          driver: lin.driver,
        }),
      'quick-run-args-invalid',
    );

    // Zero-mutation --dry-run leaves disk, systemctl, and audit journal completely untouched
    const dryOut: string[] = [];
    const dryCode = await runQuickRunCli({
      cwd: lin.projectDir,
      args: [
        'run',
        '--name',
        'preview-svc',
        '--no-boot',
        '--readiness',
        'http://127.0.0.1:4123/health',
        '--dry-run',
        '--json',
        './worker.ts',
      ],
      driver: lin.driver,
      write: (line) => dryOut.push(line),
    });
    expect(dryCode).toBe(0);
    const dryJson = JSON.parse(dryOut.join('\n'));
    expect(dryJson.action).toBe('dry-run');
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.contents).toContain('Boot="manual"');
    expect(dryJson.contents).toContain('ReadinessUrl="http://127.0.0.1:4123/health"');
    expect(await Bun.file(path.join(lin.unitDir, 'preview-svc.service')).exists()).toBe(
      false,
    );
    expect(lin.systemctlCalls).toHaveLength(0);
    expect(
      await Bun.file(path.join(lin.stateRoot, 'control-journal.jsonl')).exists(),
    ).toBe(false);

    // --no-boot starts unit without systemctl enable and validates loopback readiness
    const started = await startQuickRun({
      name: 'manual-svc',
      command: ['./worker.ts'],
      cwd: lin.projectDir,
      boot: 'manual',
      readinessUrl: 'http://127.0.0.1:4123/health',
      driver: lin.driver,
    });
    expect(started.process.boot).toBe('manual');
    expect(started.process.enabledState).toBe('disabled');
    expect(started.process.readinessUrl).toBe('http://127.0.0.1:4123/health');
    expect(lin.systemctlCalls.some((call) => call[0] === 'enable')).toBe(false);
    expect(
      lin.systemctlCalls.some(
        (call) => call[0] === 'start' && call.includes('manual-svc.service'),
      ),
    ).toBe(true);

    // Readiness fails fast if process crashes while waiting
    lin.setProbeOk(false);
    lin.setForceFailedOnShow(true);
    await expectQuickRunRefusal(
      () =>
        startQuickRun({
          name: 'crash-svc',
          command: ['./worker.ts'],
          cwd: lin.projectDir,
          readinessUrl: 'http://127.0.0.1:4999/health',
          readinessTimeoutMs: 5_000,
          driver: lin.driver,
        }),
      'quick-run-readiness-failed',
    );
    lin.setProbeOk(true);
    lin.setForceFailedOnShow(false);

    // stop --persist calls systemctl disable
    const autoSvc = await startQuickRun({
      name: 'auto-svc',
      command: ['./worker.ts'],
      cwd: lin.projectDir,
      driver: lin.driver,
    });
    expect(autoSvc.process.enabledState).toBe('enabled');
    const persistedStop = await stopQuickRun({
      name: 'auto-svc',
      persist: true,
      driver: lin.driver,
    });
    expect(persistedStop.persistedOffAtBoot).toBe(true);
    expect(persistedStop.process.enabledState).toBe('disabled');

    // logs --since and --match forward to journalctl and reverse match order; --flush refuses on Linux
    const filtered = await logsQuickRun({
      name: 'auto-svc',
      lines: 20,
      since: '15m',
      match: 'error',
      driver: lin.driver,
    });
    expect(filtered.output).toBe('line-1 error\nline-2 error\n');
    expect(lin.journalCalls.at(-1)).toContain('--since');
    expect(lin.journalCalls.at(-1)).toContain('--grep=error');
    expect(lin.journalCalls.at(-1)).toContain('--reverse');

    await expectQuickRunRefusal(
      () => logsQuickRun({ name: 'auto-svc', flush: true, driver: lin.driver }),
      'quick-run-args-invalid',
    );
  });

  test('macOS --no-boot sets RunAtLoad=false + kickstart + disable, and --dry-run touches nothing', async () => {
    const mac = await createDarwinHarness();

    const dry = await startQuickRun({
      name: 'mac-preview',
      command: ['./worker.ts'],
      cwd: mac.projectDir,
      boot: 'manual',
      processType: 'Interactive',
      dryRun: true,
      driver: mac.driver,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.contents).toMatch(/<key>RunAtLoad<\/key>\s*<false\/>/u);
    expect(dry.contents).toMatch(
      /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/u,
    );
    expect(mac.launchctlCalls).toHaveLength(0);
    expect(
      await Bun.file(
        path.join(mac.agentsDir, quickRunLaunchdPlistFilename('mac-preview')),
      ).exists(),
    ).toBe(false);

    const started = await startQuickRun({
      name: 'on-demand',
      command: ['./worker.ts'],
      cwd: mac.projectDir,
      boot: 'manual',
      driver: mac.driver,
    });
    expect(started.process.boot).toBe('manual');
    expect(started.process.activeState).toBe('active');
    expect(started.process.enabledState).toBe('disabled');
    expect(mac.launchctlCalls.some((c) => c[0] === 'kickstart')).toBe(true);
    expect(mac.launchctlCalls.some((c) => c[0] === 'disable')).toBe(true);
  });

  test('devkit process update mutates settings in place, supports --no-restart/--dry-run, and refuses bad flags', async () => {
    const mac = await createDarwinHarness();
    await startQuickRun({
      name: 'demo-api',
      command: ['./worker.ts', '--serve'],
      cwd: mac.projectDir,
      env: { FOO: '1', KEEP: 'yes' },
      memoryMb: 512,
      driver: mac.driver,
    });

    const out: string[] = [];
    const code = await runQuickRunCli({
      cwd: mac.projectDir,
      args: [
        'update',
        'demo-api',
        '--env',
        'FOO=2',
        '--env',
        'BAR=3',
        '--unset-env',
        'KEEP',
        '--memory-mb',
        '1024',
        '--process-type',
        'Interactive',
        '--environment',
        'development',
        '--project',
        'demo-app',
        '--no-boot',
        '--json',
      ],
      driver: mac.driver,
      write: (line) => out.push(line),
    });
    expect(code).toBe(0);
    const updated = JSON.parse(out.join('\n'));
    expect(updated.action).toBe('updated');
    expect(updated.process.memoryMb).toBe(1024);
    expect(updated.process.processType).toBe('Interactive');
    expect(updated.process.environment).toBe('development');
    expect(updated.process.project).toBe('demo-app');
    expect(updated.process.boot).toBe('manual');
    expect(updated.process.enabledState).toBe('disabled');
    expect(updated.process.args).toEqual(['./worker.ts', '--serve']);

    const plistXml = await readFile(
      path.join(mac.agentsDir, quickRunLaunchdPlistFilename('demo-api')),
      'utf8',
    );
    expect(plistXml).toMatch(/<key>FOO<\/key>\s*<string>2<\/string>/u);
    expect(plistXml).toMatch(/<key>BAR<\/key>\s*<string>3<\/string>/u);
    expect(plistXml).not.toContain('<key>KEEP</key>');

    // --no-restart writes changes without running bootstrap/kickstart
    const callsBeforeNoRestart = mac.launchctlCalls.length;
    const noRestartRes = await updateQuickRun({
      name: 'demo-api',
      memoryMb: 2048,
      noRestart: true,
      driver: mac.driver,
    });
    expect(noRestartRes.restarted).toBe(false);
    expect(noRestartRes.process.memoryMb).toBe(2048);
    expect(
      mac.launchctlCalls
        .slice(callsBeforeNoRestart)
        .some((c) => c[0] === 'bootstrap' || c[0] === 'kickstart'),
    ).toBe(false);

    // Negative controls: unknown flag, bad value, no update fields, --process-type on Linux
    await expectQuickRunRefusal(
      () =>
        runQuickRunCli({
          cwd: mac.projectDir,
          args: ['update', 'demo-api', '--bogus-flag'],
          driver: mac.driver,
        }),
      'quick-run-args-invalid',
    );
    await expectQuickRunRefusal(
      () =>
        runQuickRunCli({
          cwd: mac.projectDir,
          args: ['update', 'demo-api', '--environment', 'quick-run'],
          driver: mac.driver,
        }),
      'quick-run-args-invalid',
    );
    await expectQuickRunRefusal(
      () => updateQuickRun({ name: 'demo-api', driver: mac.driver }),
      'quick-run-args-invalid',
    );

    const lin = await createLinuxHarness();
    await startQuickRun({
      name: 'lin-svc',
      command: ['./worker.ts'],
      cwd: lin.projectDir,
      driver: lin.driver,
    });
    await expectQuickRunRefusal(
      () =>
        updateQuickRun({
          name: 'lin-svc',
          processType: 'Interactive',
          driver: lin.driver,
        }),
      'quick-run-args-invalid',
    );
  });

  test('devkit process export --project gathers all project ad-hoc processes preserving processType and relative cwd', async () => {
    const mac = await createDarwinHarness();
    const apiDir = path.join(mac.projectDir, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(path.join(apiDir, 'server.ts'), 'console.log("api");\n');
    await writeFile(
      path.join(mac.projectDir, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: 'example/atlas', project: 'atlas' } }),
    );

    // One matched via ancestor .passport.json, one via explicit --project, one unrelated
    await startQuickRun({
      name: 'atlas-api',
      command: ['./server.ts'],
      cwd: apiDir,
      processType: 'Interactive',
      boot: 'manual',
      readinessUrl: 'http://127.0.0.1:4100/health',
      driver: mac.driver,
    });
    await startQuickRun({
      name: 'atlas-worker',
      command: ['./worker.ts'],
      cwd: mac.projectDir,
      project: 'atlas',
      processType: 'Background',
      driver: mac.driver,
    });
    await startQuickRun({
      name: 'unrelated-bot',
      command: ['./worker.ts'],
      cwd: mac.projectDir,
      project: 'other-proj',
      driver: mac.driver,
    });

    const outPath = path.join(mac.projectDir, 'devkit.dev.ts');
    const exported = await exportQuickRunProject({
      project: 'atlas',
      outPath,
      driver: mac.driver,
    });
    expect(DevStandDeclarationSchema.safeParse(exported.declaration).success).toBe(true);
    expect(exported.declaration.id).toBe('atlas');
    expect(exported.declaration.roles.map((r) => r.id)).toEqual(['api', 'worker']);
    expect(exported.declaration.roles[0]?.cwd).toBe('packages/api');
    expect(exported.declaration.roles[0]?.processType).toBe('Interactive');
    expect(exported.declaration.roles[0]?.boot).toBe('manual');
    expect(exported.declaration.roles[0]?.readiness?.url).toBe(
      'http://127.0.0.1:4100/health',
    );
    expect(exported.declaration.roles[1]?.processType).toBe('Background');
    expect(exported.contents).toContain('processType: "Interactive"');
    expect(exported.contents).toContain('processType: "Background"');
    expect(exported.contents).toContain('boot: "manual"');
    expect(exported.contents).not.toContain('unrelated-bot');

    // Negative controls: both <name> and --project, or missing project
    await expectQuickRunRefusal(
      () =>
        runQuickRunCli({
          cwd: mac.projectDir,
          args: ['export', 'atlas-api', '--project', 'atlas'],
          driver: mac.driver,
        }),
      'quick-run-args-invalid',
    );
    await expectQuickRunRefusal(
      () => exportQuickRunProject({ project: 'ghost-proj', driver: mac.driver }),
      'quick-run-not-found',
    );
  });

  test('macOS logs --since/--match/--flush preserve inode and rotateAllManagedLaunchdLogs covers logs/dev-stand/', async () => {
    const mac = await createDarwinHarness();
    await startQuickRun({
      name: 'log-svc',
      command: ['./worker.ts'],
      cwd: mac.projectDir,
      driver: mac.driver,
    });
    const procLog = path.join(mac.logRoot, 'process', 'log-svc.log');
    await mkdir(path.dirname(procLog), { recursive: true });
    await writeFile(
      procLog,
      [
        '2026-12-19T10:00:00.000Z old error',
        '2026-12-19T11:55:00.000Z recent info',
        '2026-12-19T11:58:00.000Z recent error',
        '',
      ].join('\n'),
    );

    const filtered = await logsQuickRun({
      name: 'log-svc',
      since: '15m',
      match: 'error',
      driver: mac.driver,
    });
    expect(filtered.output).toBe('2026-12-19T11:58:00.000Z recent error\n');

    const beforeIno = (await stat(procLog)).ino;
    const flushed = await logsQuickRun({
      name: 'log-svc',
      flush: true,
      driver: mac.driver,
    });
    expect(flushed.flushed).toBe(true);
    expect(flushed.flushedBytes).toBeGreaterThan(0);
    const afterStat = await stat(procLog);
    expect(afterStat.ino).toBe(beforeIno);
    expect(afterStat.size).toBe(0);

    // Direct flush skips symlinks safely
    const linkPath = path.join(mac.logRoot, 'process', 'sym.log');
    await symlink(procLog, linkPath);
    expect((await flushLaunchdLogFile(linkPath)).status).toBe('skipped');

    // rotateAllManagedLaunchdLogs rotates BOTH process/*.log AND dev-stand/<stand>/*.log
    const standDir = path.join(mac.logRoot, 'dev-stand', 'demo-stand');
    await mkdir(standDir, { recursive: true });
    const standLog = path.join(standDir, 'api.log');
    const bigPayload = `${'x'.repeat(200)}\n`.repeat(20);
    await writeFile(procLog, bigPayload);
    await writeFile(standLog, bigPayload);
    const standBeforeIno = (await stat(standLog)).ino;

    const outcomes = await rotateAllManagedLaunchdLogs(mac.logRoot, {
      maxBytes: 1024,
      keptBytes: 256,
      maxBackups: 2,
    });
    expect(outcomes.some((o) => o.file === procLog && o.status === 'rotated')).toBe(true);
    expect(outcomes.some((o) => o.file === standLog && o.status === 'rotated')).toBe(
      true,
    );
    expect((await stat(standLog)).ino).toBe(standBeforeIno);
    expect((await stat(standLog)).size).toBeLessThanOrEqual(512);
    expect(await Bun.file(`${standLog}.1`).exists()).toBe(true);
  });
});

describe('unified devkit apps CLI control and operator-stopped release policy', () => {
  test('operator-stopped allows healthy doctor on intentionally stopped release and apps CLI supports start/stop/restart/logs across project', async () => {
    const root = await tempRoot.shortRoot('apps-cli-');
    const identity: HostAppsSnapshot['rows'][number]['identity'] = {
      schemaVersion: 1,
      projectId: 'demo-shop',
      deploymentId: 'demo-shop-prod',
      environment: 'production',
      targetId: 'web',
    };
    await markOperatorStoppedTarget({
      stateRoot: root,
      identity,
      unit: 'demo-shop-web.service',
      releaseSha: 'a'.repeat(40),
      now: () => new Date('2026-12-19T12:00:00.000Z'),
    });
    const map = await readOperatorStoppedTargets(root);
    expect(map.size).toBe(1);
    expect(isTargetOperatorStopped(map, identity, 'a'.repeat(40))).toBe(true);
    expect(isTargetOperatorStopped(map, identity, 'b'.repeat(40))).toBe(false);
    await clearOperatorStoppedTarget({ stateRoot: root, identity });
    expect((await readOperatorStoppedTargets(root)).size).toBe(0);

    const makeSnapshot = (
      releaseState: 'running' | 'stopped',
      incident: 'operator-stopped' | null,
    ): HostAppsSnapshot =>
      HostAppsSnapshotSchema.parse({
        schema: 'host-apps-snapshot/v4',
        capturedAt: '2026-12-19T12:00:00.000Z',
        catalogRevision: 1,
        revisionSha256: '1'.repeat(64),
        outcome: 'ok',
        rows: [
          {
            selector: 'demo-shop/demo-shop-prod/production/web',
            alias: 'demo-shop-prod',
            process: 'web',
            identity,
            management: 'release',
            contract: 'operator-v1',
            unit: 'demo-shop-web.service',
            state: releaseState,
            incident,
            releaseSha: 'a'.repeat(40),
            pid: releaseState === 'running' ? 1001 : null,
            uptimeMs: releaseState === 'running' ? 60_000 : null,
            restarts: 0,
            cpuPercent: null,
            cpuUsageNSec: null,
            memoryCurrentBytes: null,
            memoryPeakBytes: null,
            memoryHighBytes: null,
            memoryLimitBytes: null,
            tasksCurrent: null,
          },
          {
            selector: 'demo-shop/demo-shop-dev/development/api',
            alias: 'demo-shop-dev',
            process: 'api',
            identity: {
              schemaVersion: 1,
              projectId: 'demo-shop',
              deploymentId: 'demo-shop-dev',
              environment: 'development',
              targetId: 'api',
            },
            management: 'declared',
            contract: 'operator-v1',
            unit: 'demo-shop-api-dev.service',
            state: 'running',
            incident: null,
            releaseSha: '0'.repeat(40),
            pid: 1002,
            uptimeMs: 30_000,
            restarts: 0,
            cpuPercent: null,
            cpuUsageNSec: null,
            memoryCurrentBytes: null,
            memoryPeakBytes: null,
            memoryHighBytes: null,
            memoryLimitBytes: null,
            tasksCurrent: null,
          },
        ],
        errors: [],
      });

    // Doctor stays ok for operator-stopped release, degrades for unexpectedly stopped release
    const runDoctor = (snap: HostAppsSnapshot) =>
      hostAppsDoctor(
        {
          snapshot: async () => snap,
          eventEvidence: async () => ({ status: 'ok', events: [] }),
          pendingRestartIntents: async () => [],
          releasesOfAnotherIdentity: async () => [],
        },
        {
          gitVersion: async () => 'git version 2.43.0',
          resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
          inspectTrafficSwitch: undeclaredTrafficSwitch,
          inspectNodeRuntimes: emptyNodeRuntimes,
          readMemoryPauses: async () => ({
            status: 'unmanaged',
            observedAt: '2026-12-19T12:00:00.000Z',
          }),
        },
      );
    expect((await runDoctor(makeSnapshot('stopped', 'operator-stopped'))).status).toBe(
      'ok',
    );
    expect((await runDoctor(makeSnapshot('stopped', null))).status).toBe('degraded');

    // Unified apps logs <project> merges slices across both targets with [role] prefixes
    const logOut: string[] = [];
    const stoppedTargets: string[] = [];
    const startedTargets: string[] = [];
    const fakeOperator: ReturnType<typeof createHostAppsOperator> = {
      snapshot: async () => makeSnapshot('running', null),
      logs: async () => [],
      logSlice: async (target: string) => {
        if (target === 'demo-shop') {
          return {
            schema: 'host-apps-log-slice/v1',
            status: 'unavailable',
            reason: 'target-unavailable',
          };
        }
        const isWeb = target.endsWith('/web');
        const line = `hello from ${target.split('/').at(-1)}`;
        return {
          schema: 'host-apps-log-slice/v1',
          status: 'ok',
          target,
          identity: isWeb
            ? identity
            : {
                schemaVersion: 1,
                projectId: 'demo-shop',
                deploymentId: 'demo-shop-dev',
                environment: 'development',
                targetId: 'api',
              },
          releaseSha: isWeb ? 'a'.repeat(40) : '0'.repeat(40),
          catalogRevision: 1,
          unit: isWeb ? 'demo-shop-web.service' : 'demo-shop-api-dev.service',
          source: 'journal',
          lines: [line],
          entries: [
            {
              ts: isWeb ? '2026-12-19T12:00:01.000Z' : '2026-12-19T12:00:02.000Z',
              line,
            },
          ],
          byteLength: line.length,
          cursor: 'c1',
          truncated: false,
        };
      },
      restart: async (target: string) =>
        target === 'missing-svc'
          ? { status: 'not-found' }
          : {
              status: 'restarted',
              invocationId: '11111111-1111-4111-8111-111111111111',
            },
      stopTarget: async (target: string) => {
        stoppedTargets.push(target);
        return {
          status: 'stopped',
          selector: target,
          unit: 'demo-shop-web.service',
        };
      },
      startTarget: async (target: string) => {
        startedTargets.push(target);
        return {
          status: 'started',
          selector: target,
          unit: 'demo-shop-web.service',
        };
      },
      events: async () => [],
      eventEvidence: async () => ({ status: 'ok', events: [] }),
      pendingRestartIntents: async () => [],
      failureEventSlice: async () => ({
        schema: 'host-app-failure-event-slice/v1',
        status: 'unavailable',
        reason: 'target-unavailable',
      }),
      reconcile: async () => ({
        schema: 'host-apps-reconcile-receipt/v1',
        at: '2026-12-19T12:00:00.000Z',
        catalogRevision: 1,
        revisionSha256: '1'.repeat(64),
        outcome: 'ok',
        targets: [],
      }),
      identityCutoverPreview: async () => {
        throw new Error('unused in test');
      },
      identityCutoverExecute: async () => {
        throw new Error('unused in test');
      },
      releasesOfAnotherIdentity: async () => [],
      nodeRuntimes: emptyNodeRuntimes,
      presentations: async () => new Map(),
    };

    expect(
      await runHostAppsCli({
        args: ['logs', 'demo-shop'],
        isTTY: false,
        operator: fakeOperator,
        write: (text) => logOut.push(text),
      }),
    ).toBe(0);
    expect(logOut.join('')).toContain('[demo-shop-prod/web] hello from web');
    expect(logOut.join('')).toContain('[demo-shop-dev/api] hello from api');

    // Single-target apps restart <target> --json preserves exact HostAppsRestartResultSchema
    const restartOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['restart', 'demo-shop/demo-shop-prod/production/web', '--json'],
        isTTY: false,
        operator: fakeOperator,
        write: (text) => restartOut.push(text),
      }),
    ).toBe(0);
    expect(JSON.parse(restartOut.join(''))).toEqual({
      status: 'restarted',
      invocationId: '11111111-1111-4111-8111-111111111111',
    });

    // Unknown target on apps restart --json still returns legacy not-found contract
    const missingOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['restart', 'missing-svc', '--json'],
        isTTY: false,
        operator: fakeOperator,
        write: (text) => missingOut.push(text),
      }),
    ).toBe(1);
    expect(JSON.parse(missingOut.join(''))).toEqual({
      status: 'not-found',
    });

    // apps stop/start on release target invoke stopTarget / startTarget cleanly
    const stopOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['stop', 'demo-shop/demo-shop-prod/production/web', '--json'],
        isTTY: false,
        operator: fakeOperator,
        write: (text) => stopOut.push(text),
      }),
    ).toBe(0);
    expect(stoppedTargets).toEqual(['demo-shop/demo-shop-prod/production/web']);

    const startOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['start', 'demo-shop/demo-shop-prod/production/web', '--json'],
        isTTY: false,
        operator: fakeOperator,
        write: (text) => startOut.push(text),
      }),
    ).toBe(0);
    expect(startedTargets).toEqual(['demo-shop/demo-shop-prod/production/web']);
  });

  test('validator regressions B1-B5: real operator stop/snapshot/reconcile/doctor/rollback, 1-row apps restart/logs, launchd manual disable, full log search, and .. unit refusal', async () => {
    // B5: UnitNameSchema rejects path traversal '..' in both launchd labels and systemd units
    expect(
      AppsControlCallSchema.safeParse({
        action: 'stop',
        units: ['com.stitchdevkit.process.a..b'],
      }).success,
    ).toBe(false);
    expect(
      AppsControlCallSchema.safeParse({
        action: 'stop',
        units: ['foo..bar.service'],
      }).success,
    ).toBe(false);

    // B1: Real createHostAppsOperator end-to-end stop -> snapshot -> reconcile -> doctor -> start + rollback
    const root = await tempRoot.shortRoot('b1-op-');
    const stateRoot = path.join(root, 'apps');
    const runtimeRoot = path.join(root, 'srv', 'shop');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(runtimeRoot, { recursive: true });
    const releaseSha = 'c'.repeat(40);
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const unit = 'demo-shop-web.service';
    const releaseManifest = ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'demo-shop',
        deploymentId: 'demo-shop-prod',
        environment: 'production',
      },
      releaseSha,
      rollbackIdentity: null,
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          id: 'web',
          kind: 'systemd',
          unit,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'demo-shop',
            process: 'web',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'f'.repeat(64),
              executable: 'dist/server.js',
              cwd: 'apps/web',
              environmentFile: 'runtime/systemd/web.environment',
              policy: {
                memoryHigh: 'memory-max',
                memorySwap: 'disabled',
                tasksMax: 128,
                oomPolicy: 'stop',
                killMode: 'control-group',
                restart: { condition: 'on-failure', delayMs: 5_000 },
                startLimit: { intervalMs: 10_000, burst: 5 },
              },
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:3000/health',
                timeoutMs: 1_000,
              },
            },
          },
        },
      ],
    });
    const artifact = path.join(
      runtimeRoot,
      'releases',
      releaseSha,
      '.release/runtime-manifest.json',
    );
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, JSON.stringify(releaseManifest));
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: releaseManifest.identity,
            releaseSha,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(releaseManifest))
              .digest('hex'),
            activatedAt: '2026-12-19T12:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot,
      manifest: releaseManifest,
      registeredAt: '2026-12-19T12:00:00.000Z',
    });

    let loadState = 'loaded';
    let activeState = 'active';
    let subState = 'running';
    let failStop = false;
    let restartSeq = 1;
    const startedUnits: string[] = [];
    const stoppedUnits: string[] = [];
    const driver: HostAppsDriver = {
      observe: async (u) => ({
        unit: u,
        loadState,
        activeState,
        subState,
        result: 'success',
        pid: activeState === 'active' ? 4242 + restartSeq : null,
        invocationId: `11111111111141118111${String(restartSeq).padStart(12, '0')}`,
        restarts: 0,
        activeEnterTimestampMonotonic:
          activeState === 'active' ? 1_000_000 + restartSeq : null,
        cpuUsageNSec: 0n,
        memoryCurrentBytes: activeState === 'active' ? 1_024 : null,
        memoryPeakBytes: activeState === 'active' ? 2_048 : null,
        memoryHighBytes: 256 * 1_048_576,
        memoryLimitBytes: 256 * 1_048_576,
        memorySwapLimitBytes: 0,
        cpuQuotaPercent: 50,
        tasksCurrent: activeState === 'active' ? 2 : null,
        tasksMax: 128,
        oomPolicy: 'stop',
        killMode: 'control-group',
        restart: 'on-failure',
        restartDelayMs: 5_000,
        startLimitIntervalMs: 10_000,
        startLimitBurst: 5,
      }),
      restart: async () => {
        restartSeq += 1;
      },
      stop: async (u) => {
        if (failStop) throw new Error('permission denied');
        stoppedUnits.push(u);
        activeState = 'inactive';
        subState = 'dead';
      },
      start: async (u) => {
        startedUnits.push(u);
        restartSeq += 1;
        activeState = 'active';
        subState = 'running';
      },
      journal: async () => ({ status: 'ok', lines: ['real-line'], cursor: 'c1' }),
      proveBoot: async () => true,
      probe: async () => true,
    };

    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(stateRoot, 'events.jsonl'),
      driver,
      sleep: async () => {},
      now: () => new Date('2026-12-19T12:00:00.000Z'),
      readUptimeSeconds: async () => 120,
    });

    const selector = 'demo-shop/demo-shop-prod/production/web';
    const stopped = await operator.stopTarget(selector);
    expect(stopped.status).toBe('stopped');
    expect(stoppedUnits).toEqual([unit]);

    // Snapshot projects loaded+inactive+operator-stopped to state='stopped', incident='operator-stopped' (never 'missing')
    const snapStopped = await operator.snapshot();
    expect(snapStopped.rows[0]?.state).toBe('stopped');
    expect(snapStopped.rows[0]?.incident).toBe('operator-stopped');

    // Reconcile skips operator-stopped unit without restarting it
    const reconciled = await operator.reconcile();
    expect(reconciled.outcome).toBe('ok');
    expect(reconciled.targets[0]?.status).toBe('operator-stopped');
    expect(startedUnits).toEqual([]);

    // Doctor stays ok while operator-stopped
    const docOk = await hostAppsDoctor(operator, {
      gitVersion: async () => 'git version 2.43.0',
      resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      inspectNodeRuntimes: emptyNodeRuntimes,
      readMemoryPauses: async () => ({
        status: 'unmanaged',
        observedAt: '2026-12-19T12:00:00.000Z',
      }),
    });
    expect(docOk.status).toBe('ok');

    // Negative control: truly deleted unit (loadState='not-found') stays 'missing' and degrades doctor
    loadState = 'not-found';
    const snapMissing = await operator.snapshot();
    expect(snapMissing.rows[0]?.state).toBe('missing');
    const docMissing = await hostAppsDoctor(operator, {
      gitVersion: async () => 'git version 2.43.0',
      resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      inspectNodeRuntimes: emptyNodeRuntimes,
      readMemoryPauses: async () => ({
        status: 'unmanaged',
        observedAt: '2026-12-19T12:00:00.000Z',
      }),
    });
    expect(docMissing.status).toBe('degraded');
    loadState = 'loaded';

    // startTarget clears operator-stopped.json and brings unit back to running
    const started = await operator.startTarget(selector);
    expect(started.status).toBe('started');
    expect((await readOperatorStoppedTargets(stateRoot)).size).toBe(0);
    expect((await operator.snapshot()).rows[0]?.state).toBe('running');

    // Negative control: failed driver.stop returns status='failed' and rolls back operator-stopped.json cleanly
    failStop = true;
    const failedStop = await operator.stopTarget(selector);
    expect(failedStop.status).toBe('failed');
    if (failedStop.status === 'failed') {
      expect(failedStop.detail).toContain('permission denied');
    }
    expect((await readOperatorStoppedTargets(stateRoot)).size).toBe(0);
    failStop = false;

    // B2: 1-row release target resolves by projectId and unit for both apps restart and apps logs (one-shot & follow)
    const restartByProject: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['restart', 'demo-shop', '--json'],
        isTTY: false,
        operator,
        write: (text) => restartByProject.push(text),
      }),
    ).toBe(0);
    expect(JSON.parse(restartByProject.join('')).status).toBe('restarted');

    const restartByUnit: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['restart', unit, '--json'],
        isTTY: false,
        operator,
        write: (text) => restartByUnit.push(text),
      }),
    ).toBe(0);
    expect(JSON.parse(restartByUnit.join('')).status).toBe('restarted');

    const logsByProject: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['logs', 'demo-shop'],
        isTTY: false,
        operator,
        write: (text) => logsByProject.push(text),
      }),
    ).toBe(0);
    expect(logsByProject.join('')).toContain('real-line');

    const followOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['logs', 'demo-shop', '--follow'],
        isTTY: false,
        operator,
        maxRefreshes: 1,
        write: (text) => followOut.push(text),
      }),
    ).toBe(0);
    expect(followOut.join('')).toContain('real-line');

    // B3: launchd dev-stand boot='manual' calls launchctl disable on created/updated, enable on auto; restartLaunchdAgent preserves disableAtBoot
    const mac = await createDarwinHarness();
    const standDecl = DevStandDeclarationSchema.parse({
      id: 'b3-stand',
      roles: [
        {
          id: 'web',
          cwd: '.',
          command: { executable: 'bun', args: ['./worker.ts'] },
          boot: 'manual',
          platforms: ['darwin'],
          restart: 'on-failure',
        },
      ],
    });
    const serviceUnit = 'b3-stand-web-dev.service';
    const label = devStandLaunchdLabel(serviceUnit);
    const createdStand = await applyLaunchdDevStand({
      declaration: standDecl,
      repoRoot: mac.projectDir,
      driver: mac.driver,
    });
    expect(createdStand.units[0]?.action).toBe('created');
    expect(
      mac.launchctlCalls.some(
        (call) => call[0] === 'disable' && call[1]?.endsWith(`/${label}`),
      ),
    ).toBe(true);

    const autoDecl = DevStandDeclarationSchema.parse({
      ...standDecl,
      roles: [{ ...standDecl.roles[0], boot: 'auto' }],
    });
    await applyLaunchdDevStand({
      declaration: autoDecl,
      repoRoot: mac.projectDir,
      driver: mac.driver,
    });
    expect(
      mac.launchctlCalls.some(
        (call) => call[0] === 'enable' && call[1]?.endsWith(`/${label}`),
      ),
    ).toBe(true);

    const restartCalls: string[][] = [];
    const restartPlistPath = path.join(
      mac.driver.launchdAgentsDir,
      devStandLaunchdPlistFilename(serviceUnit),
    );
    await restartLaunchdAgent({
      domain: 'gui/501',
      label,
      plistPath: restartPlistPath,
      disableAtBoot: true,
      runLaunchctl: async (args) => {
        restartCalls.push([...args]);
        if (args[0] === 'print') {
          return cmdOutcome(
            0,
            `gui/501/${label} = {\n\tpath = ${restartPlistPath}\n\tstate = running\n}\n`,
          );
        }
        return cmdOutcome(0);
      },
    });
    expect(restartCalls.map((call) => call[0])).toEqual([
      'print',
      'kickstart',
      'disable',
    ]);

    // B4: logsQuickRun --match scans full rotated + >5000-line macOS log stream via shared searchLaunchdLog
    await startQuickRun({
      name: 'deep-match',
      command: ['./worker.ts'],
      cwd: mac.projectDir,
      driver: mac.driver,
    });
    const activeLog = path.join(mac.logRoot, 'process', 'deep-match.log');
    const filler = Array.from({ length: 5_200 }, (_, i) => `filler-${i}`).join('\n');
    await writeFile(`${activeLog}.1`, 'NEEDLE_IN_ROTATED_BACKUP\n');
    await writeFile(activeLog, `NEEDLE_ABOVE_5000\n${filler}\nNEEDLE_AT_TAIL\n`);
    const deep = await logsQuickRun({
      name: 'deep-match',
      match: 'NEEDLE_',
      lines: 10,
      driver: mac.driver,
    });
    expect(deep.output).toContain('NEEDLE_IN_ROTATED_BACKUP');
    expect(deep.output).toContain('NEEDLE_ABOVE_5000');
    expect(deep.output).toContain('NEEDLE_AT_TAIL');
  });

  test('devkit apps stop and start act on a multi-target release deployment as a whole and fail closed on unknown selectors', async () => {
    const root = await tempRoot.shortRoot('apps-whole-dep-');
    const stateRoot = path.join(root, 'apps');
    const runtimeRoot = path.join(root, 'srv', 'multi');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(runtimeRoot, { recursive: true });
    const releaseSha = 'd'.repeat(40);
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const webUnit = 'multi-app-web.service';
    const workerUnit = 'multi-app-worker.service';
    const basePolicy = {
      memoryHigh: 'memory-max',
      memorySwap: 'disabled',
      tasksMax: 128,
      oomPolicy: 'stop',
      killMode: 'control-group',
      restart: { condition: 'on-failure', delayMs: 5_000 },
      startLimit: { intervalMs: 10_000, burst: 5 },
    } satisfies {
      memoryHigh: 'memory-max';
      memorySwap: 'disabled';
      tasksMax: number;
      oomPolicy: 'stop';
      killMode: 'control-group';
      restart: { condition: 'on-failure'; delayMs: number };
      startLimit: { intervalMs: number; burst: number };
    };
    const releaseManifest = ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'multi-app',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha,
      rollbackIdentity: null,
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          id: 'web',
          kind: 'systemd',
          unit: webUnit,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'multi-app',
            process: 'web',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: '1'.repeat(64),
              executable: 'dist/web.js',
              cwd: 'apps/web',
              environmentFile: 'runtime/systemd/web.environment',
              policy: basePolicy,
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:3101/health',
                timeoutMs: 1_000,
              },
            },
          },
        },
        {
          id: 'worker',
          kind: 'systemd',
          unit: workerUnit,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'multi-app',
            process: 'worker',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: '2'.repeat(64),
              executable: 'dist/worker.js',
              cwd: 'apps/worker',
              environmentFile: 'runtime/systemd/worker.environment',
              policy: basePolicy,
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:3102/health',
                timeoutMs: 1_000,
              },
            },
          },
        },
      ],
    });
    const artifact = path.join(
      runtimeRoot,
      'releases',
      releaseSha,
      '.release/runtime-manifest.json',
    );
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, JSON.stringify(releaseManifest));
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: releaseManifest.identity,
            releaseSha,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(releaseManifest))
              .digest('hex'),
            activatedAt: '2026-12-19T12:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot,
      manifest: releaseManifest,
      registeredAt: '2026-12-19T12:00:00.000Z',
    });

    const unitStates = new Map<string, { active: boolean; seq: number }>([
      [webUnit, { active: true, seq: 1 }],
      [workerUnit, { active: true, seq: 1 }],
    ]);
    const probedUrls: string[] = [];
    const stoppedUnits: string[] = [];
    const startedUnits: string[] = [];
    const driver: HostAppsDriver = {
      observe: async (u) => {
        const entry = unitStates.get(u) ?? { active: false, seq: 0 };
        return {
          unit: u,
          loadState: 'loaded',
          activeState: entry.active ? 'active' : 'inactive',
          subState: entry.active ? 'running' : 'dead',
          result: 'success',
          pid: entry.active ? 5000 + entry.seq : null,
          invocationId: `22222222222242228222${String(entry.seq).padStart(12, '0')}`,
          restarts: 0,
          activeEnterTimestampMonotonic: entry.active ? 2_000_000 + entry.seq : null,
          cpuUsageNSec: 0n,
          memoryCurrentBytes: entry.active ? 2_048 : null,
          memoryPeakBytes: entry.active ? 4_096 : null,
          memoryHighBytes: 256 * 1_048_576,
          memoryLimitBytes: 256 * 1_048_576,
          memorySwapLimitBytes: 0,
          cpuQuotaPercent: 50,
          tasksCurrent: entry.active ? 2 : null,
          tasksMax: 128,
          oomPolicy: 'stop',
          killMode: 'control-group',
          restart: 'on-failure',
          restartDelayMs: 5_000,
          startLimitIntervalMs: 10_000,
          startLimitBurst: 5,
        };
      },
      restart: async (u) => {
        const entry = unitStates.get(u);
        if (entry) {
          entry.active = true;
          entry.seq += 1;
        }
      },
      stop: async (u) => {
        stoppedUnits.push(u);
        const entry = unitStates.get(u);
        if (entry) entry.active = false;
      },
      start: async (u) => {
        startedUnits.push(u);
        const entry = unitStates.get(u);
        if (entry) {
          entry.active = true;
          entry.seq += 1;
        }
      },
      journal: async () => ({ status: 'ok', lines: ['ok'], cursor: 'c1' }),
      proveBoot: async () => true,
      probe: async (url) => {
        probedUrls.push(url);
        return true;
      },
    };

    const operator = createHostAppsOperator({
      catalogFile,
      eventsFile: path.join(stateRoot, 'events.jsonl'),
      driver,
      sleep: async () => {},
      now: () => new Date('2026-12-19T12:00:00.000Z'),
      readUptimeSeconds: async () => 120,
    });

    // Stop the entire deployment by <project>/<deployment>/<env>
    const stopOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['stop', 'multi-app/primary/production', '--json'],
        isTTY: false,
        operator,
        write: (text) => stopOut.push(text),
      }),
    ).toBe(0);
    const stopJson = JSON.parse(stopOut.join(''));
    expect(stopJson).toEqual({
      schema: 'host-apps-control/v1',
      action: 'stop',
      target: 'multi-app/primary/production',
      status: 'ok',
      results: [
        {
          selector: 'multi-app/primary/production/web',
          unit: webUnit,
          management: 'release',
          status: 'stopped',
        },
        {
          selector: 'multi-app/primary/production/worker',
          unit: workerUnit,
          management: 'release',
          status: 'stopped',
        },
      ],
    });
    expect(stoppedUnits).toEqual([webUnit, workerUnit]);

    // Snapshot distinguishes operator-stopped from crashed; reconcile leaves both stopped; doctor stays ok
    const stoppedSnap = await operator.snapshot();
    expect(stoppedSnap.rows.map((r) => [r.process, r.state, r.incident])).toEqual([
      ['web', 'stopped', 'operator-stopped'],
      ['worker', 'stopped', 'operator-stopped'],
    ]);
    const rec = await operator.reconcile();
    expect(rec.outcome).toBe('ok');
    expect(rec.targets.map((t) => t.status)).toEqual([
      'operator-stopped',
      'operator-stopped',
    ]);
    expect(startedUnits).toEqual([]);
    const doctor = await hostAppsDoctor(operator, {
      gitVersion: async () => 'git version 2.43.0',
      resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      inspectNodeRuntimes: emptyNodeRuntimes,
      readMemoryPauses: async () => ({
        status: 'unmanaged',
        observedAt: '2026-12-19T12:00:00.000Z',
      }),
    });
    expect(doctor.status).toBe('ok');

    // Start the entire deployment back and verify readiness probes ran for both targets
    const startOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['start', 'multi-app/primary/production', '--json'],
        isTTY: false,
        operator,
        write: (text) => startOut.push(text),
      }),
    ).toBe(0);
    const startJson = JSON.parse(startOut.join(''));
    expect(startJson.status).toBe('ok');
    expect(startJson.results.map((r: { status: string }) => r.status)).toEqual([
      'started',
      'started',
    ]);
    expect(startedUnits).toEqual([webUnit, workerUnit]);
    expect(probedUrls).toEqual([
      'http://127.0.0.1:3101/health',
      'http://127.0.0.1:3102/health',
    ]);
    expect((await readOperatorStoppedTargets(stateRoot)).size).toBe(0);
    expect((await operator.snapshot()).rows.map((r) => [r.state, r.incident])).toEqual([
      ['running', null],
      ['running', null],
    ]);

    // Negative controls: unknown selector and unknown deployment return not-found with exit code 1
    const unknownStopOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['stop', 'unknown-app/primary/production/web', '--json'],
        isTTY: false,
        operator,
        write: (text) => unknownStopOut.push(text),
      }),
    ).toBe(1);
    expect(JSON.parse(unknownStopOut.join(''))).toEqual({
      schema: 'host-apps-control/v1',
      action: 'stop',
      target: 'unknown-app/primary/production/web',
      status: 'not-found',
      results: [],
    });

    const unknownStartOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['start', 'unknown-app/primary/production', '--json'],
        isTTY: false,
        operator,
        write: (text) => unknownStartOut.push(text),
      }),
    ).toBe(1);
    expect(JSON.parse(unknownStartOut.join(''))).toEqual({
      schema: 'host-apps-control/v1',
      action: 'start',
      target: 'unknown-app/primary/production',
      status: 'not-found',
      results: [],
    });
  });
});

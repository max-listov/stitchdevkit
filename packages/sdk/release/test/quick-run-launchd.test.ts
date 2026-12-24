import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import { DevStandDeclarationSchema } from '../src/dev-stand/contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../src/dev-stand/host-driver.ts';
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
import {
  LAUNCHCTL_NO_SUCH_PROCESS,
  LAUNCHCTL_NO_SUCH_SERVICE,
} from '../src/supervisor/launchd-managed-agent.ts';
import { parseLaunchdQuickRunOwnership } from '../src/supervisor/launchd-managed-ownership.ts';
import {
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
} from '../src/supervisor/launchd-managed-plist.ts';
import {
  directLaunchdPlist,
  fixtureLaunchdLauncher,
} from './fixtures/direct-launchd-plist.ts';

const tempRoot = temporaryRoots();

function outcome(exitCode: number, stdout = '', stderr = ''): CommandOutcome {
  const enc = new TextEncoder();
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: enc.encode(stdout),
    stderr: enc.encode(stderr),
  };
}

interface MockLaunchdJob {
  plistPath: string;
  state: string;
  pid: number | null;
  runs?: number;
  lastExitCode?: number | null;
  lastTerminatingSignal?: string | null;
  onPrint?: (job: MockLaunchdJob, count: number) => void;
  printCount?: number;
}

function renderLaunchctlPrint(service: string, job: MockLaunchdJob): string {
  const extra = [
    ...(job.runs !== undefined ? [`\truns = ${job.runs}`] : []),
    ...(job.pid !== null ? [`\tpid = ${job.pid}`] : []),
    ...(job.lastExitCode !== undefined && job.lastExitCode !== null
      ? [`\tlast exit code = ${job.lastExitCode}`]
      : []),
    ...(job.lastTerminatingSignal !== undefined && job.lastTerminatingSignal !== null
      ? [`\tlast terminating signal = ${job.lastTerminatingSignal}`]
      : []),
  ];
  return `${[
    `${service} = {`,
    `\tpath = ${job.plistPath}`,
    `\tstate = ${job.state}`,
    ...extra,
    '}',
  ].join('\n')}\n`;
}

async function expectRefusal(fn: () => Promise<unknown>, code: QuickRunRefusalCode) {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(QuickRunRefusal);
    if (error instanceof QuickRunRefusal) expect(error.code).toBe(code);
    return;
  }
  throw new Error(`expected QuickRunRefusal(${code})`);
}

async function createDarwinHost(options?: { guiSession?: boolean }) {
  const root = await tempRoot.shortRoot('qr-darwin-');
  const homeDir = path.join(root, 'home');
  const projectDir = path.join(root, 'project');
  const agentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
  const logRoot = path.join(homeDir, 'Library', 'Logs', 'stitchdevkit');
  const policyDir = path.join(homeDir, 'Library', 'Application Support', 'stitchdevkit');
  for (const dir of [homeDir, projectDir, policyDir]) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
  }
  await chmod(root, 0o755);

  const guiSession = options?.guiSession ?? true;
  let metricsAvailable = true;
  let bootoutCode = 0;
  let bootstrapState = 'running';
  let nextPid = 5100;
  let onBootstrapHook:
    | ((label: string, plistPath: string, pid: number) => MockLaunchdJob)
    | null = null;
  let onKickstartHook: ((job: MockLaunchdJob, pid: number) => void) | null = null;
  const jobs = new Map<string, MockLaunchdJob>();
  const launchctlCalls: string[][] = [];
  const followCalls: { logPaths: readonly string[]; lines: number }[] = [];
  const forbidLinux = (tool: string) => async () => {
    throw new Error(`darwin quick-run must never call ${tool}`);
  };
  const missing = outcome(LAUNCHCTL_NO_SUCH_SERVICE, '', 'no service');

  const driver: DevStandHostDriver = createDefaultDevStandHostDriver({
    platform: 'darwin',
    homeDir,
    signedLaunchdLauncher: async () => fixtureLaunchdLauncher(homeDir),
    launchdAgentsDir: agentsDir,
    launchdLogRoot: logRoot,
    policyDir,
    stateRoot: path.join(policyDir, 'apps'),
    effectiveUid: () => 501,
    previewIdentity: () => ({ user: 'macos-dev', group: 'staff' }),
    which: (name) => (name === 'bun' ? process.execPath : null),
    lookupPasswd: forbidLinux('getent passwd'),
    lookupGroup: forbidLinux('getent group'),
    runSystemctl: forbidLinux('systemctl'),
    showUnits: forbidLinux('systemctl show'),
    runJournalctlCapture: forbidLinux('journalctl'),
    runJournalctlFollow: forbidLinux('journalctl -f'),
    sleep: async () => {},
    readLaunchdProcessMetrics: async () =>
      metricsAvailable
        ? {
            memoryCurrentBytes: 48 * 1024 * 1024,
            startedAt: '2026-12-11T07:00:00.000Z',
            cpuUsageNSec: 1_500_000_000,
          }
        : { memoryCurrentBytes: null, startedAt: null, cpuUsageNSec: null },
    followLogFiles: async (logPaths, lines) => {
      followCalls.push({ logPaths: [...logPaths], lines });
      return 0;
    },
    runLaunchctl: async (args) => {
      launchctlCalls.push([...args]);
      const [cmd, target, third] = args;
      if (cmd === 'print' && target === 'gui/501') {
        return guiSession ? outcome(0, 'gui/501 = {\n}\n') : missing;
      }
      if (cmd === 'print' && target !== undefined) {
        const job = jobs.get(target);
        if (job === undefined) return missing;
        job.printCount = (job.printCount ?? 0) + 1;
        job.onPrint?.(job, job.printCount);
        return outcome(0, renderLaunchctlPrint(target, job));
      }
      if (cmd === 'print-disabled' && target !== undefined) {
        return outcome(0, 'disabled services = {\n}\n');
      }
      if (cmd === 'enable' || cmd === 'disable') return outcome(0);
      if (cmd === 'bootstrap' && target !== undefined && third !== undefined) {
        const label = parsePlistDict(await readFile(third, 'utf8')).get('Label');
        if (label?.kind !== 'string') return outcome(1, '', 'missing Label');
        nextPid += 1;
        jobs.set(
          `${target}/${label.value}`,
          onBootstrapHook !== null
            ? onBootstrapHook(label.value, third, nextPid)
            : {
                plistPath: third,
                state: bootstrapState,
                pid: bootstrapState === 'running' ? nextPid : null,
              },
        );
        return outcome(0);
      }
      if (cmd === 'kickstart') {
        const service = target === '-k' ? third : target;
        const job = service !== undefined ? jobs.get(service) : undefined;
        if (job === undefined) return missing;
        nextPid += 1;
        if (onKickstartHook !== null) {
          onKickstartHook(job, nextPid);
        } else {
          job.state = 'running';
          job.pid = nextPid;
        }
        return outcome(0);
      }
      if (cmd === 'bootout' && target !== undefined) {
        return jobs.delete(target) ? outcome(bootoutCode) : missing;
      }
      return outcome(1, '', `unexpected launchctl: ${args.join(' ')}`);
    },
  });

  const runCliJson = async (args: readonly string[]) => {
    const out: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: projectDir,
        args,
        driver,
        write: (line) => out.push(line),
      }),
    ).toBe(0);
    return JSON.parse(out.join('\n'));
  };

  return {
    homeDir,
    projectDir,
    agentsDir,
    logRoot,
    driver,
    jobs,
    launchctlCalls,
    followCalls,
    runCliJson,
    setMetricsAvailable: (v: boolean) => {
      metricsAvailable = v;
    },
    setBootoutCode: (code: number) => {
      bootoutCode = code;
    },
    setBootstrapState: (state: string) => {
      bootstrapState = state;
    },
    setOnBootstrap: (
      hook: ((label: string, plistPath: string, pid: number) => MockLaunchdJob) | null,
    ) => {
      onBootstrapHook = hook;
    },
    setOnKickstart: (hook: ((job: MockLaunchdJob, pid: number) => void) | null) => {
      onKickstartHook = hook;
    },
  };
}

describe('quick-run native macOS launchd backend', () => {
  test('runs all 9 subcommands natively without root, merges .env into 0600 plist, and supports dev-dispatch', async () => {
    const host = await createDarwinHost();
    const botFile = path.join(host.projectDir, 'bot.ts');
    const envFile = path.join(host.projectDir, '.env');
    await writeFile(botFile, 'console.log("mac-bot");\n');
    await writeFile(envFile, 'SECRET_TOKEN=dotenv-secret\nMODE=from-dotenv\n');
    await Promise.all([chmod(botFile, 0o644), chmod(envFile, 0o644)]);

    const started = await host.runCliJson(
      'run --name demo-bot --env MODE=explicit --env-file .env --port 4010 --json ./bot.ts --verbose'.split(
        ' ',
      ),
    );
    const label = quickRunLaunchdLabel('demo-bot');
    const plistPath = path.join(host.agentsDir, quickRunLaunchdPlistFilename('demo-bot'));
    const logPath = path.join(host.logRoot, 'process', 'demo-bot.log');
    expect(started).toMatchObject({
      action: 'created',
      unitPath: plistPath,
      user: 'macos-dev',
      group: 'staff',
      process: {
        name: 'demo-bot',
        unit: label,
        port: 4010,
        activeState: 'active',
        subState: 'running',
        enabledState: 'enabled',
        mainPid: 5101,
        memoryCurrentBytes: 48 * 1024 * 1024,
        logPath,
      },
    });

    // Verify 0600 mode, XML plist fields, .env merge, and secret-free ownership marker
    expect((await stat(plistPath)).mode & 0o777).toBe(0o600);
    const plistText = await readFile(plistPath, 'utf8');
    const plistDict = parsePlistDict(plistText);
    expect(plistDict.get('Label')).toEqual({ kind: 'string', value: label });
    expect(plistDict.get('RunAtLoad')).toEqual({ kind: 'boolean', value: true });
    expect(plistDict.get('StandardOutPath')).toEqual({ kind: 'string', value: logPath });
    expect(plistDict.get('StandardErrorPath')).toEqual({
      kind: 'string',
      value: logPath,
    });
    const keepAlive = plistDict.get('KeepAlive');
    expect(
      keepAlive?.kind === 'dict' ? keepAlive.entries.get('SuccessfulExit') : null,
    ).toEqual({ kind: 'boolean', value: false });
    const envDict = plistDict.get('EnvironmentVariables');
    expect(envDict?.kind).toBe('dict');
    if (envDict?.kind === 'dict') {
      const envVal = (k: string) => {
        const entry = envDict.entries.get(k);
        return entry?.kind === 'string' ? entry.value : null;
      };
      expect({
        SECRET_TOKEN: envVal('SECRET_TOKEN'),
        MODE: envVal('MODE'),
        PORT: envVal('PORT'),
        HOME: envVal('HOME'),
      }).toEqual({
        SECRET_TOKEN: 'dotenv-secret',
        MODE: 'explicit',
        PORT: '4010',
        HOME: host.homeDir,
      });
    }
    expect(parseLaunchdQuickRunOwnership(plistText)).toMatchObject({
      name: 'demo-bot',
      env: { MODE: 'explicit', PORT: '4010' },
      envFile: await realpath(envFile),
      logPath,
    });

    const listOut: string[] = [];
    const statusOut: string[] = [];
    expect((await listQuickRuns({ driver: host.driver }))[0]?.unit).toBe(label);
    expect(
      await runQuickRunCli({
        cwd: host.projectDir,
        args: ['list', '--json'],
        driver: host.driver,
        write: (line) => listOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(listOut.join('\n'))[0]?.name).toBe('demo-bot');

    host.setMetricsAvailable(false);
    expect(
      await runQuickRunCli({
        cwd: host.projectDir,
        args: ['status', 'demo-bot', '--json'],
        driver: host.driver,
        write: (line) => statusOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(statusOut.join('\n'))).toMatchObject({
      activeState: 'active',
      memoryCurrentBytes: null,
      logPath,
    });
    host.setMetricsAvailable(true);

    expect(
      await logsQuickRun({ name: 'demo-bot', lines: 2, driver: host.driver }),
    ).toMatchObject({ followed: false, exitCode: 0, output: '' });
    await writeFile(logPath, 'line-1\nline-2\nline-3\nline-4\n');
    expect(
      (await logsQuickRun({ name: 'demo-bot', lines: 2, driver: host.driver })).output,
    ).toBe('line-3\nline-4\n');
    expect(
      (
        await logsQuickRun({
          name: 'demo-bot',
          lines: 15,
          follow: true,
          driver: host.driver,
        })
      ).followed,
    ).toBe(true);
    expect(host.followCalls.at(-1)).toEqual({ logPaths: [logPath], lines: 15 });

    const restarted = await restartQuickRun({ name: 'demo-bot', driver: host.driver });
    expect(restarted.process.mainPid).toBe(5102);
    expect(
      host.launchctlCalls.some(
        (c) => c[0] === 'kickstart' && c[1] === '-k' && c[2] === `gui/501/${label}`,
      ),
    ).toBe(true);
    const exported = await exportQuickRun({
      name: 'demo-bot',
      outPath: path.join(host.projectDir, 'devkit.dev.ts'),
      driver: host.driver,
    });
    expect(DevStandDeclarationSchema.safeParse(exported.declaration).success).toBe(true);
    expect(exported.declaration.envFile).toBe('.env');
    expect(exported.declaration.roles[0]?.environment).toEqual({
      MODE: 'explicit',
      PORT: '4010',
    });
    expect(exported.contents).not.toContain('dotenv-secret');
    expect(await stopQuickRun({ name: 'demo-bot', driver: host.driver })).toMatchObject({
      wasActive: true,
      process: { activeState: 'inactive', subState: 'dead', enabledState: 'enabled' },
    });
    expect(await Bun.file(plistPath).exists()).toBe(true);
    expect(
      (await restartQuickRun({ name: 'demo-bot', driver: host.driver })).process,
    ).toMatchObject({ activeState: 'active', mainPid: 5103 });
    expect(await deleteQuickRun({ name: 'demo-bot', driver: host.driver })).toEqual({
      name: 'demo-bot',
      unit: label,
      unitPath: plistPath,
      wasActive: true,
    });
    expect(await Bun.file(plistPath).exists()).toBe(false);
    await expectRefusal(
      () => statusQuickRun({ name: 'demo-bot', driver: host.driver }),
      'quick-run-not-found',
    );
  });

  test('starts its job through the signed launcher and moves a direct plist to it on restart', async () => {
    const host = await createDarwinHost();
    const workerFile = path.join(host.projectDir, 'signed.ts');
    await writeFile(workerFile, 'console.log("signed");\n');
    await chmod(workerFile, 0o644);
    const created = await host.runCliJson(
      'run --name signed-app --json ./signed.ts'.split(' '),
    );
    const launcher = path.join(
      host.homeDir,
      '.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher',
    );
    const program = (xml: string) => {
      const value = parsePlistDict(xml).get('ProgramArguments');
      return value?.kind === 'array'
        ? value.items.map((item) => (item.kind === 'string' ? item.value : '?'))
        : [];
    };
    const signedXml = await readFile(created.unitPath, 'utf8');
    expect(program(signedXml)).toEqual([launcher, process.execPath, './signed.ts']);
    expect(parsePlistDict(signedXml).get('AssociatedBundleIdentifiers')).toEqual({
      kind: 'array',
      items: [{ kind: 'string', value: 'com.stitchdevkit.agent' }],
    });

    const mismatch = directLaunchdPlist(
      signedXml,
      'quick-run',
      fixtureLaunchdLauncher(host.homeDir),
      true,
    );
    await writeFile(created.unitPath, mismatch, { mode: 0o600 });
    await expect(
      runQuickRunCli({
        cwd: host.projectDir,
        args: 'run --name signed-app --json ./signed.ts'.split(' '),
        driver: host.driver,
        write: () => {},
      }),
    ).rejects.toThrow(
      'quick-run-command-failed: launchd-plist-invalid: AssociatedBundleIdentifiers names',
    );
    expect(await readFile(created.unitPath, 'utf8')).toBe(mismatch);

    /* The plist an earlier release wrote: the same job, started directly. */
    const direct = directLaunchdPlist(
      signedXml,
      'quick-run',
      fixtureLaunchdLauncher(host.homeDir),
    );
    await writeFile(created.unitPath, direct, { mode: 0o600 });
    expect(program(direct)).toEqual([process.execPath, './signed.ts']);

    const callsBefore = host.launchctlCalls.length;
    await restartQuickRun({ name: 'signed-app', driver: host.driver });
    const restartCalls = host.launchctlCalls.slice(callsBefore).map((call) => call[0]);
    /* launchd reads a plist only on load, so the moved job is loaded again, not kickstarted. */
    expect(restartCalls).toContain('bootstrap');
    expect(restartCalls).not.toContain('kickstart');
    expect(await readFile(created.unitPath, 'utf8')).toBe(signedXml);

    /* Signed already: a restart is a kickstart and leaves the file alone. */
    const signedCallsBefore = host.launchctlCalls.length;
    await restartQuickRun({ name: 'signed-app', driver: host.driver });
    expect(host.launchctlCalls.slice(signedCallsBefore).map((call) => call[0])).toContain(
      'kickstart',
    );
    expect(await readFile(created.unitPath, 'utf8')).toBe(signedXml);
  });

  test('a restart after an update that did not restart runs the updated definition', async () => {
    const host = await createDarwinHost();
    const file = path.join(host.projectDir, 'later.ts');
    await writeFile(file, 'console.log("later");\n');
    await chmod(file, 0o644);
    await host.runCliJson('run --name later-app --json ./later.ts'.split(' '));
    const loads = async () => {
      const from = host.launchctlCalls.length;
      await restartQuickRun({ name: 'later-app', driver: host.driver });
      return host.launchctlCalls
        .slice(from)
        .map(([command]) => command)
        .filter((command) => command === 'bootstrap' || command === 'kickstart');
    };
    await host.runCliJson(
      'update later-app --env MODE=after --no-restart --json'.split(' '),
    );
    expect(await loads()).toEqual(['bootstrap']);
    /* Control: the job now runs what its plist holds, so it is restarted in place. */
    expect(await loads()).toEqual(['kickstart']);
  });

  test('supports start alias, KeepAlive policies, idempotent re-runs, updates, and user/<uid> fallback', async () => {
    const host = await createDarwinHost({ guiSession: false });
    const workerFile = path.join(host.projectDir, 'worker.ts');
    await writeFile(workerFile, 'console.log("worker");\n');
    await chmod(workerFile, 0o644);

    const created = await host.runCliJson(
      'start --name bg-worker --restart always --json ./worker.ts'.split(' '),
    );
    expect(created.action).toBe('created');
    expect(
      host.launchctlCalls.some((c) => c[0] === 'bootstrap' && c[1] === 'user/501'),
    ).toBe(true);
    expect(
      parsePlistDict(await readFile(created.unitPath, 'utf8')).get('KeepAlive'),
    ).toEqual({ kind: 'boolean', value: true });

    const callsBefore = host.launchctlCalls.length;
    const baseOpts = {
      name: 'bg-worker',
      command: ['./worker.ts'],
      cwd: host.projectDir,
      driver: host.driver,
    };
    expect((await startQuickRun({ ...baseOpts, restart: 'always' })).action).toBe(
      'unchanged',
    );
    expect(
      host.launchctlCalls
        .slice(callsBefore)
        .some((c) => c[0] === 'bootout' || c[0] === 'bootstrap' || c[0] === 'kickstart'),
    ).toBe(false);

    await stopQuickRun({ name: 'bg-worker', driver: host.driver });
    const restartedSame = await startQuickRun({ ...baseOpts, restart: 'always' });
    expect(restartedSame.action).toBe('unchanged');
    expect(restartedSame.process.activeState).toBe('active');

    // Even if launchd reports 'waiting' right after bootstrap, RunAtLoad=true must not double-kickstart
    host.setBootstrapState('waiting');
    const updated = await startQuickRun({ ...baseOpts, restart: 'no' });
    host.setBootstrapState('running');
    expect(updated.action).toBe('updated');
    expect(
      parsePlistDict(await readFile(updated.unitPath, 'utf8')).get('KeepAlive'),
    ).toEqual({ kind: 'boolean', value: false });
    expect(host.launchctlCalls.some((c) => c[0] === 'kickstart')).toBe(false);

    // Exited 0 with restart='no' reports inactive/dead (not active/exited) and stop wasActive=false
    const serviceKey = `user/501/${quickRunLaunchdLabel('bg-worker')}`;
    host.jobs.set(serviceKey, {
      plistPath: updated.unitPath,
      state: 'not running',
      pid: null,
      lastExitCode: 0,
    });
    expect(
      await statusQuickRun({ name: 'bg-worker', driver: host.driver }),
    ).toMatchObject({ activeState: 'inactive', subState: 'dead' });
    // Bootout ESRCH (exit 3) is accepted cleanly during reload and stop
    host.setBootoutCode(LAUNCHCTL_NO_SUCH_PROCESS);
    const reloadedAfterEsrch = await startQuickRun({
      ...baseOpts,
      restart: 'on-failure',
    });
    expect(reloadedAfterEsrch.action).toBe('updated');
    host.jobs.set(serviceKey, {
      plistPath: updated.unitPath,
      state: 'not running',
      pid: null,
      lastExitCode: 0,
    });
    expect(await stopQuickRun({ name: 'bg-worker', driver: host.driver })).toMatchObject({
      wasActive: false,
      process: { activeState: 'inactive', subState: 'dead' },
    });

    // Signal termination reports failed/failed
    host.jobs.set(serviceKey, {
      plistPath: updated.unitPath,
      state: 'not running',
      pid: null,
      lastTerminatingSignal: 'Killed: 9',
    });
    expect(
      await statusQuickRun({ name: 'bg-worker', driver: host.driver }),
    ).toMatchObject({ activeState: 'failed', subState: 'failed' });
  });

  test('refuses win32 hosts, foreign/tampered/wrong-name plists, foreign loaded labels, and unsafe .env files', async () => {
    const host = await createDarwinHost();
    const botFile = path.join(host.projectDir, 'bot.ts');
    await writeFile(botFile, 'console.log("guard");\n');
    await chmod(botFile, 0o644);
    await mkdir(host.agentsDir, { recursive: true });
    const startBot = (
      name: string,
      extra?: { envFile?: string; driver?: DevStandHostDriver },
    ) =>
      startQuickRun({
        name,
        command: ['./bot.ts'],
        cwd: host.projectDir,
        driver: extra?.driver ?? host.driver,
        ...(extra?.envFile !== undefined ? { envFile: extra.envFile } : {}),
      });

    const win = createDefaultDevStandHostDriver({ platform: 'win32' });
    for (const call of [
      () => startBot('win-app', { driver: win }),
      () => listQuickRuns({ driver: win }),
      () => statusQuickRun({ name: 'win-app', driver: win }),
      () => logsQuickRun({ name: 'win-app', driver: win }),
      () => restartQuickRun({ name: 'win-app', driver: win }),
      () => stopQuickRun({ name: 'win-app', driver: win }),
      () => deleteQuickRun({ name: 'win-app', driver: win }),
      () => exportQuickRun({ name: 'win-app', driver: win }),
    ])
      await expectRefusal(call, 'quick-run-linux-required');
    const foreignPlist = path.join(
      host.agentsDir,
      quickRunLaunchdPlistFilename('foreign-app'),
    );
    await writeFile(
      foreignPlist,
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>com.example.foreign</string></dict></plist>\n',
    );
    await expectRefusal(() => startBot('foreign-app'), 'quick-run-ownership-refused');
    await expectRefusal(
      () => deleteQuickRun({ name: 'foreign-app', driver: host.driver }),
      'quick-run-ownership-refused',
    );
    const good = await startBot('tamper-app');
    const originalXml = await readFile(good.unitPath, 'utf8');
    await writeFile(good.unitPath, originalXml.replace('<true/>', '<false/>'), 'utf8');
    await expectRefusal(() => startBot('tamper-app'), 'quick-run-ownership-refused');
    await expectRefusal(
      () => deleteQuickRun({ name: 'tamper-app', driver: host.driver }),
      'quick-run-ownership-refused',
    );
    await writeFile(
      path.join(host.agentsDir, quickRunLaunchdPlistFilename('wrong-name')),
      originalXml,
      'utf8',
    );
    await expectRefusal(() => startBot('wrong-name'), 'quick-run-ownership-refused');
    const shadowedPlist = path.join(
      host.agentsDir,
      quickRunLaunchdPlistFilename('shadowed'),
    );
    host.jobs.set(`gui/501/${quickRunLaunchdLabel('shadowed')}`, {
      plistPath: '/Library/LaunchAgents/foreign.plist',
      state: 'running',
      pid: 9999,
    });
    await expectRefusal(() => startBot('shadowed'), 'quick-run-unit-shadows-host-unit');
    expect(await Bun.file(shadowedPlist).exists()).toBe(false);
    const secretFile = path.join(await tempRoot.shortRoot('qr-secret-'), 'secret.env');
    await writeFile(secretFile, 'KEY=val\n');
    await symlink(secretFile, path.join(host.projectDir, 'link.env'));
    await expectRefusal(
      () => startBot('symlink-env', { envFile: 'link.env' }),
      'quick-run-env-file-unsafe',
    );
    const badEnv = path.join(host.projectDir, 'bad.env');
    await writeFile(badEnv, 'INVALID LINE WITHOUT EQUALS\n');
    await chmod(badEnv, 0o644);
    await expectRefusal(
      () => startBot('bad-dotenv', { envFile: 'bad.env' }),
      'quick-run-env-file-unsafe',
    );
  });

  test('settles xpcproxy and post-kickstart transitions for run/restart and reports failed immediately on real crash', async () => {
    const host = await createDarwinHost();
    const botFile = path.join(host.projectDir, 'srv.ts');
    await writeFile(botFile, 'console.log("xpc");\n');
    await chmod(botFile, 0o644);

    // Bootstrap transitions xpcproxy -> running: `startQuickRun` reports active/running (not inactive/xpcproxy)
    host.setOnBootstrap((_label, plistPath, pid) => ({
      plistPath,
      state: 'xpcproxy',
      runs: 1,
      pid,
      onPrint: (job, count) => {
        if (count >= 2) job.state = 'running';
      },
    }));
    const started = await startQuickRun({
      name: 'xpc-srv',
      command: ['./srv.ts'],
      cwd: host.projectDir,
      driver: host.driver,
    });
    expect(started.process).toMatchObject({
      activeState: 'active',
      subState: 'running',
      mainPid: 5101,
    });

    // Restart transitions runs=1 not running (exit 0) -> runs=2 xpcproxy -> runs=2 running (not inactive/dead)
    host.setOnKickstart((job, pid) => {
      job.state = 'not running';
      job.runs = 1;
      job.pid = null;
      job.lastExitCode = 0;
      job.printCount = 0;
      job.onPrint = (current, count) => {
        if (count === 2) {
          current.state = 'xpcproxy';
          current.runs = 2;
          current.pid = pid;
        } else if (count >= 3) {
          current.state = 'running';
          current.runs = 2;
          current.pid = pid;
        }
      };
    });
    const restarted = await restartQuickRun({ name: 'xpc-srv', driver: host.driver });
    expect(restarted.process).toMatchObject({
      activeState: 'active',
      subState: 'running',
      mainPid: 5102,
    });

    // Negative control: immediate crash with non-zero exit code reports failed/failed without hanging
    host.setOnBootstrap((_label, plistPath) => ({
      plistPath,
      state: 'not running',
      runs: 1,
      pid: null,
      lastExitCode: 42,
    }));
    const crashed = await startQuickRun({
      name: 'crash-srv',
      command: ['./srv.ts'],
      cwd: host.projectDir,
      driver: host.driver,
    });
    expect(crashed.process).toMatchObject({
      activeState: 'failed',
      subState: 'failed',
      mainPid: null,
    });
  });

  test('supports --stop-timeout-ms on macOS launchd ExitTimeOut, status, export, legacy plists, and long drain bootout waits', async () => {
    const host = await createDarwinHost();
    const ownerFile = path.join(host.projectDir, 'owner.ts');
    await writeFile(ownerFile, 'console.log("desktop-dev-owner");\n');
    /* The target account reads the script whatever the umask of the run that wrote it. */
    await chmod(ownerFile, 0o644);

    const runLines: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.projectDir,
        args: [
          'run',
          '--name',
          'desktop-owner',
          '--stop-timeout-ms',
          '30000',
          '--restart',
          'always',
          './owner.ts',
        ],
        driver: host.driver,
        write: (line) => runLines.push(line),
      }),
    ).toBe(0);
    expect(runLines.join('\n')).toContain('stop=30000ms');

    const plistPath = path.join(
      host.agentsDir,
      quickRunLaunchdPlistFilename('desktop-owner'),
    );
    const plistText = await readFile(plistPath, 'utf8');
    const plistDict = parsePlistDict(plistText);
    expect(plistDict.get('ExitTimeOut')).toEqual({ kind: 'integer', nonZero: true });
    expect(plistText).toContain('<key>ExitTimeOut</key>\n    <integer>30</integer>');
    expect(parseLaunchdQuickRunOwnership(plistText)).toMatchObject({
      name: 'desktop-owner',
      stopTimeoutMs: 30_000,
    });

    const statusText: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.projectDir,
        args: ['status', 'desktop-owner'],
        driver: host.driver,
        write: (line) => statusText.push(line),
      }),
    ).toBe(0);
    expect(statusText.join('\n')).toContain('stop=30000ms');

    const statusJson: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.projectDir,
        args: ['status', 'desktop-owner', '--json'],
        driver: host.driver,
        write: (line) => statusJson.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(statusJson.join('\n'))).toMatchObject({
      name: 'desktop-owner',
      stopTimeoutMs: 30_000,
    });

    const exported = await exportQuickRun({ name: 'desktop-owner', driver: host.driver });
    expect(exported.declaration.roles[0]?.stopTimeoutMs).toBe(30_000);
    expect(exported.contents).toContain('stopTimeoutMs: 30000');

    // Legacy quick-run plist without stopTimeoutMs in its ownership marker still parses with default 15000 ms
    const legacyCommentMatch =
      /<!--\s*stitchdevkit-quick-run:v1:([A-Za-z0-9+/=]+)\s*-->/u.exec(plistText);
    expect(legacyCommentMatch?.[1]).toBeDefined();
    if (legacyCommentMatch?.[1]) {
      const payload = JSON.parse(
        Buffer.from(legacyCommentMatch[1], 'base64').toString('utf8'),
      );
      delete payload.stopTimeoutMs;
      const legacyPlist = plistText.replace(
        legacyCommentMatch[0],
        `<!-- stitchdevkit-quick-run:v1:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')} -->`,
      );
      expect(parseLaunchdQuickRunOwnership(legacyPlist)?.stopTimeoutMs).toBe(15_000);
    }

    // Bootout waiting longer than 5s (140 polls = 7s, well inside 30s + 5s budget) succeeds without timeout
    const baseRunLaunchctl = host.driver.runLaunchctl;
    let bootoutPolls = 0;
    let draining = false;
    host.driver.runLaunchctl = async (args, options) => {
      if (args[0] === 'bootout') {
        draining = true;
        return await baseRunLaunchctl(args, options);
      }
      if (args[0] === 'print' && draining) {
        bootoutPolls += 1;
        if (bootoutPolls < 140) {
          return {
            exitCode: 0,
            signal: null,
            descendantsStopped: false,
            stdout: new TextEncoder().encode(
              `${args[1]} = {\n\tstate = running\n\tpid = 5101\n}\n`,
            ),
            stderr: new Uint8Array(),
          };
        }
        draining = false;
      }
      return await baseRunLaunchctl(args, options);
    };
    const stopped = await stopQuickRun({ name: 'desktop-owner', driver: host.driver });
    expect(stopped.wasActive).toBe(true);
    expect(bootoutPolls).toBe(140);
  });
});

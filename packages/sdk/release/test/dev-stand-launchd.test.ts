import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { statOrNull } from '../../src/fs-presence.ts';
import { PROCESS_NAMES_PLACE } from '../../src/process-names.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import {
  type DevStandDeclarationInput,
  defineDevStand,
} from '../src/dev-stand/contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../src/dev-stand/host-driver.ts';
import { restartDevStand, upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { logsDevStand, statusDevStand } from '../src/dev-stand/observe.ts';
import {
  graphDevStand,
  portsDevStand,
  readyDevStand,
} from '../src/dev-stand/overview.ts';
import { applyDevStand, explainDevStand } from '../src/dev-stand/reconcile.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { LAUNCHCTL_NO_SUCH_SERVICE } from '../src/supervisor/launchd-managed-agent.ts';
import { parseLaunchdDevStandOwnership } from '../src/supervisor/launchd-managed-ownership.ts';
import {
  devStandLaunchdLabel,
  devStandLaunchdPlistFilename,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';
import {
  expectRefusalCode,
  SHARED_NON_SHELL_EXECUTABLE,
} from './fixtures/dev-stand-launcher-host.ts';
import {
  directLaunchdPlist,
  fixtureLaunchdLauncher,
} from './fixtures/direct-launchd-plist.ts';

const tempRoot = temporaryRoots();
const encoder = new TextEncoder();

function outcome(exitCode: number, stdout = '', stderr = ''): CommandOutcome {
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: encoder.encode(stdout),
    stderr: encoder.encode(stderr),
  };
}

interface FakeJobState {
  plistPath: string;
  state: 'running' | 'not running' | 'spawning' | 'xpcproxy' | 'spawn scheduled';
  jobState?: string;
  pid: number | null;
  runs?: number;
  lastExitCode: number | null;
  lastTerminatingSignal?: string | null;
  onPrint?: (job: FakeJobState, count: number) => void;
  printCount: number;
}

function formatLaunchctlPrint(service: string, job: FakeJobState): string {
  const lines = [`${service} = {`, `\tpath = ${job.plistPath}`, `\tstate = ${job.state}`];
  if (job.jobState !== undefined) lines.push(`\tjob state = ${job.jobState}`);
  if (job.runs !== undefined) lines.push(`\truns = ${job.runs}`);
  if (job.pid !== null) lines.push(`\tpid = ${job.pid}`);
  if (job.lastExitCode !== null) lines.push(`\tlast exit code = ${job.lastExitCode}`);
  if (job.lastTerminatingSignal !== undefined && job.lastTerminatingSignal !== null) {
    lines.push(`\tlast terminating signal = ${job.lastTerminatingSignal}`);
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

async function createDarwinStandHost(options?: {
  guiAvailable?: boolean;
  uid?: number;
  probeHttp?: DevStandHostDriver['probeHttp'];
  /** The ports somebody on the machine listens on. */
  takenPorts?: readonly number[];
  onBootstrap?: (label: string, plistPath: string) => Partial<FakeJobState>;
  onKickstart?: (label: string, job: FakeJobState, allocate: () => number) => void;
}) {
  const root = await tempRoot('dev-stand-darwin-');
  const homeDir = path.join(root, 'home');
  const repoRoot = path.join(root, 'repo');
  const launchdAgentsDir = path.join(homeDir, 'Library/LaunchAgents');
  const launchdLogRoot = path.join(homeDir, 'Library/Logs/stitchdevkit');
  const policyDir = path.join(homeDir, '.config/stitchdevkit');
  const stateRoot = path.join(homeDir, 'Library/Application Support/stitchdevkit');
  const sharedBin = await tempRoot.shortRoot('dev-stand-darwin-bun-');
  await chmod(sharedBin, 0o755);
  const bunPath = path.join(sharedBin, 'bun');
  await symlink(SHARED_NON_SHELL_EXECUTABLE, bunPath);
  for (const dir of [
    root,
    homeDir,
    repoRoot,
    path.join(repoRoot, 'apps'),
    path.join(repoRoot, 'apps/api'),
    path.join(repoRoot, 'apps/web'),
  ]) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
  }

  const uid = options?.uid ?? 501;
  const guiAvailable = options?.guiAvailable ?? true;
  const domain = guiAvailable ? `gui/${uid}` : `user/${uid}`;
  const jobs = new Map<string, FakeJobState>();
  const launchctlCalls: string[][] = [];
  const followCalls: Array<{ logPaths: string[]; lines: number }> = [];
  /* 9101 is the process a test of launchd's states names by hand. */
  const pidPorts = new Map<number, number[]>([[9101, [3001]]]);
  const pidMetrics = new Map<
    number,
    {
      memoryCurrentBytes: number | null;
      startedAt: string | null;
      cpuUsageNSec: number | null;
    }
  >();
  let nextPid = 7000;
  let clockMs = Date.parse('2026-12-11T08:00:00.000Z');

  const allocatePid = (label: string) => {
    const pid = nextPid;
    nextPid += 1;
    const startedAt = new Date(clockMs).toISOString();
    clockMs += 1_000;
    pidMetrics.set(pid, {
      memoryCurrentBytes: 64 * 1024 * 1024,
      startedAt,
      cpuUsageNSec: 1_500_000,
    });
    if (label.endsWith('-api-dev')) pidPorts.set(pid, [3001]);
    if (label.endsWith('-web-dev')) pidPorts.set(pid, [3000]);
    return pid;
  };

  const driver = createDefaultDevStandHostDriver({
    platform: 'darwin',
    homeDir,
    signedLaunchdLauncher: async () => fixtureLaunchdLauncher(homeDir),
    launchdAgentsDir,
    launchdLogRoot,
    policyDir,
    stateRoot,
    effectiveUid: () => uid,
    previewIdentity: () => ({ user: 'macdev', group: 'staff' }),
    which: (name) => (name === 'bun' ? bunPath : null),
    lookupPasswd: async () => {
      throw new Error('lookupPasswd must never run on darwin');
    },
    lookupGroup: async () => {
      throw new Error('lookupGroup must never run on darwin');
    },
    runSystemctl: async () => {
      throw new Error('systemctl must never run on darwin');
    },
    showUnits: async () => {
      throw new Error('showUnits must never run on darwin');
    },
    runJournalctlCapture: async () => {
      throw new Error('journalctl must never run on darwin');
    },
    runJournalctlFollow: async () => {
      throw new Error('journalctl follow must never run on darwin');
    },
    listeningPorts: async () => {
      throw new Error('Linux cgroup listeningPorts must never run on darwin');
    },
    probePort: async (port) =>
      options?.takenPorts?.includes(port) ? 'occupied' : 'free',
    listeningPortsForPid: async (pid) => pidPorts.get(pid) ?? [],
    readLaunchdProcessMetrics: async (pid) =>
      pidMetrics.get(pid) ?? {
        memoryCurrentBytes: null,
        startedAt: null,
        cpuUsageNSec: null,
      },
    followLogFiles: async (logPaths, lines) => {
      followCalls.push({ logPaths: [...logPaths], lines });
      return 0;
    },
    probeHttp: options?.probeHttp ?? (async () => ({ ok: true, status: 200 })),
    now: () => new Date(clockMs),
    sleep: async (ms) => {
      clockMs += ms;
    },
    runLaunchctl: async (args) => {
      launchctlCalls.push([...args]);
      const action = args[0];
      if (action === 'print' && args[1] === `gui/${uid}`) {
        return guiAvailable
          ? outcome(0, `gui/${uid} = {}\n`)
          : outcome(LAUNCHCTL_NO_SUCH_SERVICE);
      }
      if (action === 'print') {
        const service = args[1] ?? '';
        const job = jobs.get(service);
        if (job === undefined)
          return outcome(LAUNCHCTL_NO_SUCH_SERVICE, '', 'Could not find service');
        job.printCount += 1;
        job.onPrint?.(job, job.printCount);
        return outcome(0, formatLaunchctlPrint(service, job));
      }
      if (action === 'enable' || action === 'disable') return outcome(0);
      if (action === 'bootstrap') {
        const targetDomain = args[1] ?? '';
        const plistPath = args[2] ?? '';
        const xml = await readFile(plistPath, 'utf8');
        const dict = parsePlistDict(xml);
        const labelEntry = dict.get('Label');
        const label = labelEntry?.kind === 'string' ? labelEntry.value : '';
        const runAtLoadEntry = dict.get('RunAtLoad');
        const runAtLoad = runAtLoadEntry?.kind === 'boolean' && runAtLoadEntry.value;
        const service = `${targetDomain}/${label}`;
        const custom = options?.onBootstrap?.(label, plistPath) ?? {};
        const isRunning = custom.state ? custom.state === 'running' : runAtLoad;
        jobs.set(service, {
          plistPath,
          state: custom.state ?? (runAtLoad ? 'running' : 'not running'),
          pid:
            custom.pid !== undefined ? custom.pid : isRunning ? allocatePid(label) : null,
          ...(custom.runs !== undefined ? { runs: custom.runs } : {}),
          lastExitCode: custom.lastExitCode ?? null,
          ...(custom.lastTerminatingSignal !== undefined
            ? { lastTerminatingSignal: custom.lastTerminatingSignal }
            : {}),
          ...(custom.jobState !== undefined ? { jobState: custom.jobState } : {}),
          ...(custom.onPrint !== undefined ? { onPrint: custom.onPrint } : {}),
          printCount: 0,
        });
        return outcome(0);
      }
      if (action === 'kickstart') {
        const service = args[1] === '-k' ? (args[2] ?? '') : (args[1] ?? '');
        const job = jobs.get(service);
        if (job === undefined) return outcome(LAUNCHCTL_NO_SUCH_SERVICE);
        const label = service.split('/').slice(2).join('/');
        if (options?.onKickstart !== undefined) {
          options.onKickstart(label, job, () => allocatePid(label));
        } else {
          job.state = 'running';
          job.pid = allocatePid(label);
          job.lastExitCode = null;
        }
        return outcome(0);
      }
      if (action === 'bootout') {
        const service = args[1] ?? '';
        if (!jobs.delete(service)) return outcome(LAUNCHCTL_NO_SUCH_SERVICE);
        return outcome(0);
      }
      return outcome(1, '', `unexpected launchctl args: ${args.join(' ')}`);
    },
  });

  return {
    root,
    homeDir,
    repoRoot,
    launchdAgentsDir,
    launchdLogRoot,
    policyDir,
    bunPath,
    domain,
    jobs,
    launchctlCalls,
    followCalls,
    driver,
  };
}

function makeFullDarwinDeclaration(overrides: Partial<DevStandDeclarationInput> = {}) {
  return defineDevStand({
    id: 'mac-demo',
    envFile: '.env',
    roles: [
      {
        id: 'migrate',
        command: { executable: 'bun', args: ['run', 'migrate'] },
        memoryPause: { mode: 'keep', reason: 'DB migration job' },
        job: { timeoutMs: 5_000 },
      },
      {
        id: 'api',
        cwd: 'apps/api',
        command: { executable: 'bun', args: ['--watch', 'src/api.ts'] },
        environment: { PORT: '3001', NODE_ENV: 'development' },
        restart: 'on-failure',
        restartSec: 3,
        stopTimeoutMs: 12_000,
        dependsOn: ['migrate'],
        memoryPause: { mode: 'pausable', reason: 'API dev server' },
        readiness: {
          kind: 'http',
          url: 'http://127.0.0.1:3001/health',
          timeoutMs: 5_000,
        },
      },
      {
        id: 'web',
        cwd: 'apps/web',
        envFile: 'apps/web/.env.local',
        command: { executable: 'bun', args: ['run', 'dev'] },
        restart: 'always',
        dependsOn: ['api'],
        memoryPause: { mode: 'pausable', reason: 'Web dev server' },
        readiness: { kind: 'http', url: 'http://127.0.0.1:3000', timeoutMs: 5_000 },
      },
      {
        id: 'sync',
        command: { executable: 'bun', args: ['run', 'sync'] },
        dependsOn: ['api'],
        schedule: { schedule: { everyMs: 300_000 }, timeoutMs: 30_000 },
        memoryPause: { mode: 'keep', reason: 'Periodic sync' },
      },
    ],
    ...overrides,
  });
}

describe('devkit dev native macOS launchd backend', () => {
  test('exercises all 11 commands, wave ordering, 0600 plists, env merging, idempotent up, kickstart -k restart, ports, graph, logs, and remove with zero root', async () => {
    const events: string[] = [];
    const host = await createDarwinStandHost({
      onBootstrap: (label) => {
        events.push(`bootstrap:${label}`);
        if (label.endsWith('-migrate-dev')) {
          return {
            state: 'running',
            onPrint: (job, count) => {
              if (count >= 2) {
                job.state = 'not running';
                job.pid = null;
                job.lastExitCode = 0;
              }
            },
          };
        }
        return {};
      },
      probeHttp: async (url) => {
        events.push(`probe:${url}`);
        return { ok: true, status: 200 };
      },
    });
    const envPath = path.join(host.repoRoot, '.env');
    await writeFile(envPath, 'SECRET_TOKEN=top-secret-value\nAPI_TAG=from-dotenv\n');
    await chmod(envPath, 0o644);
    const declaration = makeFullDarwinDeclaration();

    // 1. explain: zero launchctl calls, valid plist XML, never leaks .env secrets
    const explained = await explainDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(host.launchctlCalls).toHaveLength(0);
    expect(explained.startWaves).toEqual([['migrate'], ['api'], ['sync', 'web']]);
    expect(explained.plan.units[1]?.contents).toContain('<key>Label</key>');
    expect(explained.plan.units[1]?.contents).not.toContain('top-secret-value');
    expect(explained.plan.units[3]?.contents).toContain('<key>StartInterval</key>');

    // 2. apply: writes mode 0600 plists, merges .env, omits absent .env.local, skips Linux policy
    const applied = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(applied.units.every((entry) => entry.action === 'created')).toBe(true);
    expect(applied.memoryPolicy).toMatchObject({
      status: 'skipped',
      reason: 'non-systemd-platform',
      warnings: [],
    });
    expect(applied.outsideQueue).toMatchObject({ status: 'absent', warning: null });
    expect(await statOrNull(host.policyDir)).toBeNull();

    const apiPlistPath = path.join(
      host.launchdAgentsDir,
      devStandLaunchdPlistFilename('mac-demo-api-dev.service'),
    );
    expect((await stat(apiPlistPath)).mode & 0o777).toBe(0o600);
    const apiXml = await readFile(apiPlistPath, 'utf8');
    expect(apiXml).toContain('top-secret-value');
    expect(apiXml).toContain('<key>ThrottleInterval</key>\n    <integer>3</integer>');
    expect(apiXml).toContain('<key>ExitTimeOut</key>\n    <integer>12</integer>');
    expect(parseLaunchdDevStandOwnership(apiXml)).toMatchObject({
      id: 'mac-demo',
      role: 'api',
      unit: 'mac-demo-api-dev.service',
      kind: 'service',
    });

    const reapplied = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(reapplied.units.every((entry) => entry.action === 'unchanged')).toBe(true);

    // 3. up: migrate -> api (healthy) -> web + sync (scheduled never kickstarted)
    host.launchctlCalls.length = 0;
    const upResult = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(upResult.completedJobs).toEqual(['migrate']);
    expect(upResult.readyRoles).toContain('api');
    expect(upResult.readyRoles).toContain('web');
    const migrateIdx = events.indexOf(
      'bootstrap:com.stitchdevkit.dev.mac-demo-migrate-dev',
    );
    const apiIdx = events.indexOf('bootstrap:com.stitchdevkit.dev.mac-demo-api-dev');
    const apiProbeIdx = events.indexOf('probe:http://127.0.0.1:3001/health');
    const webIdx = events.indexOf('bootstrap:com.stitchdevkit.dev.mac-demo-web-dev');
    const syncIdx = events.indexOf('bootstrap:com.stitchdevkit.dev.mac-demo-sync-dev');
    expect(migrateIdx).toBeGreaterThanOrEqual(0);
    expect(apiIdx).toBeGreaterThan(migrateIdx);
    expect(apiProbeIdx).toBeGreaterThan(apiIdx);
    expect(webIdx).toBeGreaterThan(apiProbeIdx);
    expect(syncIdx).toBeGreaterThan(apiProbeIdx);
    expect(
      host.launchctlCalls.some(
        (call) =>
          call[0] === 'kickstart' &&
          call.some((arg) => arg.includes('mac-demo-sync-dev')),
      ),
    ).toBe(false);

    // Idempotent second up: zero bootstrap/bootout/kickstart calls
    host.launchctlCalls.length = 0;
    await upDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver });
    expect(
      host.launchctlCalls.filter((call) =>
        ['bootstrap', 'bootout', 'kickstart'].includes(call[0] ?? ''),
      ),
    ).toEqual([]);

    // 4. status, ready, ports, graph
    const status = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(status.roles.every((role) => role.unitFileState === 'in-sync')).toBe(true);
    expect(status.roles.find((role) => role.roleId === 'api')).toMatchObject({
      activeState: 'active',
      subState: 'running',
      memoryCurrentBytes: 64 * 1024 * 1024,
    });
    expect(status.roles.find((role) => role.roleId === 'sync')?.timer).toMatchObject({
      unit: devStandLaunchdPlistFilename('mac-demo-sync-dev.service'),
      activeState: 'active',
      subState: 'waiting',
    });

    const ready = await readyDevStand({ declaration, driver: host.driver });
    expect(ready.ready).toBe(true);
    expect(ready.roles.find((role) => role.id === 'sync')?.unit).toBe(
      devStandLaunchdPlistFilename('mac-demo-sync-dev.service'),
    );

    const ports = await portsDevStand({ declaration, driver: host.driver });
    expect(ports.roles.map((role) => [role.id, role.ports])).toEqual([
      ['migrate', []],
      ['api', [3001]],
      ['web', [3000]],
      ['sync', []],
    ]);

    const graph = await graphDevStand({ declaration, driver: host.driver });
    expect(graph.order).toEqual([['migrate'], ['api'], ['sync', 'web']]);
    expect(graph.criticalChain).toEqual(['api', 'web']);

    // 5. logs (single role, multi-role headers, follow)
    const apiLog = path.join(host.launchdLogRoot, 'dev-stand/mac-demo/api.log');
    const webLog = path.join(host.launchdLogRoot, 'dev-stand/mac-demo/web.log');
    await writeFile(apiLog, 'api-1\napi-2\napi-3\n');
    await writeFile(webLog, 'web-1\nweb-2\n');
    const singleLogs = await logsDevStand({
      declaration,
      roles: ['api'],
      driver: host.driver,
      lines: 2,
    });
    expect(singleLogs.output).toBe('api-2\napi-3\n');
    const multiLogs = await logsDevStand({
      declaration,
      roles: ['api', 'web'],
      driver: host.driver,
      lines: 1,
    });
    expect(multiLogs.output).toBe('==> api <==\napi-3\n\n==> web <==\nweb-2\n');
    // A search reads the whole log, its rotated copies included, not its last 5,000 lines.
    await writeFile(
      `${apiLog}.1`,
      `needle a.(b)*\n${Array.from({ length: 6_000 }, (_, index) => `filler ${index + 1}`).join('\n')}\n`,
    );
    const searched = await logsDevStand({
      declaration,
      roles: ['api'],
      driver: host.driver,
      lines: 5,
      match: 'needle a.(b)*',
    });
    expect(searched.lines).toEqual(['needle a.(b)*']);
    const lastMatches = await logsDevStand({
      declaration,
      roles: ['api'],
      driver: host.driver,
      lines: 3,
      match: 'filler 59',
    });
    expect(lastMatches.lines).toEqual(['filler 5997', 'filler 5998', 'filler 5999']);
    const followed = await logsDevStand({
      declaration,
      roles: ['api', 'web'],
      driver: host.driver,
      lines: 25,
      follow: true,
    });
    expect(followed).toMatchObject({ followed: true, exitCode: 0 });
    expect(host.followCalls).toEqual([{ logPaths: [apiLog, webLog], lines: 25 }]);

    // 6. restart: isolated unchanged service uses `kickstart -k`, full stand stops in reverse waves first, drifted reloads plist
    host.launchctlCalls.length = 0;
    await restartDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['web'],
      driver: host.driver,
    });
    expect(host.launchctlCalls).toContainEqual([
      'kickstart',
      '-k',
      `${host.domain}/${devStandLaunchdLabel('mac-demo-web-dev.service')}`,
    ]);

    host.launchctlCalls.length = 0;
    const fullRestart = await restartDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(fullRestart.down.stoppedWaves).toEqual([
      ['mac-demo-sync-dev.service', 'mac-demo-web-dev.service'],
      ['mac-demo-api-dev.service'],
      ['mac-demo-migrate-dev.service'],
    ]);
    const bootoutWebIdx = host.launchctlCalls.findIndex(
      (call) => call[0] === 'bootout' && call[1]?.includes('mac-demo-web-dev'),
    );
    const bootoutApiIdx = host.launchctlCalls.findIndex(
      (call) => call[0] === 'bootout' && call[1]?.includes('mac-demo-api-dev'),
    );
    const bootstrapMigrateIdx = host.launchctlCalls.findIndex(
      (call) => call[0] === 'bootstrap' && call[2]?.includes('mac-demo-migrate-dev'),
    );
    expect(bootoutWebIdx).toBeGreaterThanOrEqual(0);
    expect(bootoutApiIdx).toBeGreaterThan(bootoutWebIdx);
    expect(bootstrapMigrateIdx).toBeGreaterThan(bootoutApiIdx);
    expect(
      host.launchctlCalls.some(
        (call) =>
          call[0] === 'kickstart' &&
          call.some((arg) => arg.includes('mac-demo-sync-dev')),
      ),
    ).toBe(false);

    await writeFile(envPath, 'SECRET_TOKEN=rotated-secret\nAPI_TAG=from-dotenv\n');
    host.launchctlCalls.length = 0;
    const driftedRestart = await restartDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(
      driftedRestart.up.applied?.units.find((entry) => entry.roleId === 'api')?.action,
    ).toBe('updated');
    expect(host.launchctlCalls).toContainEqual(['bootstrap', host.domain, apiPlistPath]);

    // 7. down: dependency guard on subset, full down preserves plists on disk & disarms schedule
    await expectRefusalCode(
      () =>
        downDevStand({
          declaration,
          repoRoot: host.repoRoot,
          roles: ['api'],
          driver: host.driver,
        }),
      'dev-stand-dependency-refused',
    );
    const downResult = await downDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(downResult.stoppedWaves).toEqual([
      ['mac-demo-sync-dev.service', 'mac-demo-web-dev.service'],
      ['mac-demo-api-dev.service'],
      ['mac-demo-migrate-dev.service'],
    ]);
    expect(await statOrNull(apiPlistPath)).not.toBeNull();
    const afterDownReady = await readyDevStand({ declaration, driver: host.driver });
    expect(afterDownReady.ready).toBe(false);
    expect(afterDownReady.roles.find((role) => role.id === 'sync')?.waitingOn).toBe(
      'its timer is not armed',
    );

    // 8. remove: unlinks all owned plists without touching policyDir, and the names of the jobs
    const names = path.join(host.driver.homeDir, PROCESS_NAMES_PLACE);
    for (const label of [
      'com.stitchdevkit.dev.mac-demo-api-dev',
      'com.stitchdevkit.dev.other',
    ])
      await mkdir(path.join(names, label, 'bun'), { recursive: true });
    const removed = await removeDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(removed.removedUnits).toHaveLength(4);
    expect(await readdir(names)).toEqual(['com.stitchdevkit.dev.other']);
    expect(await statOrNull(apiPlistPath)).toBeNull();
    expect(await statOrNull(host.policyDir)).toBeNull();
  });

  test('one named role is installed with what it needs, and removed without the rest', async () => {
    const declaration = defineDevStand({
      id: 'two-sides',
      roles: (
        [
          ['api', 'server', []],
          ['web', 'server', ['api']],
          ['keys', 'mac', []],
          ['watch', 'mac', ['keys']],
          ['sync', 'mac', []],
        ] as const
      ).map(([id, profile, dependsOn]) => ({
        id,
        profiles: [profile],
        dependsOn: [...dependsOn],
        command: { executable: 'bun', args: ['run', id] },
        memoryPause: { mode: 'pausable' as const, reason: 'A role of the fixture' },
      })),
    });
    const host = await createDarwinStandHost();
    const input = { declaration, repoRoot: host.repoRoot, driver: host.driver };
    const installed = async () =>
      (await readdir(host.launchdAgentsDir))
        .map((name) => /two-sides-(.+)-dev\.plist$/u.exec(name)?.[1])
        .sort();

    /* A job that is written starts at the next login, so only what was asked for is. */
    await upDevStand({ ...input, roles: ['watch'] });
    expect(await installed()).toEqual(['keys', 'watch']);
    await restartDevStand({ ...input, roles: ['sync'] });
    expect(await installed()).toEqual(['keys', 'sync', 'watch']);
    await upDevStand({ ...input, profile: 'server' });
    expect(await installed()).toEqual(['api', 'keys', 'sync', 'watch', 'web']);

    const log = path.join(host.launchdLogRoot, 'dev-stand/two-sides/web.log');
    await writeFile(log, 'started\n');
    const removed = await removeDevStand({ ...input, profile: 'server' });
    expect(removed.removedUnits.sort()).toEqual([
      'two-sides-api-dev.service',
      'two-sides-web-dev.service',
    ]);
    expect(await statOrNull(log)).toBeNull();
    expect(await installed()).toEqual(['keys', 'sync', 'watch']);

    await expectRefusalCode(
      () => removeDevStand({ ...input, roles: ['keys'] }),
      'dev-stand-dependency-refused',
    );
    expect(await installed()).toEqual(['keys', 'sync', 'watch']);
    await removeDevStand({ ...input, roles: ['watch'] });
    expect(await installed()).toEqual(['keys', 'sync']);
    await removeDevStand({ ...input, roles: ['keys'] });
    expect(await installed()).toEqual(['sync']);
    await removeDevStand(input);
    expect(await installed()).toEqual([]);
    expect(await statOrNull(path.dirname(log))).toBeNull();
  });

  test('fails closed on job non-zero exit, spawn failure, and job timeout with log tail', async () => {
    const declaration = defineDevStand({
      id: 'job-fail',
      roles: [
        {
          id: 'migrate',
          command: { executable: 'bun', args: ['run', 'migrate'] },
          memoryPause: { mode: 'keep', reason: 'Migration' },
          job: { timeoutMs: 1_000 },
        },
        {
          id: 'api',
          command: { executable: 'bun', args: ['run', 'api'] },
          dependsOn: ['migrate'],
          memoryPause: { mode: 'pausable', reason: 'API' },
        },
      ],
    });

    // Non-zero exit code
    const exitHost = await createDarwinStandHost({
      onBootstrap: (label) =>
        label.endsWith('-migrate-dev')
          ? { state: 'not running', pid: null, lastExitCode: 42 }
          : {},
    });
    const logPath = path.join(exitHost.launchdLogRoot, 'dev-stand/job-fail/migrate.log');
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, 'migration boom: relation missing\n');
    const exitErr = await expectRefusalCode(
      () =>
        upDevStand({ declaration, repoRoot: exitHost.repoRoot, driver: exitHost.driver }),
      'dev-stand-job-failed',
    );
    expect(exitErr.message).toContain('exit code 42');
    expect(exitErr.message).toContain('migration boom: relation missing');
    expect(
      exitHost.launchctlCalls.some(
        (call) =>
          ['bootstrap', 'kickstart', 'enable'].includes(call[0] ?? '') &&
          call.some((arg) => arg.includes('-api-dev')),
      ),
    ).toBe(false);

    // spawn failed
    const spawnHost = await createDarwinStandHost({
      onBootstrap: (label) =>
        label.endsWith('-migrate-dev')
          ? {
              state: 'not running',
              jobState: 'spawn failed',
              pid: null,
              lastExitCode: null,
            }
          : {},
    });
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: spawnHost.repoRoot,
          driver: spawnHost.driver,
        }),
      'dev-stand-job-failed',
    );

    // timeout while stuck running
    const timeoutHost = await createDarwinStandHost({
      onBootstrap: (label) =>
        label.endsWith('-migrate-dev') ? { state: 'running', lastExitCode: null } : {},
    });
    const timeoutErr = await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: timeoutHost.repoRoot,
          driver: timeoutHost.driver,
        }),
      'dev-stand-job-failed',
    );
    expect(timeoutErr.message).toContain('timed out');
    expect(timeoutHost.launchctlCalls.some((call) => call[0] === 'bootout')).toBe(true);
  });

  test('detects drift, stops and unlinks stale owned plists, and refuses foreign/tampered/symlinked plists', async () => {
    const host = await createDarwinStandHost();
    const declaration = defineDevStand({
      id: 'guard-demo',
      envFile: '.env',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun', args: ['run', 'api'] },
          memoryPause: { mode: 'pausable', reason: 'API' },
        },
      ],
    });
    const envPath = path.join(host.repoRoot, '.env');
    await writeFile(envPath, 'MODE=one\n');
    await chmod(envPath, 0o644);
    await applyDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver });

    // Stale owned plist for removed role + unrelated third-party plist
    const staleUnit = 'guard-demo-legacy-dev.service';
    const staleLabel = devStandLaunchdLabel(staleUnit);
    const stalePath = path.join(
      host.launchdAgentsDir,
      devStandLaunchdPlistFilename(staleUnit),
    );
    const staleXml = await renderManagedLaunchdPlist({
      launcher: null,
      label: staleLabel,
      programArguments: [host.bunPath, 'run', 'legacy'],
      workingDirectory: host.repoRoot,
      homeDir: host.homeDir,
      runAtLoad: true,
      keepAlive: false,
      standardOutPath: path.join(host.launchdLogRoot, 'dev-stand/guard-demo/legacy.log'),
      standardErrorPath: path.join(
        host.launchdLogRoot,
        'dev-stand/guard-demo/legacy.log',
      ),
    });
    const stampedStale = stampManagedLaunchdPlist(staleXml, 'dev-stand', {
      id: 'guard-demo',
      role: 'legacy',
      root: host.repoRoot,
      unit: staleUnit,
      kind: 'service',
      logPath: path.join(host.launchdLogRoot, 'dev-stand/guard-demo/legacy.log'),
    });
    await writeFile(stalePath, stampedStale.contents, { mode: 0o600 });
    host.jobs.set(`${host.domain}/${staleLabel}`, {
      plistPath: stalePath,
      state: 'running',
      pid: 7777,
      lastExitCode: null,
      printCount: 0,
    });
    const unrelatedPath = path.join(host.launchdAgentsDir, 'com.example.other.plist');
    await writeFile(unrelatedPath, '<plist version="1.0"><dict/></plist>\n');

    // Modify .env -> status sees drift AND stale unit
    await writeFile(envPath, 'MODE=two\n');
    const driftedStatus = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(driftedStatus.roles[0]?.unitFileState).toBe('drifted');
    expect(driftedStatus.staleUnits.map((entry) => entry.roleId)).toEqual(['legacy']);

    // apply updates drifted plist, boots out and unlinks stale plist, preserves unrelated plist
    const cleaned = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(cleaned.units[0]?.action).toBe('updated');
    expect(cleaned.staleUnits.map((entry) => entry.roleId)).toEqual(['legacy']);
    expect(await statOrNull(stalePath)).toBeNull();
    expect(host.jobs.has(`${host.domain}/${staleLabel}`)).toBe(false);
    expect(await statOrNull(unrelatedPath)).not.toBeNull();

    // A plist an earlier release wrote, started directly, is drift and is moved to the launcher
    const signedApiPath = path.join(
      host.launchdAgentsDir,
      devStandLaunchdPlistFilename('guard-demo-api-dev.service'),
    );
    const signedApi = await readFile(signedApiPath, 'utf8');
    const mismatched = directLaunchdPlist(
      signedApi,
      'dev-stand',
      fixtureLaunchdLauncher(host.homeDir),
      true,
    );
    await writeFile(signedApiPath, mismatched, { mode: 0o600 });
    await expect(
      applyDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
    ).rejects.toThrow('AssociatedBundleIdentifiers names');
    expect(await readFile(signedApiPath, 'utf8')).toBe(mismatched);
    await writeFile(
      signedApiPath,
      directLaunchdPlist(signedApi, 'dev-stand', fixtureLaunchdLauncher(host.homeDir)),
      { mode: 0o600 },
    );
    expect(
      (
        await statusDevStand({
          declaration,
          repoRoot: host.repoRoot,
          driver: host.driver,
        })
      ).roles[0]?.unitFileState,
    ).toBe('drifted');
    const signedAgain = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(signedAgain.units[0]?.action).toBe('updated');
    expect(await readFile(signedApiPath, 'utf8')).toBe(signedApi);

    // Tampered plist body -> foreign -> refused on apply/down/remove
    const apiPlistPath = path.join(
      host.launchdAgentsDir,
      devStandLaunchdPlistFilename('guard-demo-api-dev.service'),
    );
    const currentXml = await readFile(apiPlistPath, 'utf8');
    await writeFile(apiPlistPath, currentXml.replace('MODE', 'TAMPERED'));
    const foreignStatus = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(foreignStatus.roles[0]?.unitFileState).toBe('foreign');
    await expectRefusalCode(
      () => applyDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () => removeDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-ownership-refused',
    );

    // Foreign loaded launchd label when plist is absent -> refused
    const freshHost = await createDarwinStandHost();
    const apiLabel = devStandLaunchdLabel('guard-demo-api-dev.service');
    freshHost.jobs.set(`${freshHost.domain}/${apiLabel}`, {
      plistPath: '/Library/LaunchAgents/foreign.plist',
      state: 'running',
      pid: 9001,
      lastExitCode: null,
      printCount: 0,
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: freshHost.repoRoot,
          driver: freshHost.driver,
        }),
      'dev-stand-ownership-refused',
    );

    // Symlinked plist -> refused
    const symlinkHost = await createDarwinStandHost();
    await mkdir(symlinkHost.launchdAgentsDir, { recursive: true });
    const symlinkTarget = path.join(symlinkHost.root, 'outside.plist');
    await writeFile(symlinkTarget, '<plist version="1.0"><dict/></plist>\n');
    await symlink(
      symlinkTarget,
      path.join(
        symlinkHost.launchdAgentsDir,
        devStandLaunchdPlistFilename('guard-demo-api-dev.service'),
      ),
    );
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: symlinkHost.repoRoot,
          driver: symlinkHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
  });

  test('supports StartCalendarInterval, user/<uid> fallback domain, schedule refusal, and runDevkitDev CLI on darwin', async () => {
    const host = await createDarwinStandHost({ guiAvailable: false, uid: 502 });
    const contractUrl = path.resolve(import.meta.dir, '../src/dev-stand/contract.ts');
    await writeFile(
      path.join(host.repoRoot, 'devkit.dev.ts'),
      [
        `import { defineDevStand } from ${JSON.stringify(contractUrl)};`,
        'export default defineDevStand({',
        "  id: 'cal-cli',",
        '  roles: [',
        '    {',
        "      id: 'nightly',",
        "      command: { executable: 'bun', args: ['run', 'nightly'] },",
        "      schedule: { schedule: { calendar: '*-*-* 03:15:00' }, timeoutMs: 30_000 },",
        "      memoryPause: { mode: 'keep', reason: 'Nightly job' },",
        '    },',
        '  ],',
        '});',
        '',
      ].join('\n'),
    );

    const runCli = async (args: string[]) => {
      const out: string[] = [];
      const code = await runDevkitDev({
        cwd: host.repoRoot,
        args,
        driver: host.driver,
        write: (line) => out.push(line),
        skipDevkitCheck: true,
      });
      return { code, text: out.join('\n') };
    };

    expect((await runCli(['apply'])).code).toBe(0);
    const plistPath = path.join(
      host.launchdAgentsDir,
      devStandLaunchdPlistFilename('cal-cli-nightly-dev.service'),
    );
    const xml = await readFile(plistPath, 'utf8');
    expect(xml).toContain('<key>StartCalendarInterval</key>');
    expect(xml).toContain('<key>Hour</key>\n      <integer>3</integer>');
    expect(xml).toContain('<key>Minute</key>\n      <integer>15</integer>');

    expect((await runCli(['up'])).code).toBe(0);
    expect(host.launchctlCalls).toContainEqual(['bootstrap', 'user/502', plistPath]);
    expect((await runCli(['status'])).text).toContain('armed (active/waiting)');
    expect((await runCli(['ready'])).code).toBe(0);
    expect((await runCli(['remove'])).code).toBe(0);

    // Unsupported raw systemd calendar syntax fails closed with dev-stand-declaration-invalid
    const badSchedule = defineDevStand({
      id: 'bad-cal',
      roles: [
        {
          id: 'job',
          command: { executable: 'bun', args: ['run', 'job'] },
          schedule: { schedule: { calendar: '*-*-* 00/2:00:00' }, timeoutMs: 30_000 },
          memoryPause: { mode: 'keep', reason: 'Unsupported calendar' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: badSchedule,
          repoRoot: host.repoRoot,
          driver: host.driver,
        }),
      'dev-stand-declaration-invalid',
    );
  });

  test('regression guards: exited-0 service fails ready/up, signal-killed job fails fast, dead dependent never blocks down, and foreign loaded label blocks before mutation', async () => {
    // 1. Dead continuous service exiting 0 fails status/ready/up and never double-kickstarts on RunAtLoad
    const exitedSvcDeclaration = defineDevStand({
      id: 'svc-exit',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun', args: ['run', 'api'] },
          restart: 'no',
          memoryPause: { mode: 'pausable', reason: 'API' },
        },
      ],
    });
    const exitedSvcHost = await createDarwinStandHost({
      onBootstrap: () => ({ state: 'not running', pid: null, lastExitCode: 0 }),
    });
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration: exitedSvcDeclaration,
          repoRoot: exitedSvcHost.repoRoot,
          driver: exitedSvcHost.driver,
        }),
      'dev-stand-readiness-failed',
    );
    expect(exitedSvcHost.launchctlCalls.some((call) => call[0] === 'kickstart')).toBe(
      false,
    );
    const exitedStatus = await statusDevStand({
      declaration: exitedSvcDeclaration,
      repoRoot: exitedSvcHost.repoRoot,
      driver: exitedSvcHost.driver,
    });
    expect(exitedStatus.roles[0]).toMatchObject({
      activeState: 'inactive',
      subState: 'dead',
      mainPid: null,
      /* A role that runs nothing has no start, whatever process it ran before. */
      startedAt: null,
    });
    const exitedReady = await readyDevStand({
      declaration: exitedSvcDeclaration,
      driver: exitedSvcHost.driver,
    });
    expect(exitedReady.ready).toBe(false);
    expect(exitedReady.roles[0]?.waitingOn).toBe('its unit is not active');

    // 2. Job killed by signal fails immediately without waiting for timeout
    let sleepCalls = 0;
    const signalJobDecl = defineDevStand({
      id: 'sig-job',
      roles: [
        {
          id: 'migrate',
          command: { executable: 'bun', args: ['run', 'migrate'] },
          memoryPause: { mode: 'keep', reason: 'Migration' },
          job: { timeoutMs: 60_000 },
        },
      ],
    });
    const sigHost = await createDarwinStandHost({
      onBootstrap: () => ({
        state: 'not running',
        pid: null,
        lastExitCode: null,
        lastTerminatingSignal: 'Killed: 9',
      }),
    });
    sigHost.driver.sleep = async () => {
      sleepCalls += 1;
    };
    const sigLog = path.join(sigHost.launchdLogRoot, 'dev-stand/sig-job/migrate.log');
    await mkdir(path.dirname(sigLog), { recursive: true });
    await writeFile(sigLog, 'oom killer struck migration\n');
    const sigErr = await expectRefusalCode(
      () =>
        upDevStand({
          declaration: signalJobDecl,
          repoRoot: sigHost.repoRoot,
          driver: sigHost.driver,
        }),
      'dev-stand-job-failed',
    );
    expect(sigErr.message).toContain('Killed: 9');
    expect(sigErr.message).toContain('oom killer struck migration');
    expect(sleepCalls).toBe(0);

    // 3. Loaded-but-failed dependent does not block `down db`; foreign loaded label blocks before mutation/stop
    const twoRoleDecl = defineDevStand({
      id: 'dep-guard',
      envFile: '.env',
      roles: [
        {
          id: 'db',
          command: { executable: 'bun', args: ['run', 'db'] },
          memoryPause: { mode: 'keep', reason: 'DB' },
        },
        {
          id: 'api',
          command: { executable: 'bun', args: ['run', 'api'] },
          dependsOn: ['db'],
          memoryPause: { mode: 'pausable', reason: 'API' },
        },
      ],
    });
    const depHost = await createDarwinStandHost();
    const depEnv = path.join(depHost.repoRoot, '.env');
    await writeFile(depEnv, 'V=1\n');
    await chmod(depEnv, 0o644);
    await upDevStand({
      declaration: twoRoleDecl,
      repoRoot: depHost.repoRoot,
      driver: depHost.driver,
    });
    const apiService = `${depHost.domain}/${devStandLaunchdLabel('dep-guard-api-dev.service')}`;
    const dbService = `${depHost.domain}/${devStandLaunchdLabel('dep-guard-db-dev.service')}`;
    const apiJob = depHost.jobs.get(apiService);
    if (apiJob !== undefined) {
      apiJob.state = 'not running';
      apiJob.pid = null;
      apiJob.lastExitCode = 1;
    }
    const downDb = await downDevStand({
      declaration: twoRoleDecl,
      repoRoot: depHost.repoRoot,
      roles: ['db'],
      driver: depHost.driver,
    });
    expect(downDb.stoppedWaves).toEqual([['dep-guard-db-dev.service']]);

    // Re-up both, then bind api label to a foreign plist while owned plists exist on disk
    await upDevStand({
      declaration: twoRoleDecl,
      repoRoot: depHost.repoRoot,
      driver: depHost.driver,
    });
    const dbPlistPath = path.join(
      depHost.launchdAgentsDir,
      devStandLaunchdPlistFilename('dep-guard-db-dev.service'),
    );
    const dbPlistBefore = await readFile(dbPlistPath, 'utf8');
    await writeFile(depEnv, 'V=2\n');
    const shadowedApi = depHost.jobs.get(apiService);
    if (shadowedApi !== undefined) {
      shadowedApi.plistPath = '/Library/LaunchAgents/foreign.plist';
    }

    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: twoRoleDecl,
          repoRoot: depHost.repoRoot,
          driver: depHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    expect(await readFile(dbPlistPath, 'utf8')).toBe(dbPlistBefore);

    await expectRefusalCode(
      () =>
        downDevStand({
          declaration: twoRoleDecl,
          repoRoot: depHost.repoRoot,
          driver: depHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    expect(depHost.jobs.has(dbService)).toBe(true);

    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration: twoRoleDecl,
          repoRoot: depHost.repoRoot,
          driver: depHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    expect(depHost.jobs.has(dbService)).toBe(true);

    await expectRefusalCode(
      () =>
        removeDevStand({
          declaration: twoRoleDecl,
          repoRoot: depHost.repoRoot,
          driver: depHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    expect(depHost.jobs.has(dbService)).toBe(true);
    expect(await statOrNull(dbPlistPath)).not.toBeNull();
  });

  test('settles xpcproxy, spawn scheduled, and post-kickstart not running transitions on roles with readiness while failing fast on real crashes', async () => {
    let apiReadyAfterRestart = false;
    let restartedApiPid: number | null = null;
    const host = await createDarwinStandHost({
      probeHttp: async (url) => {
        if (url === 'http://127.0.0.1:3001/health' && apiReadyAfterRestart) {
          return { ok: true, status: 200 };
        }
        return { ok: true, status: 200 };
      },
      onBootstrap: (label) => {
        if (label.endsWith('-migrate-dev')) {
          return {
            state: 'xpcproxy',
            runs: 1,
            pid: 9100,
            lastExitCode: null,
            onPrint: (job, count) => {
              if (count >= 2) {
                job.state = 'not running';
                job.pid = null;
                job.lastExitCode = 0;
              }
            },
          };
        }
        if (label.endsWith('-api-dev')) {
          return {
            state: 'not running',
            runs: 0,
            pid: null,
            lastExitCode: null,
            onPrint: (job, count) => {
              if (count === 2) {
                job.state = 'spawn scheduled';
                job.runs = 1;
              } else if (count === 3) {
                job.state = 'xpcproxy';
                job.runs = 1;
                job.pid = 9101;
              } else if (count >= 4) {
                job.state = 'running';
                job.runs = 1;
                job.pid = 9101;
              }
            },
          };
        }
        return { runs: 1 };
      },
      onKickstart: (label, job, allocate) => {
        if (label.endsWith('-api-dev')) {
          const nextPid = allocate();
          restartedApiPid = nextPid;
          job.state = 'not running';
          job.pid = null;
          job.runs = 1;
          job.lastExitCode = 0;
          job.printCount = 0;
          job.onPrint = (current, count) => {
            if (count === 2) {
              current.state = 'xpcproxy';
              current.runs = 2;
              current.pid = nextPid;
              current.lastExitCode = 0;
            } else if (count >= 3) {
              current.state = 'running';
              current.runs = 2;
              current.pid = nextPid;
              apiReadyAfterRestart = true;
            }
          };
          return;
        }
        job.state = 'running';
        job.pid = allocate();
        job.runs = (job.runs ?? 1) + 1;
        job.lastExitCode = null;
      },
    });
    const envPath = path.join(host.repoRoot, '.env');
    await writeFile(envPath, 'APP_MODE=darwin-xpc\n');
    await chmod(envPath, 0o644);
    const declaration = makeFullDarwinDeclaration();

    // `up` passes across migrate (xpcproxy -> exit 0) -> api (not running -> spawn scheduled -> xpcproxy -> running + readiness) -> web
    const up = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(up.completedJobs).toEqual(['migrate']);
    expect(up.readyRoles).toEqual(['api', 'web']);

    // Stop dependents (`web`, `sync`) first so `restart api` exercises in-place `kickstart -k`
    await downDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['web', 'sync'],
      driver: host.driver,
    });

    // `restart api` via kickstart -k survives transient not running (runs=1, exit=0) -> xpcproxy (runs=2) -> running
    const restarted = await restartDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['api'],
      driver: host.driver,
    });
    expect(restarted.up.readyRoles).toEqual(['api']);
    const afterRestartStatus = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['api'],
      driver: host.driver,
    });
    expect(afterRestartStatus.roles[0]).toMatchObject({
      activeState: 'active',
      subState: 'running',
      mainPid: restartedApiPid,
      /*
       * launchd counted two spawns since load (`runs = 2`), and the second was DevKit's own
       * `kickstart -k`: as on systemd, where `systemctl restart` sets NRestarts to 0, it is a start.
       */
      restarts: 0,
      /* The fake process table's start of the restarted pid, on the test's own clock. */
      startedAt: '2026-12-11T08:00:01.250Z',
    });
    /* The role crashes and launchd spawns it again by itself: that one is a restart. */
    const apiJob = [...host.jobs.entries()].find(([service]) =>
      service.endsWith('-api-dev'),
    )?.[1];
    if (apiJob === undefined) throw new Error('api job missing from the fake launchd');
    apiJob.onPrint = () => {};
    apiJob.runs = 3;
    const afterCrashStatus = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['api'],
      driver: host.driver,
    });
    expect(afterCrashStatus.roles[0]?.restarts).toBe(1);

    // Negative control: crashing after kickstart -k (runs=2, exit=1) fails closed with dev-stand-readiness-failed
    const crashHost = await createDarwinStandHost({
      probeHttp: async () => ({ ok: false, status: null, detail: 'connection refused' }),
      onBootstrap: (label) =>
        label.endsWith('-api-dev')
          ? { state: 'running', runs: 1, pid: 9201, lastExitCode: null }
          : { runs: 1 },
      onKickstart: (_label, job) => {
        job.state = 'not running';
        job.runs = 2;
        job.pid = null;
        job.lastExitCode = 1;
      },
    });
    const crashEnv = path.join(crashHost.repoRoot, '.env');
    await writeFile(crashEnv, 'APP_MODE=crash\n');
    await chmod(crashEnv, 0o644);
    const apiOnlyDecl = defineDevStand({
      id: 'crash-api',
      envFile: '.env',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun', args: ['run', 'api'] },
          memoryPause: { mode: 'pausable', reason: 'API' },
          readiness: {
            kind: 'http',
            url: 'http://127.0.0.1:3001/health',
            timeoutMs: 2_000,
          },
        },
      ],
    });
    await applyDevStand({
      declaration: apiOnlyDecl,
      repoRoot: crashHost.repoRoot,
      driver: crashHost.driver,
    });
    // Seed loaded running agent then restart into an immediate exit-1 crash
    const crashService = `${crashHost.domain}/${devStandLaunchdLabel('crash-api-api-dev.service')}`;
    crashHost.jobs.set(crashService, {
      plistPath: path.join(
        crashHost.launchdAgentsDir,
        devStandLaunchdPlistFilename('crash-api-api-dev.service'),
      ),
      state: 'running',
      runs: 1,
      pid: 9201,
      lastExitCode: null,
      printCount: 0,
    });
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration: apiOnlyDecl,
          repoRoot: crashHost.repoRoot,
          roles: ['api'],
          driver: crashHost.driver,
        }),
      'dev-stand-readiness-failed',
    );
  });
});

test('a role whose plist was rewritten without a start is loaded from it at its own turn', async () => {
  const host = await createDarwinStandHost();
  const stand = (mode: string) =>
    defineDevStand({
      id: 'two-roles',
      roles: ['hub', 'frontend'].map((id) => ({
        id,
        command: { executable: 'bun', args: ['run', id] },
        environment: { MODE: mode },
        memoryPause: { mode: 'pausable' as const, reason: id },
      })),
    });
  const base = { repoRoot: host.repoRoot, driver: host.driver };
  await upDevStand({ ...base, declaration: stand('before') });
  const declaration = stand('after');
  const earlier = async () =>
    (await statusDevStand({ ...base, declaration })).roles.map((role) => [
      role.roleId,
      role.unitFileState,
      role.runsEarlierDefinition,
    ]);
  const loads = async (run: () => Promise<unknown>) => {
    const from = host.launchctlCalls.length;
    await run();
    return host.launchctlCalls
      .slice(from)
      .filter(([command]) => command === 'bootstrap' || command === 'kickstart')
      .map(([command, , plist]) => [command, path.basename(plist ?? '')]);
  };
  const plist = (role: string) =>
    devStandLaunchdPlistFilename(`two-roles-${role}-dev.service`);

  /* Restarting one role writes its own plist; the other keeps its file and is shown as behind. */
  expect(
    await loads(() => restartDevStand({ ...base, declaration, roles: ['hub'] })),
  ).toEqual([['bootstrap', plist('hub')]]);
  expect(await earlier()).toEqual([
    ['hub', 'in-sync', false],
    ['frontend', 'drifted', false],
  ]);
  /* `apply` writes the plists of both and starts nothing. */
  await applyDevStand({ ...base, declaration });
  expect(await earlier()).toEqual([
    ['hub', 'in-sync', false],
    ['frontend', 'in-sync', true],
  ]);
  expect(
    await loads(() => restartDevStand({ ...base, declaration, roles: ['frontend'] })),
  ).toEqual([['bootstrap', plist('frontend')]]);
  expect(await earlier()).toEqual([
    ['hub', 'in-sync', false],
    ['frontend', 'in-sync', false],
  ]);
  /* Control: a role that runs what its plist holds is restarted in place. */
  expect(
    (
      await loads(() => restartDevStand({ ...base, declaration, roles: ['frontend'] }))
    ).map(([command]) => command),
  ).toEqual(['kickstart']);

  /* `apply` alone starts nothing; `up` then loads what is not in effect, once. */
  const third = stand('third');
  await applyDevStand({ ...base, declaration: third });
  expect(await loads(() => upDevStand({ ...base, declaration: third }))).toHaveLength(2);
  expect(await loads(() => upDevStand({ ...base, declaration: third }))).toEqual([]);
});

test('a rewritten plist leaves a role that was turned off at login turned off', async () => {
  const host = await createDarwinStandHost();
  const stand = (mode: string, boot: 'auto' | 'manual' = 'auto') =>
    defineDevStand({
      id: 'off-at-login',
      roles: [
        {
          id: 'window',
          command: { executable: 'bun', args: ['run', 'window'] },
          environment: { MODE: mode },
          boot,
          memoryPause: { mode: 'pausable', reason: 'window' },
        },
      ],
    });
  const base = { repoRoot: host.repoRoot, driver: host.driver };
  const bootCalls = async (run: () => Promise<unknown>) => {
    const from = host.launchctlCalls.length;
    await run();
    return host.launchctlCalls
      .slice(from)
      .map(([command]) => command)
      .filter((command) => command === 'enable' || command === 'disable');
  };
  await upDevStand({ ...base, declaration: stand('one') });
  await downDevStand({ ...base, declaration: stand('one'), persist: true });
  const rewrite = (declaration: ReturnType<typeof stand>) =>
    bootCalls(() => applyDevStand({ ...base, declaration }));
  expect(await rewrite(stand('two'))).toEqual([]);
  /* Controls: what the declaration itself says about login is followed, both ways. */
  expect(await rewrite(stand('two', 'manual'))).toEqual(['disable']);
  expect(await rewrite(stand('two'))).toEqual(['enable']);
  /* Starting the role by hand turns it on at login again, as on Linux. */
  expect(
    await bootCalls(() => upDevStand({ ...base, declaration: stand('two') })),
  ).toEqual(['enable']);
});

test('a port of another program refuses up and restart before launchd is told anything, and a port of the role does not', async () => {
  const held: number[] = [];
  const host = await createDarwinStandHost({ takenPorts: held });
  const declaration = defineDevStand({
    id: 'mac-demo',
    roles: [
      {
        id: 'api',
        command: { executable: 'bun', args: ['run', 'api'] },
        environment: { PORT: '3001' },
        memoryPause: { mode: 'pausable', reason: 'api' },
        readiness: { kind: 'http', url: 'http://127.0.0.1:3001', timeoutMs: 5_000 },
      },
    ],
  });
  const request = { declaration, repoRoot: host.repoRoot, driver: host.driver };
  const changes = () =>
    host.launchctlCalls.filter(([command]) =>
      ['bootstrap', 'bootout', 'kickstart'].includes(command ?? ''),
    );

  held.push(3001);
  for (const run of [upDevStand, restartDevStand]) {
    const refused = await run(request).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'dev-stand-port-taken' });
    expect(String(refused)).toContain('port 3001 of role "api"');
    expect(String(refused)).toContain('lsof -nP -iTCP:3001');
  }
  expect(changes()).toEqual([]);

  /* The stranger is gone; from now on the port is held by the job itself. */
  held.pop();
  expect((await upDevStand(request)).readyRoles).toEqual(['api']);
  held.push(3001);
  expect((await upDevStand(request)).readyRoles).toEqual(['api']);
  expect((await restartDevStand(request)).up.readyRoles).toEqual(['api']);
});

test('a role that reloads is started through its supervisor, which reads its settings from the plist', async () => {
  const host = await createDarwinStandHost();
  const declaration = defineDevStand({
    id: 'mac-demo',
    roles: [
      {
        id: 'api',
        command: { executable: 'bun', args: ['src/index.ts'] },
        memoryPause: { mode: 'pausable', reason: 'api' },
        readiness: { kind: 'http', url: 'http://127.0.0.1:3001', timeoutMs: 5_000 },
        reload: { watch: ['src'], portVariable: 'PORT' },
      },
    ],
  });
  const request = { declaration, repoRoot: host.repoRoot, driver: host.driver };
  expect((await upDevStand(request)).readyRoles).toEqual(['api']);
  const [file] = await readdir(host.launchdAgentsDir);
  const plist = await readFile(path.join(host.launchdAgentsDir, file ?? ''), 'utf8');
  expect(plist).toContain(
    'node_modules/stitchdevkit/release/src/dev-stand/reload-cli.js</string>',
  );
  expect(plist).toContain('<key>DEVKIT_DEV_STAND_RELOAD</key>');
});

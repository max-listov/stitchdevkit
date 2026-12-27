import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { planAppsControlAction } from '../src/apps/console-control.ts';
import {
  appsGroupChildLabels,
  appsRowGroupId,
} from '../src/apps/console-group-identity.ts';
import {
  createAppsConsoleModel,
  reconcileAppsCollection,
} from '../src/apps/console-model.ts';
import { navigateAppsConsole } from '../src/apps/console-navigation.ts';
import { buildVisibleAppsItems } from '../src/apps/console-tree.ts';
import { renderAppsTui } from '../src/apps/tui.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  type DevStandSystemdUnitSnapshot,
} from '../src/dev-stand/host-driver.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import {
  type HostAppRow,
  HostAppRowSchema,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import {
  DEV_STAND_ZERO_RELEASE_SHA,
  loadDevStandPassportsByRoot,
} from '../src/host-apps/dev-stand-discovery.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import type { HostAppsSystemdObservation } from '../src/host-apps/driver-contract.ts';
import { withLaunchdDevStandsObservation } from '../src/host-apps/launchd-dev-stand-observation.ts';
import { readHostAppsPresentationAsset } from '../src/host-apps/presentation.ts';
import { readLocalLaunchdNodeApps } from '../src/node/facade-local-launchd.ts';
import { runQuickRunCli } from '../src/quick-run/cli.ts';
import { renderQuickRunHelpText } from '../src/quick-run/cli-format.ts';
import {
  assertQuickRunProject,
  QuickRunProjectSchema,
  QuickRunRefusal,
  type QuickRunRefusalCode,
} from '../src/quick-run/contract.ts';
import { exportQuickRun } from '../src/quick-run/export.ts';
import { restartQuickRun, startQuickRun } from '../src/quick-run/lifecycle.ts';
import { listQuickRuns, statusQuickRun } from '../src/quick-run/observe.ts';
import { parseQuickRunOwnership } from '../src/quick-run/ownership.ts';
import { renderQuickRunUnit } from '../src/quick-run/render.ts';
import {
  LAUNCHCTL_NO_SUCH_SERVICE,
  type LaunchctlRunner,
} from '../src/supervisor/launchd-managed-agent.ts';
import { parseLaunchdQuickRunOwnership } from '../src/supervisor/launchd-managed-ownership.ts';
import {
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';
import {
  directLaunchdPlist,
  fixtureLaunchdLauncher,
} from './fixtures/direct-launchd-plist.ts';
import {
  makeBaseSnapshot,
  makeFakeDriver,
  makeObservation,
} from './fixtures/host-apps-dev-stands-world.ts';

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

function makePng(seed: number): Buffer {
  const buf = Buffer.alloc(1_024, seed & 0xff);
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
    0x44, 0x52, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x00, 0x08, 0x06, 0x00, 0x00,
    0x00,
  ]);
  header.copy(buf, 0);
  return buf;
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

async function writePassportRepo(
  repoRoot: string,
  project: string,
  options: { withGit?: boolean; pngSeed?: number } = {},
): Promise<{ png: Buffer }> {
  const png = makePng(options.pngSeed ?? 7);
  await mkdir(path.join(repoRoot, 'docs/presentation'), { recursive: true });
  if (options.withGit !== false) {
    await mkdir(path.join(repoRoot, '.git'), { recursive: true });
  }
  await writeFile(path.join(repoRoot, 'docs/presentation/face.png'), png);
  await writeFile(
    path.join(repoRoot, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: `example/${project}`,
        project,
        productName: `${project} product`,
      },
      presentation: {
        version: 1,
        icon: 'lucide:layers',
        asset: 'docs/presentation/face.png',
      },
    }),
  );
  return { png };
}

async function writeQuickRunLaunchdPlist(input: {
  agentsDir: string;
  name: string;
  cwd: string;
  project?: string;
}): Promise<{ label: string; plistPath: string }> {
  const label = quickRunLaunchdLabel(input.name);
  const plistPath = path.join(input.agentsDir, quickRunLaunchdPlistFilename(input.name));
  const logPath = path.join(input.cwd, `${input.name}.log`);
  const xml = await renderManagedLaunchdPlist({
    launcher: null,
    label,
    programArguments: ['/usr/local/bin/bun', 'run', 'dev'],
    workingDirectory: input.cwd,
    homeDir: '/Users/example-user',
    runAtLoad: true,
    keepAlive: true,
    standardOutPath: logPath,
    standardErrorPath: logPath,
  });
  const stamped = stampManagedLaunchdPlist(xml, 'quick-run', {
    name: input.name,
    ...(input.project !== undefined ? { project: input.project } : {}),
    cwd: input.cwd,
    executable: '/usr/local/bin/bun',
    args: ['run', 'dev'],
    env: {},
    envFile: null,
    port: null,
    memoryMb: 512,
    cpuPercent: 100,
    restart: 'on-failure',
    logPath,
  });
  await writeFile(plistPath, stamped.contents, 'utf8');
  return { label, plistPath };
}

function makeQuickRunRow(input: {
  projectId: string;
  alias: string;
  process?: string;
  environment?: string;
  management?: HostAppRow['management'];
  state?: HostAppRow['state'];
  incident?: string | null;
  pid?: number | null;
  cpuPercent?: number | null;
  memoryCurrentBytes?: number | null;
}): HostAppRow {
  const management = input.management ?? 'ad-hoc';
  const environment =
    input.environment ?? (management === 'declared' ? 'development' : 'local');
  const proc = input.process ?? input.alias;
  const capturedAt = '2026-12-19T12:00:00.000Z';
  const cpu = input.cpuPercent === undefined ? 1.5 : input.cpuPercent;
  const mem =
    input.memoryCurrentBytes === undefined ? 64 * 1024 * 1024 : input.memoryCurrentBytes;
  return HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: input.projectId,
      deploymentId: input.alias,
      environment,
      targetId: proc,
    },
    management,
    selector: `${input.projectId}/${input.alias}/${environment}/${proc}`,
    alias: input.alias,
    process: proc,
    state: input.state ?? 'running',
    incident: input.incident ?? null,
    releaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    activeReleaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    binding: null,
    unit:
      management === 'ad-hoc'
        ? `com.stitchdevkit.process.${input.alias}`
        : `${input.alias}-${proc}.service`,
    pid: input.pid === undefined ? 4100 : input.pid,
    uptimeMs: 300_000,
    restarts: 0,
    cpuUsageNSec: 250_000_000,
    cpuUsageNSecExact: '250000000',
    cpuPercent: cpu,
    memoryCurrentBytes: mem,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    metricEvidence: {
      cpuUsageNSec: {
        status: 'measured',
        source: 'launchd-ps',
        capturedAt,
        sampleWindowMs: 1_000,
      },
      cpuPercent: {
        status: cpu === null ? 'unavailable' : 'measured',
        source: 'launchd-ps',
        capturedAt,
        sampleWindowMs: cpu === null ? null : 1_000,
      },
      memoryCurrentBytes: {
        status: mem === null ? 'unavailable' : 'measured',
        source: 'launchd-ps',
        capturedAt,
        sampleWindowMs: null,
      },
      memoryPeakBytes: {
        status: 'unsupported',
        source: 'none',
        capturedAt,
        sampleWindowMs: null,
      },
      memoryHighBytes: {
        status: 'unsupported',
        source: 'none',
        capturedAt,
        sampleWindowMs: null,
      },
      memoryLimitBytes: {
        status: 'unsupported',
        source: 'none',
        capturedAt,
        sampleWindowMs: null,
      },
      tasksCurrent: {
        status: 'unsupported',
        source: 'none',
        capturedAt,
        sampleWindowMs: null,
      },
    },
    contract: 'operator-v1',
  });
}

async function createDarwinHost() {
  const root = await tempRoot.shortRoot('qr-proj-mac-');
  const homeDir = path.join(root, 'home');
  const runtimeDir = path.join(root, 'external-runtime', 'harness');
  const agentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
  const logRoot = path.join(homeDir, 'Library', 'Logs', 'stitchdevkit');
  const policyDir = path.join(homeDir, 'Library', 'Application Support', 'stitchdevkit');
  for (const dir of [root, homeDir, runtimeDir, policyDir]) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
  }
  const scriptFile = path.join(runtimeDir, 'worker.ts');
  await writeFile(scriptFile, 'console.log("ok");\n');
  await chmod(scriptFile, 0o644);

  const jobs = new Map<string, { plistPath: string; pid: number }>();
  const launchctlCalls: string[][] = [];
  let nextPid = 8100;
  const missing = outcome(LAUNCHCTL_NO_SUCH_SERVICE, '', 'no service');
  const forbid = (tool: string) => async () => {
    throw new Error(`unexpected ${tool} call`);
  };

  const runLaunchctl: LaunchctlRunner = async (args) => {
    launchctlCalls.push([...args]);
    const [cmd, target, third] = args;
    if (cmd === 'print' && target === 'gui/501') return outcome(0, 'gui/501 = {\n}\n');
    if (cmd === 'print' && target !== undefined) {
      const job = jobs.get(target);
      if (!job) return missing;
      return outcome(
        0,
        `${target} = {\n\tpath = ${job.plistPath}\n\tstate = running\n\tpid = ${job.pid}\n}\n`,
      );
    }
    if (cmd === 'print-disabled' && target !== undefined) {
      return outcome(0, 'disabled services = {\n}\n');
    }
    if (cmd === 'enable' || cmd === 'disable') return outcome(0);
    if (cmd === 'bootstrap' && target !== undefined && third !== undefined) {
      const label = parsePlistDict(await readFile(third, 'utf8')).get('Label');
      if (label?.kind !== 'string') return outcome(1, '', 'missing Label');
      nextPid += 1;
      jobs.set(`${target}/${label.value}`, { plistPath: third, pid: nextPid });
      return outcome(0);
    }
    if (cmd === 'bootout' && target !== undefined) {
      return jobs.delete(target) ? outcome(0) : missing;
    }
    return outcome(1, '', `unexpected launchctl: ${args.join(' ')}`);
  };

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
    lookupPasswd: forbid('getent passwd'),
    lookupGroup: forbid('getent group'),
    runSystemctl: forbid('systemctl'),
    showUnits: forbid('systemctl show'),
    runJournalctlCapture: forbid('journalctl'),
    runJournalctlFollow: forbid('journalctl -f'),
    sleep: async () => {},
    readLaunchdProcessMetrics: async () => ({
      memoryCurrentBytes: 24 * 1024 * 1024,
      startedAt: '2026-12-19T12:00:00.000Z',
      cpuUsageNSec: 120_000_000,
    }),
    followLogFiles: async () => 0,
    runLaunchctl,
  });

  return { root, homeDir, runtimeDir, agentsDir, driver, launchctlCalls, runLaunchctl };
}

async function createLinuxHost() {
  const root = await tempRoot.shortRoot('qr-proj-linux-');
  const systemdUnitDir = path.join(root, 'etc/systemd/system');
  const policyDir = path.join(root, 'etc/stitchdevkit');
  const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
  const runtimeDir = path.join(root, 'srv/runtime/harness');
  for (const dir of [root, systemdUnitDir, policyDir, stateRoot, runtimeDir]) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
  }
  await chmod(path.join(root, 'srv'), 0o755);
  await chmod(path.join(root, 'srv/runtime'), 0o755);
  const scriptFile = path.join(runtimeDir, 'worker.ts');
  await writeFile(scriptFile, 'console.log("ok");\n');
  await chmod(scriptFile, 0o644);

  const activeUnits = new Set<string>();
  const driver: DevStandHostDriver = createDefaultDevStandHostDriver({
    platform: 'linux',
    systemdUnitDir,
    vendorUnitDirs: [],
    policyDir,
    stateRoot,
    effectiveUid: () => 0,
    which: (name) => (name === 'bun' ? process.execPath : null),
    lookupPasswd: async (name) => ({ name: String(name), uid: 1001, gid: 1001 }),
    lookupGroup: async (name) => ({ name: String(name), gid: 1001 }),
    runSystemctl: async (args) => {
      const cmd = args[0];
      const unit = args.at(-1) ?? '';
      if (cmd === 'enable' && args.includes('--now')) activeUnits.add(unit);
      if (cmd === 'restart') activeUnits.add(unit);
      if (cmd === 'stop' || cmd === 'disable') activeUnits.delete(unit);
      if (cmd === 'is-enabled') return outcome(0, 'enabled\n');
      return outcome(0);
    },
    showUnits: async (units) => {
      const map = new Map<string, DevStandSystemdUnitSnapshot>();
      for (const unit of units) {
        const unitFile = path.join(systemdUnitDir, unit);
        const installed = existsSync(unitFile);
        const running = activeUnits.has(unit);
        map.set(unit, {
          unit,
          loadState: installed ? 'loaded' : 'not-found',
          activeState: running ? 'active' : 'inactive',
          subState: running ? 'running' : 'dead',
          fragmentPath: installed ? unitFile : '',
          mainPid: running ? 9100 : null,
          memoryCurrentBytes: running ? 32 * 1024 * 1024 : null,
        });
      }
      return map;
    },
  });

  return { root, systemdUnitDir, policyDir, runtimeDir, driver };
}

describe('quick-run monorepo passport discovery, --project binding, and apps grouping', () => {
  test('walks upward to monorepo .passport.json for quick-run on Linux and macOS, anchors presentation assets, and enforces security boundaries', async () => {
    const root = await tempRoot('qr-ancestor-passport-');
    const unitDir = path.join(root, 'systemd');
    const agentsDir = path.join(root, 'LaunchAgents');
    const monorepo = path.join(root, 'monorepo');
    const pkgFrontend = path.join(monorepo, 'packages/frontend');
    const pkgHub = path.join(monorepo, 'packages/hub');
    const pkgBad = path.join(monorepo, 'packages/bad');
    const nestedRepo = path.join(monorepo, 'vendor/nested-repo');
    const nestedApi = path.join(nestedRepo, 'packages/api');
    const sharedDir = path.join(monorepo, 'packages/shared-sub');
    const externalDir = path.join(root, 'external/harness');
    for (const dir of [
      unitDir,
      agentsDir,
      pkgFrontend,
      pkgHub,
      pkgBad,
      path.join(nestedRepo, '.git'),
      nestedApi,
      sharedDir,
      externalDir,
    ]) {
      await mkdir(dir, { recursive: true });
    }

    const { png } = await writePassportRepo(monorepo, 'demo-app', { withGit: true });

    // Broken/symlinked .passport.json in child MUST fail closed rather than climbing to monorepo/.passport.json
    const roguePassport = path.join(root, 'rogue.json');
    await writeFile(
      roguePassport,
      JSON.stringify({ identity: { project: 'rogue', repositoryId: 'example/rogue' } }),
    );
    await symlink(roguePassport, path.join(pkgBad, '.passport.json'));

    // Linux systemd units: quick-run in subdirs, broken child, nested git repo, external dir, AND a dev-stand in sharedDir
    await writeFile(
      path.join(unitDir, 'demo-app-frontend.service'),
      renderQuickRunUnit({
        name: 'demo-app-frontend',
        cwd: pkgFrontend,
        declaredExecutable: 'bun',
        resolvedExecutable: '/usr/local/bin/bun',
        args: ['run', 'dev'],
        user: 'svc',
        group: 'svc',
        env: {},
        envFile: null,
        environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
        port: null,
        memoryMb: 512,
        cpuPercent: 100,
        restart: 'on-failure',
      }).contents,
    );
    await writeFile(
      path.join(unitDir, 'demo-app-hub.service'),
      renderQuickRunUnit({
        name: 'demo-app-hub',
        cwd: pkgHub,
        declaredExecutable: 'bun',
        resolvedExecutable: '/usr/local/bin/bun',
        args: ['run', 'hub'],
        user: 'svc',
        group: 'svc',
        env: {},
        envFile: null,
        environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
        port: null,
        memoryMb: 512,
        cpuPercent: 100,
        restart: 'on-failure',
      }).contents,
    );
    await writeFile(
      path.join(unitDir, 'demo-app-bad.service'),
      renderQuickRunUnit({
        name: 'demo-app-bad',
        cwd: pkgBad,
        declaredExecutable: 'bun',
        resolvedExecutable: '/usr/local/bin/bun',
        args: ['run', 'bad'],
        user: 'svc',
        group: 'svc',
        env: {},
        envFile: null,
        environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
        port: null,
        memoryMb: 512,
        cpuPercent: 100,
        restart: 'on-failure',
      }).contents,
    );
    await writeFile(
      path.join(unitDir, 'nested-api.service'),
      renderQuickRunUnit({
        name: 'nested-api',
        cwd: nestedApi,
        declaredExecutable: 'bun',
        resolvedExecutable: '/usr/local/bin/bun',
        args: ['run', 'api'],
        user: 'svc',
        group: 'svc',
        env: {},
        envFile: null,
        environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
        port: null,
        memoryMb: 512,
        cpuPercent: 100,
        restart: 'on-failure',
      }).contents,
    );
    await writeFile(
      path.join(unitDir, 'shared-quick.service'),
      renderQuickRunUnit({
        name: 'shared-quick',
        cwd: sharedDir,
        declaredExecutable: 'bun',
        resolvedExecutable: '/usr/local/bin/bun',
        args: ['run', 'dev'],
        user: 'svc',
        group: 'svc',
        env: {},
        envFile: null,
        environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
        port: null,
        memoryMb: 512,
        cpuPercent: 100,
        restart: 'on-failure',
      }).contents,
    );
    await writeFile(
      path.join(unitDir, 'shared-stand-api.service'),
      ownedByStand(
        [
          '[Unit]',
          'Description=Shared stand',
          '[Service]',
          'ExecStart=/usr/bin/bun run api',
        ],
        'shared-stand',
        'api',
        sharedDir,
      ).contents,
    );
    await writeFile(
      path.join(unitDir, 'ext-harness.service'),
      renderQuickRunUnit({
        name: 'ext-harness',
        cwd: externalDir,
        declaredExecutable: 'bun',
        resolvedExecutable: '/usr/local/bin/bun',
        args: ['run', 'harness'],
        user: 'svc',
        group: 'svc',
        env: {},
        envFile: null,
        environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
        port: null,
        memoryMb: 512,
        cpuPercent: 100,
        restart: 'on-failure',
      }).contents,
    );

    const observations = new Map<string, HostAppsSystemdObservation>([
      [
        'demo-app-frontend.service',
        makeObservation('demo-app-frontend.service', { pid: 101 }),
      ],
      ['demo-app-hub.service', makeObservation('demo-app-hub.service', { pid: 102 })],
      ['demo-app-bad.service', makeObservation('demo-app-bad.service', { pid: 103 })],
      ['nested-api.service', makeObservation('nested-api.service', { pid: 104 })],
      ['shared-quick.service', makeObservation('shared-quick.service', { pid: 105 })],
      [
        'shared-stand-api.service',
        makeObservation('shared-stand-api.service', { pid: 106 }),
      ],
      ['ext-harness.service', makeObservation('ext-harness.service', { pid: 107 })],
    ]);

    const systemdOp = withSystemdDevStandsObservation(
      {
        async snapshot() {
          return makeBaseSnapshot();
        },
        async presentations() {
          return new Map();
        },
      },
      {
        profileFile: path.join(root, 'profile.json'),
        systemdUnitDir: unitDir,
        driver: makeFakeDriver(observations),
        readUptimeSeconds: async () => 500,
      },
    );

    const linuxSnap = await systemdOp.snapshot();
    const byAlias = (alias: string) => linuxSnap.rows.find((row) => row.alias === alias);

    // Positive: monorepo subdirs inherit projectId, repositoryId, and presentation anchored at monorepo root
    const frontendRow = byAlias('demo-app-frontend');
    const hubRow = byAlias('demo-app-hub');
    expect(frontendRow?.identity.projectId).toBe('demo-app');
    expect(frontendRow?.repositoryId).toBe('example/demo-app');
    expect(frontendRow?.presentation?.icon).toBe('lucide:layers');
    expect(frontendRow?.presentation?.asset?.status).toBe('available');
    expect(hubRow?.identity.projectId).toBe('demo-app');
    expect(hubRow?.repositoryId).toBe('example/demo-app');
    expect(hubRow?.selector).not.toBe(frontendRow?.selector);

    // Asset resolution reads the PNG anchored at monorepo root (not inside packages/frontend)
    const presentations = await systemdOp.presentations();
    const assetSha =
      frontendRow?.presentation?.asset?.status === 'available'
        ? frontendRow.presentation.asset.sha256
        : '';
    expect(assetSha).not.toBe('');
    const assetRead = await readHostAppsPresentationAsset(presentations, assetSha);
    expect(assetRead.status).toBe('resolved');
    if (assetRead.status === 'resolved') {
      expect(Buffer.from(assetRead.base64, 'base64').equals(png)).toBe(true);
    }

    // Negative 1: symlinked child .passport.json fails closed (never climbs past broken file)
    const badRow = byAlias('demo-app-bad');
    expect(badRow?.identity.projectId).toBe('demo-app-bad');
    expect(badRow?.repositoryId).toBeUndefined();
    expect(badRow?.presentation?.asset?.status).toBe('unavailable');

    // Negative 2: nested git repo stops upward traversal at vendor/nested-repo/.git
    const nestedRow = byAlias('nested-api');
    expect(nestedRow?.identity.projectId).toBe('nested-api');
    expect(nestedRow?.repositoryId).toBeUndefined();

    // Negative 3: DEV stand in sharedDir does NOT inherit parent passport even while quick-run in sharedDir DOES
    const sharedQuickRow = byAlias('shared-quick');
    const sharedStandRow = byAlias('shared-stand');
    expect(sharedQuickRow?.identity.projectId).toBe('demo-app');
    expect(sharedStandRow?.identity.projectId).toBe('shared-stand');
    expect(sharedStandRow?.repositoryId).toBeUndefined();

    // Negative 4: external directory outside any repository falls back cleanly
    const externalRow = byAlias('ext-harness');
    expect(externalRow?.identity.projectId).toBe('ext-harness');
    expect(externalRow?.repositoryId).toBeUndefined();

    // Warm cache: second load across monorepo subdirs skips redundant presentation asset reads
    const assetModule = await loadOnDemand(
      () => import('../../quality/src/passport-presentation.ts'),
    );
    const assetSpy = spyOn(assetModule, 'readProjectPresentationAsset');
    try {
      const warm = await loadDevStandPassportsByRoot([
        {
          unit: 'demo-app-frontend.service',
          validUnit: true,
          standId: 'demo-app-frontend',
          declaredProjectId: null,
          projectRoot: pkgFrontend,
          roleId: 'demo-app-frontend',
          timer: null,
          management: 'ad-hoc',
          environment: 'local',
        },
        {
          unit: 'demo-app-hub.service',
          validUnit: true,
          standId: 'demo-app-hub',
          declaredProjectId: null,
          projectRoot: pkgHub,
          roleId: 'demo-app-hub',
          timer: null,
          management: 'ad-hoc',
          environment: 'local',
        },
      ]);
      expect(warm.get(pkgFrontend)?.projectId).toBe('demo-app');
      expect(warm.get(pkgHub)?.projectId).toBe('demo-app');
      expect(assetSpy).toHaveBeenCalledTimes(0);
    } finally {
      assetSpy.mockRestore();
    }

    // macOS launchd observation + readLocalLaunchdNodeApps parity
    const pFront = await writeQuickRunLaunchdPlist({
      agentsDir,
      name: 'demo-app-frontend',
      cwd: pkgFrontend,
    });
    const pHub = await writeQuickRunLaunchdPlist({
      agentsDir,
      name: 'demo-app-hub',
      cwd: pkgHub,
    });
    const pHarness = await writeQuickRunLaunchdPlist({
      agentsDir,
      name: 'demo-app-harness',
      cwd: externalDir,
      project: 'demo-app',
    });
    const plistMap = new Map<string, { plistPath: string; pid: number }>([
      [`gui/501/${pFront.label}`, { plistPath: pFront.plistPath, pid: 5011 }],
      [`gui/501/${pHub.label}`, { plistPath: pHub.plistPath, pid: 5012 }],
      [`gui/501/${pHarness.label}`, { plistPath: pHarness.plistPath, pid: 5013 }],
    ]);
    const runLaunchctl: LaunchctlRunner = async (args) => {
      const [cmd, target] = args;
      if (cmd === 'print' && target === 'gui/501') return outcome(0, 'gui/501 = {\n}\n');
      const found = target !== undefined ? plistMap.get(target) : undefined;
      if (cmd === 'print' && found) {
        return outcome(
          0,
          `${target} = {\n\tpath = ${found.plistPath}\n\tstate = running\n\tpid = ${found.pid}\n}\n`,
        );
      }
      return outcome(LAUNCHCTL_NO_SUCH_SERVICE, '', 'no service');
    };

    const launchdOp = withLaunchdDevStandsObservation(
      {
        async snapshot() {
          return makeBaseSnapshot();
        },
        async presentations() {
          return new Map();
        },
      },
      {
        launchdAgentsDir: agentsDir,
        uid: 501,
        domain: 'gui/501',
        runLaunchctl,
        readProcessMetrics: async () => ({
          memoryCurrentBytes: 16 * 1024 * 1024,
          startedAt: '2026-12-19T12:00:00.000Z',
          cpuUsageNSec: 50_000_000,
        }),
      },
    );
    const macSnap = await launchdOp.snapshot();
    expect(macSnap.rows).toHaveLength(3);
    expect(macSnap.rows.every((row) => row.identity.projectId === 'demo-app')).toBe(true);
    expect(
      macSnap.rows.find((row) => row.alias === 'demo-app-frontend')?.repositoryId,
    ).toBe('example/demo-app');
    expect(
      macSnap.rows.find((row) => row.alias === 'demo-app-harness')?.repositoryId,
    ).toBeUndefined();

    const macAssetRead = await readHostAppsPresentationAsset(
      await launchdOp.presentations(),
      assetSha,
    );
    expect(macAssetRead.status).toBe('resolved');

    const localFacade = await readLocalLaunchdNodeApps(
      {},
      {
        launchdAgentsDir: agentsDir,
        launchdDomain: 'gui/501',
        launchdUid: 501,
        runLaunchctl,
        readProcessMetrics: async () => ({
          memoryCurrentBytes: 16 * 1024 * 1024,
          startedAt: '2026-12-19T12:00:00.000Z',
          cpuUsageNSec: 50_000_000,
        }),
      },
    );
    expect(localFacade.status).toBe('ok');
    if (localFacade.status === 'ok') {
      expect(localFacade.apps.every((app) => app.projectId === 'demo-app')).toBe(true);
      expect(
        localFacade.apps.find((app) => app.alias === 'demo-app-hub')?.repositoryId,
      ).toBe('example/demo-app');
    }
  });

  test('supports --project on Linux systemd and macOS launchd with backward compatibility, override precedence, and fail-closed validation', async () => {
    expect(renderQuickRunHelpText()).toContain('--project <id>');
    for (const valid of ['demo', 'demo-app', 'app2', 'a']) {
      expect(QuickRunProjectSchema.safeParse(valid).success).toBe(true);
      expect(assertQuickRunProject(valid)).toBe(valid);
    }
    for (const invalid of [
      '',
      'Demo',
      'has_underscore',
      'has.dot',
      '../bad',
      'a'.repeat(65),
    ]) {
      expect(QuickRunProjectSchema.safeParse(invalid).success).toBe(false);
      expect(() => assertQuickRunProject(invalid)).toThrow(QuickRunRefusal);
    }

    // Linux systemd lifecycle + CLI + observation override
    const linux = await createLinuxHost();
    const otherRepo = path.join(linux.root, 'other-repo');
    await writePassportRepo(otherRepo, 'other-project', { withGit: true });
    await chmod(otherRepo, 0o755);
    await writeFile(path.join(otherRepo, 'worker.ts'), 'console.log("ok");\n');
    await chmod(path.join(otherRepo, 'worker.ts'), 0o644);

    const linuxBase = await startQuickRun({
      name: 'ext-worker',
      command: ['./worker.ts'],
      cwd: linux.runtimeDir,
      user: 'svc',
      group: 'svc',
      driver: linux.driver,
    });
    const linuxUnitPath = path.join(linux.systemdUnitDir, 'ext-worker.service');
    const linuxBaseText = await readFile(linuxUnitPath, 'utf8');
    expect(linuxBaseText).not.toContain('Project=');
    expect(parseQuickRunOwnership(linuxBaseText)?.project).toBeUndefined();
    expect('project' in linuxBase.process).toBe(false);

    const linuxCliOut: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: linux.runtimeDir,
        args: [
          'run',
          '--name',
          'ext-worker',
          '--project',
          'demo-app',
          '--user',
          'svc',
          '--group',
          'svc',
          '--json',
          './worker.ts',
        ],
        driver: linux.driver,
        write: (line) => linuxCliOut.push(line),
      }),
    ).toBe(0);
    const linuxUpdated = JSON.parse(linuxCliOut.join('\n'));
    expect(linuxUpdated.action).toBe('updated');
    expect(linuxUpdated.process.project).toBe('demo-app');
    const linuxWithProjectText = await readFile(linuxUnitPath, 'utf8');
    expect(linuxWithProjectText).toContain('Project="demo-app"');
    expect(parseQuickRunOwnership(linuxWithProjectText)?.project).toBe('demo-app');
    expect(
      parseQuickRunOwnership(
        linuxWithProjectText.replace('Project="demo-app"', 'Project="INVALID_ID"'),
      ),
    ).toBeNull();

    // Explicit --project overrides differing .passport.json in cwd
    await startQuickRun({
      name: 'override-worker',
      project: 'demo-app',
      command: ['./worker.ts'],
      cwd: otherRepo,
      user: 'svc',
      group: 'svc',
      driver: linux.driver,
    });
    const linuxOp = withSystemdDevStandsObservation(
      {
        async snapshot() {
          return makeBaseSnapshot();
        },
      },
      {
        profileFile: path.join(linux.policyDir, 'profile.json'),
        systemdUnitDir: linux.systemdUnitDir,
        driver: makeFakeDriver(
          new Map([
            ['ext-worker.service', makeObservation('ext-worker.service', { pid: 201 })],
            [
              'override-worker.service',
              makeObservation('override-worker.service', { pid: 202 }),
            ],
          ]),
        ),
        readUptimeSeconds: async () => 500,
      },
    );
    const linuxSnap = await linuxOp.snapshot();
    expect(
      linuxSnap.rows.find((row) => row.alias === 'ext-worker')?.identity.projectId,
    ).toBe('demo-app');
    expect(
      linuxSnap.rows.find((row) => row.alias === 'override-worker')?.identity.projectId,
    ).toBe('demo-app');

    // Status text + export warning + removing --project restores exact baseline bytes
    const linuxStatusLines: string[] = [];
    await runQuickRunCli({
      cwd: linux.runtimeDir,
      args: ['status', 'ext-worker'],
      driver: linux.driver,
      write: (line) => linuxStatusLines.push(line),
    });
    expect(linuxStatusLines.join('\n')).toContain('project=demo-app');
    const linuxExport = await exportQuickRun({
      name: 'ext-worker',
      driver: linux.driver,
    });
    expect(
      linuxExport.warnings.some((warning) => warning.includes('project "demo-app"')),
    ).toBe(true);

    const linuxCleared = await startQuickRun({
      name: 'ext-worker',
      command: ['./worker.ts'],
      cwd: linux.runtimeDir,
      user: 'svc',
      group: 'svc',
      driver: linux.driver,
    });
    expect(linuxCleared.contentSha256).toBe(linuxBase.contentSha256);
    expect(await readFile(linuxUnitPath, 'utf8')).toBe(linuxBaseText);

    // macOS launchd lifecycle + CLI + migration + legacy compatibility + refusal
    const mac = await createDarwinHost();
    const plistPath = path.join(mac.agentsDir, quickRunLaunchdPlistFilename('harness'));

    const macBase = await startQuickRun({
      name: 'harness',
      command: ['./worker.ts'],
      cwd: mac.runtimeDir,
      driver: mac.driver,
    });
    const macBaseXml = await readFile(plistPath, 'utf8');
    expect(parseLaunchdQuickRunOwnership(macBaseXml)?.project).toBeUndefined();
    expect('project' in macBase.process).toBe(false);

    const callsBefore = mac.launchctlCalls.length;
    const macCliOut: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: mac.runtimeDir,
        args: [
          'run',
          '--name',
          'harness',
          '--project',
          'demo-app',
          '--json',
          './worker.ts',
        ],
        driver: mac.driver,
        write: (line) => macCliOut.push(line),
      }),
    ).toBe(0);
    const macUpdated = JSON.parse(macCliOut.join('\n'));
    expect(macUpdated.action).toBe('updated');
    expect(macUpdated.process.project).toBe('demo-app');
    const opsAfter = mac.launchctlCalls.slice(callsBefore).map((call) => call[0]);
    expect(opsAfter).toContain('bootout');
    expect(opsAfter).toContain('bootstrap');

    const macWithProjectXml = await readFile(plistPath, 'utf8');
    expect(parseLaunchdQuickRunOwnership(macWithProjectXml)?.project).toBe('demo-app');
    expect((await statusQuickRun({ name: 'harness', driver: mac.driver })).project).toBe(
      'demo-app',
    );
    expect((await listQuickRuns({ driver: mac.driver }))[0]?.project).toBe('demo-app');

    // Direct-to-signed migration preserves project metadata
    const directXml = directLaunchdPlist(
      macWithProjectXml,
      'quick-run',
      fixtureLaunchdLauncher(mac.homeDir),
    );
    await writeFile(plistPath, directXml, { mode: 0o600 });
    await restartQuickRun({ name: 'harness', driver: mac.driver });
    expect(await readFile(plistPath, 'utf8')).toBe(macWithProjectXml);

    // Invalid marker project value fails closed as unowned
    const markerMatch = /<!-- stitchdevkit-quick-run:v1:([A-Za-z0-9+/=]+) -->/u.exec(
      macWithProjectXml,
    );
    expect(markerMatch?.[1]).toBeDefined();
    if (markerMatch?.[1]) {
      const payload = JSON.parse(Buffer.from(markerMatch[1], 'base64').toString('utf8'));
      const badPayload = { ...payload, project: 'Bad_Project' };
      const badXml = macWithProjectXml.replace(
        markerMatch[0],
        `<!-- stitchdevkit-quick-run:v1:${Buffer.from(JSON.stringify(badPayload), 'utf8').toString('base64')} -->`,
      );
      expect(parseLaunchdQuickRunOwnership(badXml)).toBeNull();
    }

    // Clearing --project restores exact baseline plist bytes and SHA
    const macCleared = await startQuickRun({
      name: 'harness',
      command: ['./worker.ts'],
      cwd: mac.runtimeDir,
      driver: mac.driver,
    });
    expect(macCleared.contentSha256).toBe(macBase.contentSha256);
    expect(await readFile(plistPath, 'utf8')).toBe(macBaseXml);

    await expectRefusal(
      () =>
        runQuickRunCli({
          cwd: mac.runtimeDir,
          args: ['run', '--name', 'harness', '--project', 'Bad_Id', './worker.ts'],
          driver: mac.driver,
          write: () => {},
        }),
      'quick-run-args-invalid',
    );
  });

  test('groups quick-run processes by projectId in devkit apps TUI with distinct child labels, collision safety, inspector, actions, and footer counts', () => {
    const demoFrontend = makeQuickRunRow({
      projectId: 'demo-app',
      alias: 'demo-app-frontend',
    });
    const demoHub = makeQuickRunRow({
      projectId: 'demo-app',
      alias: 'demo-app-hub',
      state: 'failed',
      incident: 'exit-code-1',
      pid: null,
    });
    const demoAgent = makeQuickRunRow({
      projectId: 'demo-app',
      alias: 'demo-app-agent',
    });
    const voiceDesktop = makeQuickRunRow({
      projectId: 'voice-app',
      alias: 'voice-app-desktop',
    });
    const voiceMobile = makeQuickRunRow({
      projectId: 'voice-app',
      alias: 'voice-app-mobile',
    });
    const soloRow = makeQuickRunRow({
      projectId: 'solo-proj',
      alias: 'solo-tool',
    });

    const rows = [demoFrontend, demoHub, demoAgent, voiceDesktop, voiceMobile, soloRow];
    const items = buildVisibleAppsItems(rows, { grouped: true, groupBy: 'alias' });

    // 2 groups (demo-app + 3 children, voice-app + 2 children) + 1 standalone row = 8 visible items
    expect(items).toHaveLength(8);
    expect(items[0]?.kind).toBe('group');
    if (items[0]?.kind === 'group') {
      expect(items[0].group.alias).toBe('demo-app');
      expect(items[0].group.rows).toHaveLength(3);
    }
    const demoChildren = items.filter(
      (item) => item.kind === 'row' && item.parentAlias === 'demo-app',
    );
    expect(
      demoChildren.map((item) => (item.kind === 'row' ? item.childLabel : '')),
    ).toEqual(['frontend', 'hub', 'agent']);

    // Standalone single-process quick-run remains a 1-line row without a group header
    const last = items.at(-1);
    expect(last?.kind).toBe('row');
    if (last?.kind === 'row') {
      expect(last.parentAlias).toBeNull();
      expect(last.row.alias).toBe('solo-tool');
    }

    // Collision safety: two rows that would both shorten to "hub" keep full distinct aliases
    const collisionA = makeQuickRunRow({ projectId: 'demo-app', alias: 'demo-app-hub' });
    const collisionB = makeQuickRunRow({ projectId: 'demo-app', alias: 'hub' });
    const unprefixed = makeQuickRunRow({ projectId: 'demo-app', alias: 'extra-worker' });
    const exactSelf = makeQuickRunRow({ projectId: 'demo-app', alias: 'demo-app' });
    const collisionLabels = appsGroupChildLabels(
      [collisionA, collisionB, unprefixed, exactSelf],
      'demo-app',
    );
    expect(collisionLabels.get(collisionA.selector)).toBe('demo-app-hub');
    expect(collisionLabels.get(collisionB.selector)).toBe('hub');
    expect(collisionLabels.get(unprefixed.selector)).toBe('extra-worker');
    expect(collisionLabels.get(exactSelf.selector)).toBe('demo-app');

    // Canonical group key matches across tree and footer
    expect(new Set(rows.map((r) => appsRowGroupId(r, 'alias'))).size).toBe(3);

    const snapshot: HostAppsSnapshot = HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v4',
      capturedAt: '2026-12-19T12:00:00.000Z',
      catalogRevision: 1,
      revisionSha256: 'b'.repeat(64),
      outcome: 'ok',
      node: {
        nodeId: 'local-mac',
        assignedAt: '2026-12-19T00:00:00.000Z',
      },
      rows,
      errors: [],
    });

    const model = createAppsConsoleModel(170, 28);
    model.inventory = 'ready';
    reconcileAppsCollection(model, snapshot);

    const frame = Bun.stripANSI(renderAppsTui(model));
    expect(frame).toContain('▼ demo-app');
    expect(frame).toContain('3 procs');
    expect(frame).toContain('├─ frontend');
    expect(frame).toContain('├─ hub');
    expect(frame).toContain('└─ agent');
    expect(frame).toContain('▼ voice-app');
    expect(frame).toContain('├─ desktop');
    expect(frame).toContain('└─ mobile');
    expect(frame).toContain('solo-tool');
    expect(frame).not.toContain('solo-tool/process');
    expect(frame).not.toContain('solo-tool/solo-tool');
    expect(frame).toContain('6 procs · 3 apps · grouped');
    expect(frame).toContain('PROCESSES');
    expect(frame).toContain('hub: exit-code-1');
    expect(frame).not.toContain('├─ process');
    expect(frame).not.toContain('└─ process');
    expect(frame).not.toContain('quick-run');

    // Group control confirmation shows distinct process names, and journal target records aliases
    const plannedRestart = planAppsControlAction(model, 'restart');
    expect(plannedRestart.kind).toBe('ready');
    if (plannedRestart.kind === 'ready') {
      expect(plannedRestart.pending.summary).toBe(
        'Restart demo-app (3 processes: frontend, hub, agent)',
      );
      expect(plannedRestart.pending.execution.kind).toBe('units');
      if (plannedRestart.pending.execution.kind === 'units') {
        expect(plannedRestart.pending.execution.target).toEqual({
          kind: 'ad-hoc',
          id: 'demo-app',
          roles: ['demo-app-frontend', 'demo-app-hub', 'demo-app-agent'],
          units: [
            'com.stitchdevkit.process.demo-app-frontend',
            'com.stitchdevkit.process.demo-app-hub',
            'com.stitchdevkit.process.demo-app-agent',
          ],
        });
      }
    }

    // Folding with Space collapses group; toggling flat with g shows all 6 rows flat
    navigateAppsConsole(model, { type: 'text', text: ' ' });
    const foldedFrame = Bun.stripANSI(renderAppsTui(model));
    expect(foldedFrame).toContain('▶ demo-app');
    expect(foldedFrame).not.toContain('├─ frontend');

    navigateAppsConsole(model, { type: 'text', text: 'g' });
    const flatFrame = Bun.stripANSI(renderAppsTui(model));
    expect(flatFrame).toContain('6 matches · flat');
    expect(flatFrame).toContain('demo-app-frontend');
    expect(flatFrame).not.toContain('demo-app-frontend/process');
    expect(flatFrame).not.toContain('demo-app-frontend/demo-app-frontend');
  });
});

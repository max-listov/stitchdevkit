import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { withLaunchdDevStandsObservation } from '../src/host-apps/launchd-dev-stand-observation.ts';
import { createInstalledHostAppsOperator } from '../src/host-apps/runtime.ts';
import {
  HostAppsSnapshotV2Schema,
  hostAppsSnapshotV2,
} from '../src/host-apps/snapshot-v2.ts';
import {
  LAUNCHCTL_NO_SUCH_SERVICE,
  type LaunchctlRunner,
} from '../src/supervisor/launchd-managed-agent.ts';
import type { LaunchdProcessMetrics } from '../src/supervisor/launchd-managed-inspect.ts';
import {
  devStandLaunchdLabel,
  devStandLaunchdPlistFilename,
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';
import {
  createProjectWithPassport,
  makeBaseSnapshot,
} from './fixtures/host-apps-dev-stands-world.ts';

const tempRoot = temporaryRoots();
const encoder = new TextEncoder();

function outcome(exitCode: number | null, stdout = '', stderr = ''): CommandOutcome {
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: encoder.encode(stdout),
    stderr: encoder.encode(stderr),
  };
}

function launchctlPrintOutput(input: {
  domain: string;
  label: string;
  plistPath: string;
  state: string;
  jobState?: string;
  pid?: number;
  lastExitCode?: string;
}): string {
  const lines = [
    `${input.domain}/${input.label} = {`,
    `\tpath = ${input.plistPath}`,
    `\tstate = ${input.state}`,
    ...(input.jobState !== undefined ? [`\tjob state = ${input.jobState}`] : []),
    ...(input.pid !== undefined ? [`\tpid = ${input.pid}`] : []),
    ...(input.lastExitCode !== undefined
      ? [`\tlast exit code = ${input.lastExitCode}`]
      : []),
    '}',
  ];
  return `${lines.join('\n')}\n`;
}

async function writeQuickRunPlist(
  agentsDir: string,
  name: string,
  cwd: string,
  filename?: string,
): Promise<{ label: string; plistPath: string; contents: string }> {
  const label = quickRunLaunchdLabel(name);
  const plistPath = path.join(agentsDir, filename ?? quickRunLaunchdPlistFilename(name));
  const logPath = path.join(cwd, `${name}.log`);
  const xml = await renderManagedLaunchdPlist({
    launcher: null,
    label,
    programArguments: ['/usr/local/bin/bun', 'run', 'dev'],
    workingDirectory: cwd,
    homeDir: '/Users/example-user',
    runAtLoad: true,
    keepAlive: true,
    standardOutPath: logPath,
    standardErrorPath: logPath,
  });
  const stamped = stampManagedLaunchdPlist(xml, 'quick-run', {
    name,
    cwd,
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
  return { label, plistPath, contents: stamped.contents };
}

async function writeDevStandPlist(
  agentsDir: string,
  standId: string,
  role: string,
  unit: string,
  root: string,
  kind: 'service' | 'job' | 'scheduled',
): Promise<{ label: string; plistPath: string; contents: string }> {
  const label = devStandLaunchdLabel(unit);
  const plistPath = path.join(agentsDir, devStandLaunchdPlistFilename(unit));
  const logPath = path.join(root, `${role}.log`);
  const xml = await renderManagedLaunchdPlist({
    launcher: null,
    label,
    programArguments: ['/usr/local/bin/bun', 'run', role],
    workingDirectory: root,
    homeDir: '/Users/example-user',
    runAtLoad: kind !== 'scheduled',
    keepAlive: kind === 'service',
    ...(kind === 'scheduled' ? { schedule: { everyMs: 300_000 } } : {}),
    standardOutPath: logPath,
    standardErrorPath: logPath,
  });
  const stamped = stampManagedLaunchdPlist(xml, 'dev-stand', {
    id: standId,
    role,
    root,
    unit,
    kind,
    logPath,
  });
  await writeFile(plistPath, stamped.contents, 'utf8');
  return { label, plistPath, contents: stamped.contents };
}

describe('native macOS launchd discovery and live observation in host-apps', () => {
  test('createInstalledHostAppsOperator observes quick-run and multi-role DEV stands with warmup, presentations, and v2 projection', async () => {
    const root = await tempRoot('launchd-host-apps-');
    const homeDir = path.join(root, 'Users', 'example-user');
    const profileDir = path.join(
      homeDir,
      'Library/Application Support/StitchDevKit/apps',
    );
    const stateRoot = path.join(profileDir, 'state');
    const agentsDir = path.join(homeDir, 'Library/LaunchAgents');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(agentsDir, { recursive: true });

    const profileFile = path.join(profileDir, 'profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'launchd',
        nodeId: 'mac-workstation',
        environment: 'development',
        stateRoot,
      })}\n`,
    );

    const projectRoot = await createProjectWithPassport(root, 'demo-shop');
    const quickRunDir = path.join(root, 'quick-run-cwd');
    await mkdir(quickRunDir, { recursive: true });

    const qr = await writeQuickRunPlist(agentsDir, 'scratch-worker', quickRunDir);
    const roles = {
      api: await writeDevStandPlist(
        agentsDir,
        'demo-shop-dev',
        'api',
        'demo-shop-api-dev.service',
        projectRoot,
        'service',
      ),
      worker: await writeDevStandPlist(
        agentsDir,
        'demo-shop-dev',
        'worker',
        'demo-shop-worker-dev.service',
        projectRoot,
        'service',
      ),
      crasher: await writeDevStandPlist(
        agentsDir,
        'demo-shop-dev',
        'crasher',
        'demo-shop-crasher-dev.service',
        projectRoot,
        'service',
      ),
      spawner: await writeDevStandPlist(
        agentsDir,
        'demo-shop-dev',
        'spawner',
        'demo-shop-spawner-dev.service',
        projectRoot,
        'service',
      ),
      brokenSpawn: await writeDevStandPlist(
        agentsDir,
        'demo-shop-dev',
        'broken-spawn',
        'demo-shop-broken-spawn-dev.service',
        projectRoot,
        'service',
      ),
      migrate: await writeDevStandPlist(
        agentsDir,
        'demo-shop-dev',
        'migrate',
        'demo-shop-migrate-dev.service',
        projectRoot,
        'job',
      ),
      cron: await writeDevStandPlist(
        agentsDir,
        'demo-shop-dev',
        'cron',
        'demo-shop-cron-dev.service',
        projectRoot,
        'scheduled',
      ),
    };

    const domain = 'gui/501';
    const printOk = (
      agent: { label: string; plistPath: string },
      extra: { state: string; jobState?: string; pid?: number; lastExitCode?: string },
    ): [string, CommandOutcome] => [
      `${domain}/${agent.label}`,
      outcome(0, launchctlPrintOutput({ domain, ...agent, ...extra })),
    ];
    const serviceOutputs = new Map<string, CommandOutcome>([
      printOk(qr, { state: 'running', pid: 4101 }),
      printOk(roles.api, { state: 'running', pid: 4102 }),
      [`${domain}/${roles.worker.label}`, outcome(LAUNCHCTL_NO_SUCH_SERVICE)],
      printOk(roles.crasher, { state: 'waiting', lastExitCode: '1' }),
      printOk(roles.spawner, { state: 'spawning' }),
      printOk(roles.brokenSpawn, { state: 'waiting', jobState: 'spawn failed' }),
      printOk(roles.migrate, { state: 'waiting', lastExitCode: '0' }),
      printOk(roles.cron, { state: 'waiting', lastExitCode: '(never exited)' }),
    ]);

    const runLaunchctl: LaunchctlRunner = async (args) => {
      if (args[0] === 'print' && args[1] === domain)
        return outcome(0, `${domain} = {}\n`);
      if (args[0] === 'print' && args[1] !== undefined) {
        return serviceOutputs.get(args[1]) ?? outcome(LAUNCHCTL_NO_SUCH_SERVICE);
      }
      return outcome(1, '', `unexpected args: ${args.join(' ')}`);
    };

    const metricCalls = new Map<number, number>();
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const readProcessMetrics = async (pid: number): Promise<LaunchdProcessMetrics> => {
      const count = (metricCalls.get(pid) ?? 0) + 1;
      metricCalls.set(pid, count);
      return {
        memoryCurrentBytes: pid === 4101 ? 64 * 1024 * 1024 : 128 * 1024 * 1024,
        startedAt,
        cpuUsageNSec: 1_000_000_000 + (count - 1) * 125_000_000,
      };
    };

    const operator = await createInstalledHostAppsOperator({
      profileFile,
      platform: 'darwin',
      launchdUid: 501,
      launchdRunLaunchctl: runLaunchctl,
      launchdReadProcessMetrics: readProcessMetrics,
    });

    const snapshot = await operator.snapshot();
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.rows).toHaveLength(8);
    const bySelector = new Map(snapshot.rows.map((row) => [row.selector, row]));

    const qrRow = bySelector.get('scratch-worker/scratch-worker/local/scratch-worker');
    expect(qrRow?.management).toBe('ad-hoc');
    expect(qrRow?.state).toBe('running');
    expect(qrRow?.unit).toBe(qr.label);
    expect(qrRow?.pid).toBe(4101);
    expect(qrRow?.uptimeMs).toBeGreaterThan(0);
    expect(qrRow?.restarts).toBeNull();
    expect(qrRow?.memoryCurrentBytes).toBe(64 * 1024 * 1024);
    expect(qrRow?.metricEvidence.memoryCurrentBytes.status).toBe('measured');
    expect(qrRow?.metricEvidence.memoryCurrentBytes.source).toBe('launchd-ps');
    expect(qrRow?.cpuUsageNSec).toBe(1_125_000_000);
    expect(qrRow?.cpuUsageNSecExact).toBe('1125000000');
    expect(qrRow?.metricEvidence.cpuUsageNSec.source).toBe('launchd-ps');
    expect(qrRow?.metricEvidence.cpuPercent.status).toBe('measured');
    expect(qrRow?.metricEvidence.cpuPercent.source).toBe('launchd-ps');
    expect(qrRow?.cpuPercent).toBeGreaterThan(0);
    expect([
      qrRow?.memoryPeakBytes,
      qrRow?.memoryHighBytes,
      qrRow?.memoryLimitBytes,
      qrRow?.tasksCurrent,
    ]).toEqual([null, null, null, null]);
    expect([
      qrRow?.metricEvidence.memoryPeakBytes.status,
      qrRow?.metricEvidence.memoryLimitBytes.status,
      qrRow?.metricEvidence.tasksCurrent.status,
    ]).toEqual(['unsupported', 'unsupported', 'unsupported']);

    const apiRow = bySelector.get('demo-shop/demo-shop-dev/development/api');
    expect(apiRow?.state).toBe('running');
    expect(apiRow?.unit).toBe(roles.api.label);
    expect(apiRow?.pid).toBe(4102);
    expect(apiRow?.repositoryId).toBe('example/demo-shop');
    expect(apiRow?.presentation?.icon).toBe('lucide:sparkles');
    expect(apiRow?.presentation?.asset?.status).toBe('available');
    expect(apiRow?.metricEvidence.cpuPercent.status).toBe('measured');

    const dev = (role: string) =>
      bySelector.get(`demo-shop/demo-shop-dev/development/${role}`);
    expect([dev('worker')?.state, dev('worker')?.incident]).toEqual(['stopped', null]);
    expect([dev('crasher')?.state, dev('crasher')?.incident]).toEqual([
      'failed',
      'exit-code-1',
    ]);
    expect(dev('spawner')?.state).toBe('starting');
    expect([dev('broken-spawn')?.state, dev('broken-spawn')?.incident]).toEqual([
      'failed',
      'spawn-failed',
    ]);
    expect([
      dev('migrate')?.state,
      dev('migrate')?.pid,
      dev('migrate')?.incident,
    ]).toEqual(['running', null, null]);
    expect([dev('cron')?.state, dev('cron')?.incident]).toEqual(['scheduled', null]);

    const presentations = await operator.presentations();
    const demoPres = presentations.get(
      'demo-shop/demo-shop-dev/development',
    )?.presentation;
    expect(demoPres?.icon).toBe('lucide:sparkles');
    expect(demoPres?.asset?.status).toBe('available');

    const projectedV2 = HostAppsSnapshotV2Schema.parse(hostAppsSnapshotV2(snapshot));
    expect(
      projectedV2.rows.find(
        (row) => row.selector === 'demo-shop/demo-shop-dev/development/cron',
      )?.state,
    ).toBe('running');
    expect(
      projectedV2.rows.find(
        (row) => row.selector === 'scratch-worker/scratch-worker/local/scratch-worker',
      )?.metricEvidence.cpuPercent.source,
    ).toBe('none');
  });

  test('ignores tampered, mismatched-filename, foreign, reserved, and symlinked plists safely', async () => {
    const root = await tempRoot('launchd-ignore-');
    const agentsDir = path.join(root, 'LaunchAgents');
    const cwd = path.join(root, 'app');
    await mkdir(agentsDir, { recursive: true });
    await mkdir(cwd, { recursive: true });

    const good = await writeQuickRunPlist(agentsDir, 'good-proc', cwd);
    const tampered = await writeQuickRunPlist(agentsDir, 'tampered-proc', cwd);
    await writeFile(
      tampered.plistPath,
      tampered.contents.replace('/usr/local/bin/bun', '/usr/local/bin/evil'),
      'utf8',
    );
    await writeQuickRunPlist(
      agentsDir,
      'other-proc',
      cwd,
      quickRunLaunchdPlistFilename('renamed-proc'),
    );
    const emptyPlist =
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict></dict></plist>\n';
    await writeFile(path.join(agentsDir, 'com.example.foreign.plist'), emptyPlist);
    await writeFile(
      path.join(agentsDir, 'com.stitchdevkit.dev.unsigned.plist'),
      emptyPlist,
    );
    await writeFile(
      path.join(agentsDir, 'com.stitchdevkit.process.corrupt.plist'),
      '{bad',
    );
    await writeQuickRunPlist(agentsDir, 'stitchdevkit-helper', cwd);
    await writeDevStandPlist(
      agentsDir,
      'stitchwire-agent',
      'api',
      'stitchwire-agent.service',
      cwd,
      'service',
    );
    await symlink(
      good.plistPath,
      path.join(agentsDir, quickRunLaunchdPlistFilename('symlinked-proc')),
    );

    const observed = withLaunchdDevStandsObservation(
      { snapshot: async () => makeBaseSnapshot() },
      {
        launchdAgentsDir: agentsDir,
        domain: 'gui/501',
        runLaunchctl: async () => outcome(LAUNCHCTL_NO_SUCH_SERVICE),
      },
    );
    const snapshot = await observed.snapshot();
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.rows.map((row) => row.unit)).toEqual([good.label]);
    expect(snapshot.rows[0]?.state).toBe('stopped');
  });

  test('degrades honestly on launchctl print errors and unreadable LaunchAgents dirs without fabricating zeroes', async () => {
    const root = await tempRoot('launchd-errors-');
    const agentsDir = path.join(root, 'LaunchAgents');
    const cwd = path.join(root, 'app');
    await mkdir(agentsDir, { recursive: true });
    await mkdir(cwd, { recursive: true });

    const broken = await writeQuickRunPlist(agentsDir, 'broken-agent', cwd);
    const baseOperator = { snapshot: async () => makeBaseSnapshot() };
    const observed = withLaunchdDevStandsObservation(baseOperator, {
      launchdAgentsDir: agentsDir,
      domain: 'gui/501',
      runLaunchctl: async () => outcome(1, '', 'launchctl permission denied'),
    });

    const degraded = await observed.snapshot();
    expect(degraded.outcome).toBe('degraded');
    expect(degraded.errors).toEqual([
      {
        deployment: 'broken-agent/broken-agent/local',
        outcome: 'observation-failed',
      },
    ]);
    const row = degraded.rows[0];
    expect(row?.unit).toBe(broken.label);
    expect(row?.state).toBe('observer-unknown');
    expect(row?.incident).toBe('observation-failed');
    expect([
      row?.pid,
      row?.memoryCurrentBytes,
      row?.cpuUsageNSec,
      row?.cpuPercent,
    ]).toEqual([null, null, null, null]);
    expect(row?.metricEvidence.memoryCurrentBytes.status).toBe('observer-failed');
    expect(row?.metricEvidence.memoryCurrentBytes.source).toBe('launchd-ps');
    expect(row?.metricEvidence.cpuPercent.status).toBe('observer-failed');
    expect(row?.metricEvidence.cpuPercent.source).toBe('launchd-ps');

    const absentSnap = await withLaunchdDevStandsObservation(baseOperator, {
      launchdAgentsDir: path.join(root, 'does-not-exist'),
      domain: 'gui/501',
      runLaunchctl: async () => outcome(1),
    }).snapshot();
    expect([absentSnap.outcome, absentSnap.errors, absentSnap.rows]).toEqual([
      'ok',
      [],
      [],
    ]);

    const notADir = path.join(root, 'not-a-dir');
    await writeFile(notADir, 'file-not-directory\n');
    const dirErrSnap = await withLaunchdDevStandsObservation(baseOperator, {
      launchdAgentsDir: notADir,
      domain: 'gui/501',
      runLaunchctl: async () => outcome(0),
    }).snapshot();
    expect(dirErrSnap.outcome).toBe('degraded');
    expect(dirErrSnap.errors).toEqual([
      { deployment: 'dev-stands-units', outcome: 'observation-failed' },
    ]);
  });

  test('computes deterministic launchd-ps CPU% deltas, resets on PID change, marks stale >10s, and preserves catalog revisionSha256', async () => {
    const root = await tempRoot('launchd-cpu-');
    const agentsDir = path.join(root, 'LaunchAgents');
    const cwd = path.join(root, 'app');
    await mkdir(agentsDir, { recursive: true });
    await mkdir(cwd, { recursive: true });

    const qr = await writeQuickRunPlist(agentsDir, 'cpu-proc', cwd);
    const baseSnap = makeBaseSnapshot({ catalogRevision: 4 });
    let clockMs = 10_000;
    let wallMs = Date.parse('2026-12-11T08:00:00.000Z');
    let currentPid = 7001;
    let currentCpuNSec = 1_000_000_000;
    const startedAt = '2026-12-11T07:59:00.000Z';

    const observed = withLaunchdDevStandsObservation(
      { snapshot: async () => baseSnap },
      {
        launchdAgentsDir: agentsDir,
        domain: 'gui/501',
        now: () => new Date(wallMs),
        cpuNowMs: () => clockMs,
        runLaunchctl: async () =>
          outcome(
            0,
            launchctlPrintOutput({
              domain: 'gui/501',
              label: qr.label,
              plistPath: qr.plistPath,
              state: 'running',
              pid: currentPid,
            }),
          ),
        readProcessMetrics: async () => ({
          memoryCurrentBytes: 32 * 1024 * 1024,
          startedAt,
          cpuUsageNSec: currentCpuNSec,
        }),
      },
    );

    const first = await observed.snapshot();
    expect(first.catalogRevision).toBe(4);
    expect(first.revisionSha256).toBe(baseSnap.revisionSha256);
    expect(first.rows[0]?.uptimeMs).toBe(60_000);
    expect(first.rows[0]?.cpuPercent).toBeNull();
    expect(first.rows[0]?.metricEvidence.cpuPercent.status).toBe('warming');
    expect(first.rows[0]?.metricEvidence.cpuPercent.source).toBe('launchd-ps');

    clockMs += 500;
    wallMs += 500;
    currentCpuNSec += 250_000_000;
    const second = await observed.snapshot();
    expect(second.rows[0]?.cpuPercent).toBe(50);
    expect(second.rows[0]?.metricEvidence.cpuPercent.status).toBe('measured');
    expect(second.rows[0]?.metricEvidence.cpuPercent.sampleWindowMs).toBe(500);

    clockMs += 500;
    wallMs += 500;
    currentPid = 7002;
    currentCpuNSec = 100_000_000;
    const resetSnap = await observed.snapshot();
    expect(resetSnap.rows[0]?.cpuPercent).toBeNull();
    expect(resetSnap.rows[0]?.metricEvidence.cpuPercent.status).toBe('reset');

    clockMs += 15_000;
    wallMs += 15_000;
    currentCpuNSec += 100_000_000;
    const staleSnap = await observed.snapshot();
    expect(staleSnap.rows[0]?.cpuPercent).toBeNull();
    expect(staleSnap.rows[0]?.metricEvidence.cpuPercent.status).toBe('stale');
  });

  test('maps last terminating signal to failed/signal and isolates non-standard explicit darwin profileFile', async () => {
    const root = await tempRoot('launchd-sig-');
    const agentsDir = path.join(root, 'LaunchAgents');
    const cwd = path.join(root, 'app');
    const stateRoot = path.join(root, 'state');
    await mkdir(agentsDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const qr = await writeQuickRunPlist(agentsDir, 'killed-proc', cwd);
    const observed = withLaunchdDevStandsObservation(
      { snapshot: async () => makeBaseSnapshot() },
      {
        launchdAgentsDir: agentsDir,
        domain: 'gui/501',
        runLaunchctl: async () =>
          outcome(
            0,
            `gui/501/${qr.label} = {\n\tstate = not running\n\tlast terminating signal = Killed: 9\n\tpath = ${qr.plistPath}\n}\n`,
          ),
      },
    );
    const snap = await observed.snapshot();
    expect(snap.rows[0]?.state).toBe('failed');
    expect(snap.rows[0]?.incident).toBe('signal');

    // Non-standard explicit profileFile must not leak into host ~/Library/LaunchAgents
    const adHocProfile = path.join(root, 'custom-profile.json');
    await writeFile(
      adHocProfile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'launchd',
        nodeId: 'test-mac',
        environment: 'local',
        stateRoot,
      }),
    );
    await writeFile(
      path.join(stateRoot, 'catalog.json'),
      JSON.stringify({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [],
      }),
    );
    let launchctlCalled = false;
    const op = await createInstalledHostAppsOperator({
      profileFile: adHocProfile,
      platform: 'darwin',
      launchdRunLaunchctl: async () => {
        launchctlCalled = true;
        return outcome(113);
      },
    });
    const isolatedSnap = await op.snapshot();
    expect(isolatedSnap.rows).toEqual([]);
    expect(launchctlCalled).toBe(false);

    // Transitional macOS launchd startup states (`xpcproxy`, `spawn scheduled`) map to `starting`
    const xpcProc = await writeQuickRunPlist(agentsDir, 'xpc-proc', cwd);
    const schedProc = await writeQuickRunPlist(agentsDir, 'sched-start-proc', cwd);
    const startingObs = withLaunchdDevStandsObservation(
      { snapshot: async () => makeBaseSnapshot() },
      {
        launchdAgentsDir: agentsDir,
        domain: 'gui/501',
        runLaunchctl: async (args) => {
          const svc = args[1] ?? '';
          if (svc.endsWith(xpcProc.label)) {
            return outcome(
              0,
              `gui/501/${xpcProc.label} = {\n\tstate = xpcproxy\n\tpid = 67087\n\tlast exit code = 0\n\tpath = ${xpcProc.plistPath}\n}\n`,
            );
          }
          if (svc.endsWith(schedProc.label)) {
            return outcome(
              0,
              `gui/501/${schedProc.label} = {\n\tstate = spawn scheduled\n\tpath = ${schedProc.plistPath}\n}\n`,
            );
          }
          return outcome(LAUNCHCTL_NO_SUCH_SERVICE);
        },
      },
    );
    const startingSnap = await startingObs.snapshot();
    expect(startingSnap.rows.find((row) => row.unit === xpcProc.label)?.state).toBe(
      'starting',
    );
    expect(
      startingSnap.rows.find((row) => row.unit === xpcProc.label)?.incident,
    ).toBeNull();
    expect(startingSnap.rows.find((row) => row.unit === schedProc.label)?.state).toBe(
      'starting',
    );
  });
});

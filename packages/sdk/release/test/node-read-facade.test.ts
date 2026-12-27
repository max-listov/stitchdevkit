import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LOCAL_API_VERSION, type WireClient, WireServiceError } from '@stitchwire/client';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import type { JournalJsonEntry } from '../src/node/logs/target-log-journal.ts';
import { readNodeTargetLog } from '../src/node/logs/target-log-read.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-dispatch.ts';
import { listenLocalReadSocket } from '../src/node/resident/node-read-local-socket.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { createResidentSocketOwnership } from '../src/node/resident/socket-ownership.ts';
import {
  NODE_SNAPSHOT_SCHEMA_ID,
  type NodeSnapshotWriter,
} from '../src/node/snapshot/contract.ts';
import {
  NodeAppSummarySchema,
  NodeTargetLogRecordSchema,
  readLocalNodeApps,
  readLocalTargetLogs,
  readNodeApps,
  readNodeAppsFromClient,
  readNodeTargetLogs,
  readNodeTargetLogsFromClient,
} from '../src/node-facade.ts';
import { renderQuickRunUnit } from '../src/quick-run/render.ts';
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
  renderOwnedUnit,
} from './fixtures/host-apps-dev-stands-world.ts';

const tempRoot = temporaryRoots();
const encoder = new TextEncoder();

function cmdOutcome(exitCode: number | null, stdout = '', stderr = ''): CommandOutcome {
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: encoder.encode(stdout),
    stderr: encoder.encode(stderr),
  };
}

function makeSnapshot(input?: { appsUnavailable?: boolean }): NodeSnapshotWriter {
  const observedAt = '2026-12-11T12:00:00.000Z';
  const majors = { served: 1, supported: [1], retiring: [] };
  return {
    schema: NODE_SNAPSHOT_SCHEMA_ID,
    nodeId: 'fixture-node',
    bootId: 'boot-1',
    observedAt,
    revision: 'c'.repeat(64),
    eventCursor: null,
    sections: {
      node: {
        schema: 'node/v1',
        status: 'ok',
        revision: 'a'.repeat(64),
        observedAt,
        majors,
        data: {
          nodeId: 'fixture-node',
          environment: 'development',
          hostname: 'fixture-host',
          bootId: 'boot-1',
          bootedAt: '2026-12-11T08:00:00.000Z',
          devkitVersion: '0.312.0',
          platform: 'linux',
          arch: 'x64',
          supervisor: 'systemd',
          capabilities: [
            { id: 'node-snapshot-read', version: 1 },
            { id: 'node-target-log-read', version: 1 },
          ],
          limits: {
            maxConcurrentReads: 8,
            maxWaitingReads: 16,
            maxSnapshotBytes: 1_048_576,
          },
          runtimes: [],
          observedAt,
        },
      },
      apps: input?.appsUnavailable
        ? {
            status: 'unavailable',
            reason: 'read-failed',
            detail: 'systemd show timed out',
            observedAt,
          }
        : {
            schema: 'apps/v1',
            status: 'ok',
            revision: 'b'.repeat(64),
            observedAt,
            majors,
            data: {
              items: [
                {
                  deployment: {
                    schemaVersion: 1,
                    projectId: 'demo-app',
                    deploymentId: 'demo-core-dev',
                    environment: 'development',
                  },
                  role: 'backend',
                  selector: 'demo-app/demo-core-dev/development/backend',
                  alias: 'demo-core-dev',
                  unit: 'demo-app-backend-dev.service',
                  source: 'dev-stand',
                  management: 'declared',
                  presentation: null,
                  productRelease: null,
                  releaseSha: null,
                  repositoryId: 'example/demo-app',
                  state: 'running',
                  condition: 'serving',
                  incident: 'none',
                  restarts: 2,
                  nextRestartDelayMs: null,
                  invocationId: '0'.repeat(32),
                  activeEnteredAt: '2026-12-11T11:50:00.000Z',
                  mainPid: 4242,
                  workingDirectory: '/srv/demo-app',
                  runtime: { interpreter: 'bun', version: '1.4.5' },
                  metrics: {
                    cpuUsageNSec: '500000000',
                    memoryCurrentBytes: 64 * 1024 * 1024,
                    memoryPeakBytes: 96 * 1024 * 1024,
                    memoryLimitBytes: 512 * 1024 * 1024,
                    tasksCurrent: 8,
                    tasksMax: 128,
                    ioReadBytes: null,
                    ioWriteBytes: null,
                    metricEvidence: {
                      cpuUsageNSec: { status: 'available', reason: 'systemd-cgroup' },
                      memoryCurrentBytes: {
                        status: 'available',
                        reason: 'systemd-cgroup',
                      },
                      ioReadBytes: {
                        status: 'unavailable',
                        reason: 'cgroup-io-accounting-unavailable',
                      },
                      ioWriteBytes: {
                        status: 'unavailable',
                        reason: 'cgroup-io-accounting-unavailable',
                      },
                    },
                  },
                  ports: [{ role: 'backend', port: 4100, protocol: 'tcp' }],
                  routes: [
                    {
                      domain: 'demo.example.test',
                      target: 'backend',
                      status: 'active',
                      routeId: 'backend',
                      pathPrefix: '/',
                      upstream: 'http://127.0.0.1:4100',
                      switchStatus: 'switch-absent',
                      switchService: 'demo-app-demo-core-dev-development-backend',
                      switchActiveTarget: null,
                      switchHosts: [],
                      switchDetail: null,
                    },
                  ],
                  probe: {
                    status: 'healthy',
                    checkedAt: null,
                    kind: 'http',
                    path: '/health',
                    url: 'http://127.0.0.1:4100/health',
                  },
                  lastFailure: null,
                  lastControl: null,
                },
                {
                  deployment: {
                    schemaVersion: 1,
                    projectId: 'helper-worker',
                    deploymentId: 'helper-worker',
                    environment: 'local',
                  },
                  role: 'helper-worker',
                  selector: 'helper-worker/helper-worker/local/helper-worker',
                  alias: 'helper-worker',
                  unit: 'helper-worker.service',
                  source: 'ad-hoc',
                  management: 'ad-hoc',
                  presentation: null,
                  productRelease: null,
                  releaseSha: null,
                  repositoryId: null,
                  state: 'failed',
                  condition: 'not-serving',
                  incident: 'failed-exit',
                  restarts: 5,
                  nextRestartDelayMs: 5_000,
                  invocationId: '1'.repeat(32),
                  activeEnteredAt: null,
                  mainPid: null,
                  workingDirectory: '/srv/helper-worker',
                  runtime: { interpreter: 'bun', version: '1.4.5' },
                  metrics: {
                    cpuUsageNSec: null,
                    memoryCurrentBytes: null,
                    memoryPeakBytes: null,
                    memoryLimitBytes: 256 * 1024 * 1024,
                    tasksCurrent: 0,
                    tasksMax: 64,
                    ioReadBytes: null,
                    ioWriteBytes: null,
                    metricEvidence: {
                      cpuUsageNSec: {
                        status: 'unavailable',
                        reason: 'cgroup-cpu-not-set',
                      },
                      memoryCurrentBytes: {
                        status: 'unavailable',
                        reason: 'cgroup-memory-not-set',
                      },
                      ioReadBytes: {
                        status: 'unavailable',
                        reason: 'cgroup-io-accounting-unavailable',
                      },
                      ioWriteBytes: {
                        status: 'unavailable',
                        reason: 'cgroup-io-accounting-unavailable',
                      },
                    },
                  },
                  ports: [],
                  routes: [],
                  probe: {
                    status: 'not-configured',
                    checkedAt: null,
                    kind: null,
                    path: null,
                    url: null,
                  },
                  lastFailure: null,
                  lastControl: null,
                },
              ],
            },
          },
    },
  };
}

function makeFakeHandlers(input: {
  catalogFile: string;
  profileFile: string;
  unitDir: string;
  entriesByUnit: ReadonlyMap<string, readonly JournalJsonEntry[]>;
  now: () => Date;
  appsUnavailable?: boolean;
}): ResidentNodeReadHandlers {
  const unsupported = async () => {
    throw new Error('unused in facade test');
  };
  return {
    snapshot: unsupported,
    presentationAsset: unsupported,
    failures: unsupported,
    targets: unsupported,
    observations: unsupported,
    plane: unsupported,
    ports: unsupported,
    routes: unsupported,
    databases: unsupported,
    executionCapability: unsupported,
    devStands: unsupported,
    trafficSwitch: unsupported,
    receipt: unsupported,
    log: unsupported,
    liveLog: unsupported,
    nodeSnapshot: async () =>
      makeSnapshot({ appsUnavailable: Boolean(input.appsUnavailable) }),
    nodeEvents: unsupported,
    nodeTargetLog: (request, options) =>
      readNodeTargetLog(request, {
        catalogFile: input.catalogFile,
        profileFile: input.profileFile,
        systemdUnitDir: input.unitDir,
        platform: 'linux',
        now: input.now,
        signal: options?.signal,
        queryJournal: async (query) => {
          const rows = [...(input.entriesByUnit.get(query.unit) ?? [])];
          const ordered = query.reverse ? [...rows].reverse() : rows;
          return { status: 'ok', entries: ordered };
        },
      }),
  };
}

async function setupLinuxFixtureWorld(root: string) {
  const stateRoot = path.join(root, 'state');
  const etcDir = path.join(root, 'etc/stitchdevkit');
  const unitDir = path.join(root, 'etc/systemd/system');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(etcDir, { recursive: true });
  await mkdir(unitDir, { recursive: true });

  const catalogFile = path.join(stateRoot, 'catalog.json');
  const profileFile = path.join(etcDir, 'profile.json');
  const projectRoot = await createProjectWithPassport(root, 'demo-app');
  const quickRunDir = path.join(root, 'helper-worker');
  await mkdir(quickRunDir, { recursive: true });

  await writeFile(
    path.join(unitDir, 'demo-app-backend-dev.service'),
    renderOwnedUnit('demo-core-dev', 'backend', projectRoot),
    'utf8',
  );
  const renderedQuickRun = renderQuickRunUnit({
    name: 'helper-worker',
    cwd: quickRunDir,
    declaredExecutable: '/usr/local/bin/bun',
    resolvedExecutable: '/usr/local/bin/bun',
    args: ['run', 'worker'],
    env: {},
    envFile: null,
    environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
    port: null,
    user: 'fixture-user',
    group: 'fixture-user',
    memoryMb: 256,
    cpuPercent: 50,
    restart: 'always',
  });
  await writeFile(
    path.join(unitDir, renderedQuickRun.unit),
    renderedQuickRun.contents,
    'utf8',
  );

  const entriesByUnit = new Map<string, readonly JournalJsonEntry[]>([
    [
      'demo-app-backend-dev.service',
      [
        {
          cursor: 'jc-1',
          realtimeTimestampUsec: String(
            BigInt(Date.parse('2026-12-11T11:30:00.000Z')) * 1_000n,
          ),
          stream: 'stdout',
          priority: 6,
          pid: 4242,
          message: '{"level":"error","msg":"too-old"}',
        },
        {
          cursor: 'jc-2',
          realtimeTimestampUsec: String(
            BigInt(Date.parse('2026-12-11T11:55:00.000Z')) * 1_000n,
          ),
          stream: 'stdout',
          priority: 6,
          pid: 4242,
          message: '{"level":"info","msg":"healthy"}',
        },
        {
          cursor: 'jc-3',
          realtimeTimestampUsec: String(
            BigInt(Date.parse('2026-12-11T11:58:00.000Z')) * 1_000n,
          ),
          stream: 'stderr',
          priority: 3,
          pid: 4242,
          message: '{"level":"error","msg":"upstream 502"}',
        },
      ],
    ],
    [
      'helper-worker.service',
      [
        {
          cursor: 'qr-1',
          realtimeTimestampUsec: String(
            BigInt(Date.parse('2026-12-11T11:59:00.000Z')) * 1_000n,
          ),
          stream: 'stdout',
          priority: 6,
          pid: 5151,
          message: 'helper-worker booted',
        },
      ],
    ],
  ]);

  return { catalogFile, profileFile, unitDir, entriesByUnit };
}

describe('typed node-read SDK facade (stitchdevkit/node)', () => {
  test('reads filtered apps and windowed/matched dev-stand & quick-run logs over a real local Unix socket without spawning CLI', async () => {
    const root = await tempRoot.shortRoot('node-facade-sock-');
    const world = await setupLinuxFixtureWorld(root);
    const now = () => new Date('2026-12-11T12:00:00.000Z');
    const processor = createResidentNodeReadProcessor({
      handlers: makeFakeHandlers({ ...world, now }),
      now,
    });
    const socketPath = path.join(root, 'read.sock');
    const listener = await listenLocalReadSocket({
      socketPath,
      ownership: createResidentSocketOwnership(),
      processRequest: processor,
      socketGid: null,
    });
    try {
      const apps = await readLocalNodeApps({
        socketPath,
        project: 'demo-app',
        environment: 'development',
      });
      expect(apps.status).toBe('ok');
      if (apps.status !== 'ok') throw new Error(apps.detail);
      expect(apps.transport).toBe('local-socket');
      expect(apps.nodeId).toBe('fixture-node');
      expect(apps.apps).toHaveLength(1);
      const app = NodeAppSummarySchema.parse(apps.apps[0]);
      expect(app.selector).toBe('demo-app/demo-core-dev/development/backend');
      expect(app.unit).toBe('demo-app-backend-dev.service');
      expect(app.state).toBe('running');
      expect(app.pid).toBe(4242);
      expect(app.restarts).toBe(2);
      expect(app.uptimeMs).toBe(600_000);
      expect(app.memoryCurrentBytes).toBe(64 * 1024 * 1024);
      expect(app.incident).toBeNull();

      const byUnit = await readLocalNodeApps({
        socketPath,
        unit: 'helper-worker.service',
      });
      expect(byUnit.status).toBe('ok');
      if (byUnit.status !== 'ok') throw new Error(byUnit.detail);
      expect(byUnit.apps.map((entry) => entry.incident)).toEqual(['failed-exit']);

      const logs = await readLocalTargetLogs({
        socketPath,
        target: 'demo-app/demo-core-dev/development/backend',
        since: '15m',
        match: '"level":"error"',
        lines: 10,
      });
      expect(logs.status).toBe('ok');
      if (logs.status !== 'ok') throw new Error('expected ok logs');
      expect(logs.transport).toBe('local-socket');
      expect(logs.unit).toBe('demo-app-backend-dev.service');
      expect(logs.lines).toEqual(['{"level":"error","msg":"upstream 502"}']);
      expect(logs.entries).toHaveLength(1);
      const record = NodeTargetLogRecordSchema.parse(logs.entries[0]);
      expect(record.ts).toBe('2026-12-11T11:58:00.000Z');
      expect(record.unit).toBe('demo-app-backend-dev.service');
      expect(record.target).toBe('demo-app/demo-core-dev/development/backend');
      expect(record.line).toBe('{"level":"error","msg":"upstream 502"}');
      expect(logs.newerCursor).toMatch(/^tl1_/);

      // Short alias works over the socket too
      const quickLogs = await readLocalTargetLogs({
        socketPath,
        target: 'helper-worker',
        lines: 5,
      });
      expect(quickLogs.status).toBe('ok');
      if (quickLogs.status !== 'ok') throw new Error('expected ok quick-run logs');
      expect(quickLogs.unit).toBe('helper-worker.service');
      expect(quickLogs.lines).toEqual(['helper-worker booted']);

      // Unknown target -> explicit not-found
      const missing = await readLocalTargetLogs({
        socketPath,
        target: 'unknown/stand/development/api',
      });
      expect(missing.status).toBe('not-found');
    } finally {
      await listener.close();
    }

    // Negative control: absent Unix socket returns explicit typed unavailable (never silent [])
    const absentSock = absentPath(root, 'missing.sock');
    const downApps = await readLocalNodeApps({ socketPath: absentSock });
    expect(downApps.status).toBe('unavailable');
    if (downApps.status !== 'unavailable') throw new Error('expected unavailable');
    expect(downApps.transport).toBe('local-socket');
    expect(downApps.reason).toBe('socket-unavailable');

    const downLogs = await readLocalTargetLogs({
      socketPath: absentSock,
      target: 'demo-app/demo-core-dev/development/backend',
    });
    expect(downLogs.status).toBe('unavailable');
    if (downLogs.status !== 'unavailable') throw new Error('expected unavailable');
    expect(downLogs.reason).toBe('socket-unavailable');
  });

  test('reads local macOS launchd apps and LaunchAgent log files with filtering, ambiguity detection, and failure honesty', async () => {
    const root = await tempRoot('node-facade-launchd-');
    const agentsDir = path.join(root, 'LaunchAgents');
    const logsDir = path.join(root, 'Logs');
    await mkdir(agentsDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });

    const projectRoot = await createProjectWithPassport(root, 'studio-app');
    const apiLog = path.join(logsDir, 'api.log');
    const webLog = path.join(logsDir, 'web.log');
    const workerLog = path.join(logsDir, 'bg-worker.log');
    await writeFile(
      apiLog,
      [
        '{"ts":"2026-12-11T11:10:00.000Z","level":"error","msg":"stale"}',
        '{"ts":"2026-12-11T11:55:00.000Z","level":"info","msg":"booted"}',
        '{"ts":"2026-12-11T11:57:00.000Z","level":"error","msg":"disk full"}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(webLog, 'web ready\n', 'utf8');
    await writeFile(workerLog, 'bg-worker ready\n', 'utf8');

    for (const role of [
      { role: 'api', unit: 'studio-api-dev.service', logPath: apiLog },
      { role: 'web', unit: 'studio-web-dev.service', logPath: webLog },
    ]) {
      const label = devStandLaunchdLabel(role.unit);
      const xml = await renderManagedLaunchdPlist({
        launcher: null,
        label,
        programArguments: ['/usr/local/bin/bun', 'run', role.role],
        workingDirectory: projectRoot,
        homeDir: '/Users/example-user',
        runAtLoad: true,
        keepAlive: true,
        standardOutPath: role.logPath,
        standardErrorPath: role.logPath,
      });
      const stamped = stampManagedLaunchdPlist(xml, 'dev-stand', {
        id: 'studio-dev',
        role: role.role,
        root: projectRoot,
        unit: role.unit,
        kind: 'service',
        logPath: role.logPath,
      });
      await writeFile(
        path.join(agentsDir, devStandLaunchdPlistFilename(role.unit)),
        stamped.contents,
        'utf8',
      );
    }

    const qrLabel = quickRunLaunchdLabel('bg-worker');
    const qrXml = await renderManagedLaunchdPlist({
      launcher: null,
      label: qrLabel,
      programArguments: ['/usr/local/bin/bun', 'run', 'worker'],
      workingDirectory: projectRoot,
      homeDir: '/Users/example-user',
      runAtLoad: true,
      keepAlive: true,
      standardOutPath: workerLog,
      standardErrorPath: workerLog,
    });
    const qrStamped = stampManagedLaunchdPlist(qrXml, 'quick-run', {
      name: 'bg-worker',
      cwd: projectRoot,
      executable: '/usr/local/bin/bun',
      args: ['run', 'worker'],
      env: {},
      envFile: null,
      port: null,
      memoryMb: 512,
      cpuPercent: 100,
      restart: 'always',
      logPath: workerLog,
    });
    await writeFile(
      path.join(agentsDir, quickRunLaunchdPlistFilename('bg-worker')),
      qrStamped.contents,
      'utf8',
    );

    const now = () => new Date('2026-12-11T12:00:00.000Z');
    const runLaunchctl = async (args: readonly string[]) => {
      const target = args[1] ?? '';
      const pid = target.includes('studio-api')
        ? 9101
        : target.includes('studio-web')
          ? 9102
          : 9103;
      return cmdOutcome(
        0,
        `${target} = {\n\tstate = running\n\tpid = ${pid}\n\truns = 1\n}\n`,
      );
    };
    const readProcessMetrics = async () => ({
      memoryCurrentBytes: 32 * 1024 * 1024,
      startedAt: '2026-12-11T11:50:00.000Z',
      cpuUsageNSec: 120_000_000,
    });

    const apps = await readLocalNodeApps({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      launchdDomain: 'gui/501',
      runLaunchctl,
      readProcessMetrics,
      now,
      project: 'studio-app',
      environment: 'development',
    });
    expect(apps.status).toBe('ok');
    if (apps.status !== 'ok') throw new Error(apps.detail);
    expect(apps.transport).toBe('local-launchd');
    expect(apps.apps.map((entry) => entry.selector)).toEqual([
      'studio-app/studio-dev/development/api',
      'studio-app/studio-dev/development/web',
    ]);
    expect(apps.apps[0]?.pid).toBe(9101);
    expect(apps.apps[0]?.uptimeMs).toBe(600_000);
    expect(apps.apps[0]?.memoryCurrentBytes).toBe(32 * 1024 * 1024);

    const logs = await readLocalTargetLogs({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      target: 'studio-app/studio-dev/development/api',
      since: '15m',
      match: 'disk full',
      lines: 10,
      now,
    });
    expect(logs.status).toBe('ok');
    if (logs.status !== 'ok') throw new Error('expected ok darwin logs');
    expect(logs.transport).toBe('local-launchd');
    expect(logs.unit).toBe('com.stitchdevkit.dev.studio-api-dev');
    expect(logs.lines).toEqual([
      '{"ts":"2026-12-11T11:57:00.000Z","level":"error","msg":"disk full"}',
    ]);
    expect(logs.entries[0]?.ts).toBe('2026-12-11T11:57:00.000Z');

    /* From a moment on: the first line of that moment, where a tail with the same window has the last. */
    const [fromMoment, lastOfWindow] = await Promise.all(
      (
        [
          { from: '2026-12-11T11:50:00.000Z' },
          { from: 'tail', since: '2026-12-11T11:50:00.000Z' },
        ] as const
      ).map((start) =>
        readNodeTargetLog(
          {
            target: { selector: 'studio-app/studio-dev/development/api' },
            limit: 1,
            ...start,
          },
          {
            catalogFile: path.join(root, 'no-catalog.json'),
            platform: 'darwin',
            launchdAgentsDir: agentsDir,
          },
        ),
      ),
    );
    expect(fromMoment?.lines.map((line) => line.at)).toEqual([
      '2026-12-11T11:55:00.000Z',
    ]);
    expect(lastOfWindow?.lines.map((line) => line.at)).toEqual([
      '2026-12-11T11:57:00.000Z',
    ]);

    // macOS launchd pagination with cursor + direction: 'older' + since stops cleanly at window boundary
    const macOlderPage1 = await readLocalTargetLogs({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      target: 'studio-app/studio-dev/development/api',
      since: '15m',
      lines: 1,
      now,
    });
    expect(macOlderPage1.status).toBe('ok');
    if (macOlderPage1.status !== 'ok') throw new Error('expected ok darwin page 1');
    expect(macOlderPage1.lines).toEqual([
      '{"ts":"2026-12-11T11:57:00.000Z","level":"error","msg":"disk full"}',
    ]);
    const macOlderPage2 = await readLocalTargetLogs({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      target: 'studio-app/studio-dev/development/api',
      cursor: macOlderPage1.olderCursor ?? undefined,
      direction: 'older',
      since: '15m',
      lines: 1,
      now,
    });
    expect(macOlderPage2.status).toBe('ok');
    if (macOlderPage2.status !== 'ok') throw new Error('expected ok darwin page 2');
    expect(macOlderPage2.lines).toEqual([
      '{"ts":"2026-12-11T11:55:00.000Z","level":"info","msg":"booted"}',
    ]);
    const macOlderPage3 = await readLocalTargetLogs({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      target: 'studio-app/studio-dev/development/api',
      cursor: macOlderPage2.olderCursor ?? undefined,
      direction: 'older',
      since: '15m',
      lines: 1,
      now,
    });
    expect(macOlderPage3.status).toBe('ok');
    if (macOlderPage3.status !== 'ok') throw new Error('expected ok darwin page 3');
    expect(macOlderPage3.lines).toEqual([]);

    // Quick-run unique alias
    const qrLogs = await readLocalTargetLogs({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      target: 'bg-worker',
      now,
    });
    expect(qrLogs.status).toBe('ok');
    if (qrLogs.status !== 'ok') throw new Error('expected ok quick-run darwin logs');
    expect(qrLogs.lines).toEqual(['bg-worker ready']);

    // Multi-role bare alias -> explicit ambiguous
    const ambiguous = await readLocalTargetLogs({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      target: 'studio-dev',
      now,
    });
    expect(ambiguous.status).toBe('ambiguous');

    // Unknown target -> explicit not-found
    const notFound = await readLocalTargetLogs({
      platform: 'darwin',
      launchdAgentsDir: agentsDir,
      target: 'does-not-exist',
      now,
    });
    expect(notFound.status).toBe('not-found');

    // Unreadable LaunchAgents path (regular file instead of dir) -> observer-failed
    const brokenAgentsPath = path.join(root, 'not-a-dir');
    await writeFile(brokenAgentsPath, 'x', 'utf8');
    const failedRead = await readLocalNodeApps({
      platform: 'darwin',
      launchdAgentsDir: brokenAgentsPath,
      now,
    });
    expect(failedRead.status).toBe('unavailable');
    if (failedRead.status !== 'unavailable') throw new Error('expected unavailable');
    expect(failedRead.reason).toBe('observer-failed');
  });

  test('reads remote node apps and logs over StitchWire and surfaces wire/section failures explicitly', async () => {
    const root = await tempRoot('node-facade-wire-');
    const world = await setupLinuxFixtureWorld(root);
    const now = () => new Date('2026-12-11T12:00:00.000Z');

    const makeWireClient = (
      appsUnavailable = false,
    ): Pick<WireClient, 'invokeService' | 'stream'> => {
      const processor = createResidentNodeReadProcessor({
        handlers: makeFakeHandlers({ ...world, now, appsUnavailable }),
        now,
      });
      return {
        invokeService: async (call) => {
          const parsedBody =
            call.payload !== undefined && call.payload.length > 0
              ? JSON.parse(call.payload)
              : {};
          const response = await processor(
            'fixture-caller',
            {
              schema: 'resident-node-read-request/v1',
              operation: call.operation,
              ...parsedBody,
            },
            'observation',
          );
          return {
            v: LOCAL_API_VERSION,
            traceId: call.traceId ?? crypto.randomUUID(),
            outcome: {
              status: 'response',
              delivery: 'received',
              httpStatus: 200,
              payload: JSON.stringify(response),
            },
          };
        },
        stream: () => {
          throw new Error('unused');
        },
      };
    };

    const wireClient = makeWireClient(false);
    const remoteApps = await readNodeApps({
      node: 'dev',
      wireClient,
      source: 'dev-stand',
    });
    expect(remoteApps.status).toBe('ok');
    if (remoteApps.status !== 'ok') throw new Error(remoteApps.detail);
    expect(remoteApps.transport).toBe('wire');
    expect(remoteApps.apps).toHaveLength(1);
    expect(remoteApps.apps[0]?.selector).toBe(
      'demo-app/demo-core-dev/development/backend',
    );

    const remoteLogs = await readNodeTargetLogs({
      node: 'dev',
      wireClient,
      target: 'demo-core-dev/backend',
      since: '15m',
      match: '502',
    });
    expect(remoteLogs.status).toBe('ok');
    if (remoteLogs.status !== 'ok') throw new Error('expected ok remote logs');
    expect(remoteLogs.transport).toBe('wire');
    expect(remoteLogs.unit).toBe('demo-app-backend-dev.service');
    expect(remoteLogs.lines).toEqual(['{"level":"error","msg":"upstream 502"}']);

    // Unavailable apps section -> explicit section-unavailable (never silent [])
    const sectionDown = await readNodeApps({
      node: 'dev',
      wireClient: makeWireClient(true),
    });
    expect(sectionDown).toMatchObject({
      status: 'unavailable',
      transport: 'wire',
      reason: 'section-unavailable',
    });

    // WireServiceError preserves real code/refusal/delivery instead of blind delivery-failed
    const deniedWireClient: Pick<WireClient, 'invokeService' | 'stream'> = {
      invokeService: async () => {
        throw new WireServiceError({
          status: 'failure',
          code: 'denied',
          delivery: 'not-dispatched',
          refusal: 'policy',
          retryAfterMs: null,
          transportCause: null,
          detail: 'endpoint directory is not private',
        });
      },
      stream: () => {
        throw new Error('unused');
      },
    };
    const deniedApps = await readNodeApps({
      node: 'dev',
      wireClient: deniedWireClient,
    });
    expect(deniedApps).toEqual({
      status: 'unavailable',
      transport: 'wire',
      reason: 'refused',
      detail:
        'wire service denied (refusal: policy, delivery: not-dispatched): endpoint directory is not private',
    });

    const unsupportedWireClient: Pick<WireClient, 'invokeService' | 'stream'> = {
      invokeService: async () => {
        throw new WireServiceError({
          status: 'failure',
          code: 'unsupported',
          delivery: 'not-dispatched',
          refusal: 'request',
          retryAfterMs: null,
          transportCause: null,
          detail: 'operation node-target-log-read is not declared',
        });
      },
      stream: () => {
        throw new Error('unused');
      },
    };
    const unsupportedLogs = await readNodeTargetLogs({
      node: 'prod',
      wireClient: unsupportedWireClient,
      target: 'demo-core-dev/backend',
    });
    expect(unsupportedLogs).toEqual({
      status: 'unavailable',
      transport: 'wire',
      reason: 'refused',
      detail:
        'wire service unsupported (refusal: request, delivery: not-dispatched): operation node-target-log-read is not declared',
    });

    const offlineWireClient: Pick<WireClient, 'invokeService' | 'stream'> = {
      invokeService: async () => {
        throw new WireServiceError({
          status: 'failure',
          code: 'unavailable',
          delivery: 'not-dispatched',
          refusal: 'none',
          retryAfterMs: null,
          transportCause: 'target-offline',
        });
      },
      stream: () => {
        throw new Error('unused');
      },
    };
    const offlineApps = await readNodeApps({
      node: 'prod',
      wireClient: offlineWireClient,
    });
    expect(offlineApps).toEqual({
      status: 'unavailable',
      transport: 'wire',
      reason: 'wire-unavailable',
      detail:
        'wire service unavailable (refusal: none, delivery: not-dispatched, cause: target-offline)',
    });

    // Absent Wire socket -> explicit wire-unavailable
    const wireAbsent = await readNodeApps({
      node: 'dev',
      wireSocketPath: absentPath(root, 'missing-wire.sock'),
    });
    expect(wireAbsent.status).toBe('unavailable');
    if (wireAbsent.status !== 'unavailable') throw new Error('expected unavailable');
    expect(wireAbsent.transport).toBe('wire');
    expect(wireAbsent.reason).toBe('wire-unavailable');

    // Pure client helpers (from stitchdevkit/release/read-only) work directly with NodeReadOnlyClient
    const pureClient = createNodeReadOnlyClient({
      delivery: async (req) =>
        createResidentNodeReadProcessor({
          handlers: makeFakeHandlers({ ...world, now }),
          now,
        })(null, req, 'unix'),
    });
    const pureApps = await readNodeAppsFromClient(pureClient, { role: 'backend' });
    expect(pureApps.status).toBe('ok');
    if (pureApps.status !== 'ok') throw new Error(pureApps.detail);
    expect(pureApps.apps).toHaveLength(1);

    const pureInvalidSince = await readNodeTargetLogsFromClient(pureClient, {
      target: 'helper-worker',
      since: 'not-a-valid-window',
    });
    expect(pureInvalidSince).toMatchObject({
      status: 'unavailable',
      reason: 'invalid-query',
    });
  });
});

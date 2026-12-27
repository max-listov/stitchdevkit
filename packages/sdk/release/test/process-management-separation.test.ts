import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { formatRowRelease } from '../src/apps/console-telemetry.ts';
import { appsApplicationLabel } from '../src/apps/presenters.ts';
import { formatAppCell } from '../src/apps/tui-format.ts';
import { delegatedHelpCommands } from '../src/cli/delegated-help.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import { HostAppRowSchema, HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import {
  DEV_STAND_ZERO_RELEASE_SHA,
  discoverManagedSystemdDevStands,
} from '../src/host-apps/dev-stand-discovery.ts';
import { adHocRoleId } from '../src/host-apps/discovered-unit.ts';
import { discoverManagedLaunchdDevStands } from '../src/host-apps/launchd-dev-stand-discovery.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { readNodeAppsFromClient } from '../src/node/read/apps-logs-facade.ts';
import type { CompatibleResidentNodeRead } from '../src/node/read/read-only-contract.ts';
import {
  NODE_SNAPSHOT_SCHEMA_ID,
  NodeSnapshotSchema,
} from '../src/node/snapshot/contract.ts';
import { buildAppsSection } from '../src/node/snapshot/providers-core.ts';
import { runQuickRunCli } from '../src/quick-run/cli.ts';
import {
  assertQuickRunEnvironment,
  DEFAULT_QUICK_RUN_ENVIRONMENT,
} from '../src/quick-run/contract.ts';
import { renderQuickRunLaunchdPlist } from '../src/quick-run/launchd-render.ts';
import { parseQuickRunOwnership } from '../src/quick-run/ownership.ts';
import { renderQuickRunUnit } from '../src/quick-run/render.ts';
import { parseLaunchdQuickRunOwnership } from '../src/supervisor/launchd-managed-ownership.ts';
import { fixtureLaunchdLauncher } from './fixtures/direct-launchd-plist.ts';
import { emptyNodeRuntimes } from './fixtures/empty-node-runtimes.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';

const roots = temporaryRoots();

function baseRow(overrides: Record<string, unknown> = {}) {
  return HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: 'sample',
      deploymentId: 'sample',
      environment: 'local',
      targetId: 'sample',
    },
    management: 'ad-hoc',
    selector: 'sample/sample/local/sample',
    alias: 'sample',
    process: 'sample',
    state: 'running',
    incident: null,
    releaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    unit: 'sample.service',
    pid: 100,
    uptimeMs: 1_000,
    restarts: 0,
    cpuUsageNSec: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
    ...overrides,
  });
}

describe('process management separation and quick-run retirement', () => {
  test('--environment defaults to local, accepts production/stage, and refuses quick-run and invalid slugs', () => {
    expect(DEFAULT_QUICK_RUN_ENVIRONMENT).toBe('local');
    expect(assertQuickRunEnvironment('local')).toBe('local');
    expect(assertQuickRunEnvironment('production')).toBe('production');
    expect(assertQuickRunEnvironment('stage')).toBe('stage');
    expect(assertQuickRunEnvironment('development')).toBe('development');
    expect(() => assertQuickRunEnvironment('quick-run')).toThrow(
      'quick-run-args-invalid',
    );
    expect(() => assertQuickRunEnvironment('Bad_Env')).toThrow('quick-run-args-invalid');
    expect(() => assertQuickRunEnvironment('-bad')).toThrow('quick-run-args-invalid');
  });

  test('renders Environment= only when non-default and reads legacy units and plists as local ad-hoc', async () => {
    const root = await roots('env-legacy-');
    const appDir = path.join(root, 'app');
    const unitDir = path.join(root, 'units');
    const agentsDir = path.join(root, 'agents');
    await mkdir(appDir, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });

    const defaultUnit = renderQuickRunUnit({
      name: 'demo-local',
      cwd: appDir,
      declaredExecutable: 'bun',
      resolvedExecutable: '/usr/bin/bun',
      args: ['run', 'index.ts'],
      env: {},
      envFile: null,
      environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
      port: null,
      memoryMb: 256,
      cpuPercent: 100,
      user: 'svc',
      group: 'svc',
      restart: 'on-failure',
      stopTimeoutMs: 15_000,
    });
    expect(defaultUnit.contents).not.toContain('Environment="local"');
    expect(defaultUnit.contents).toContain(
      'Description="StitchDevKit process demo-local"',
    );
    expect(defaultUnit.contents.toLowerCase()).not.toContain('quick-run process');
    expect(parseQuickRunOwnership(defaultUnit.contents)?.environment).toBeUndefined();

    const prodUnit = renderQuickRunUnit({
      name: 'demo-prod',
      cwd: appDir,
      declaredExecutable: 'bun',
      resolvedExecutable: '/usr/bin/bun',
      args: ['run', 'index.ts'],
      env: {},
      envFile: null,
      environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
      port: null,
      memoryMb: 256,
      cpuPercent: 100,
      user: 'svc',
      group: 'svc',
      restart: 'always',
      stopTimeoutMs: 15_000,
      environment: 'production',
    });
    expect(prodUnit.contents).toContain('Environment="production"');
    expect(parseQuickRunOwnership(prodUnit.contents)?.environment).toBe('production');

    await writeFile(path.join(unitDir, defaultUnit.unit), defaultUnit.contents);
    await writeFile(path.join(unitDir, prodUnit.unit), prodUnit.contents);
    const linuxDiscovered = await discoverManagedSystemdDevStands({
      systemdUnitDir: unitDir,
    });
    expect(linuxDiscovered.entries.find((e) => e.standId === 'demo-local')).toMatchObject(
      {
        management: 'ad-hoc',
        environment: 'local',
        roleId: 'demo-local',
      },
    );
    expect(linuxDiscovered.entries.find((e) => e.standId === 'demo-prod')).toMatchObject({
      management: 'ad-hoc',
      environment: 'production',
      roleId: 'demo-prod',
    });

    const launcher = fixtureLaunchdLauncher(root);
    const logRoot = path.join(root, 'logs');
    await mkdir(logRoot, { recursive: true });
    const defaultPlist = await renderQuickRunLaunchdPlist({
      name: 'mac-local',
      cwd: appDir,
      declaredExecutable: 'bun',
      resolvedExecutable: '/usr/local/bin/bun',
      args: ['run', 'index.ts'],
      env: {},
      envFile: null,
      port: null,
      memoryMb: 256,
      cpuPercent: 100,
      restart: 'on-failure',
      stopTimeoutMs: 15_000,
      homeDir: root,
      launchdLogRoot: logRoot,
      launcher,
    });
    const prodPlist = await renderQuickRunLaunchdPlist({
      name: 'mac-prod',
      cwd: appDir,
      declaredExecutable: 'bun',
      resolvedExecutable: '/usr/local/bin/bun',
      args: ['run', 'index.ts'],
      env: {},
      envFile: null,
      port: null,
      memoryMb: 256,
      cpuPercent: 100,
      restart: 'always',
      stopTimeoutMs: 15_000,
      homeDir: root,
      launchdLogRoot: logRoot,
      launcher,
      environment: 'production',
    });
    expect(
      parseLaunchdQuickRunOwnership(defaultPlist.contents)?.environment,
    ).toBeUndefined();
    expect(parseLaunchdQuickRunOwnership(prodPlist.contents)?.environment).toBe(
      'production',
    );

    await writeFile(
      path.join(agentsDir, `${defaultPlist.label}.plist`),
      defaultPlist.contents,
    );
    await writeFile(path.join(agentsDir, `${prodPlist.label}.plist`), prodPlist.contents);
    const macDiscovered = await discoverManagedLaunchdDevStands({
      launchdAgentsDir: agentsDir,
    });
    expect(macDiscovered.entries.find((e) => e.standId === 'mac-local')).toMatchObject({
      management: 'ad-hoc',
      environment: 'local',
      roleId: 'mac-local',
    });
    expect(macDiscovered.entries.find((e) => e.standId === 'mac-prod')).toMatchObject({
      management: 'ad-hoc',
      environment: 'production',
      roleId: 'mac-prod',
    });
  });

  test('ad-hoc names with dots and underscores produce valid targetId and collapse without /process or alias/alias', () => {
    const normalized = adHocRoleId('svc.worker_1');
    expect(normalized).toMatch(/^[a-z0-9-]+$/);
    expect(normalized).not.toBe('process');
    expect(adHocRoleId('svc.worker_1')).not.toBe(adHocRoleId('svc-worker-1'));
    const dotted = baseRow({
      alias: 'svc.worker_1',
      process: normalized,
      identity: {
        schemaVersion: 1,
        projectId: normalized,
        deploymentId: normalized,
        environment: 'local',
        targetId: normalized,
      },
      selector: `${normalized}/${normalized}/local/${normalized}`,
    });
    expect(appsApplicationLabel(dotted)).toBe('svc.worker_1');
    const formattedCell = formatAppCell(dotted, 40, false, '');
    expect(formattedCell).toContain('svc.worker_1');
    expect(formattedCell).not.toContain('/');
    expect(formatRowRelease(dotted)).toBe('ad-hoc');
    expect(formatRowRelease(dotted)).not.toContain('quick-run');

    const prodAdHoc = baseRow({
      identity: {
        schemaVersion: 1,
        projectId: 'svc-prod',
        deploymentId: 'svc-prod',
        environment: 'production',
        targetId: 'svc-prod',
      },
      alias: 'svc-prod',
      process: 'svc-prod',
    });
    expect(formatRowRelease(prodAdHoc)).toBe('production');
  });

  test('ad-hoc process with --environment production does not inherit release portMap or routes in buildAppsSection', async () => {
    const root = await roots('adhoc-prod-isolation-');
    const stateRoot = path.join(root, 'state');
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      path.join(stateRoot, 'deployment-reservations.json'),
      JSON.stringify({
        schema: 'deployment-reservations/v1',
        revision: 1,
        range: { from: 3000, to: 3999 },
        reservations: [
          {
            identity: {
              schemaVersion: 1,
              projectId: 'shop',
              deploymentId: 'main',
              environment: 'production',
            },
            variable: 'PORT',
            port: 3001,
            assignedAt: '2026-12-19T18:00:00.000Z',
            probe: { outcome: 'free', observedAt: '2026-12-19T18:00:00.000Z' },
            profile: 'production',
            expiresAt: null,
          },
        ],
        quarantined: [],
        runtimeLeases: [],
      }),
    );
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    await writeFile(
      path.join(stateRoot, 'runtime', 'routes.json'),
      JSON.stringify({
        schema: 'node-routes/v1',
        revision: 1,
        routes: [
          {
            schema: 'node-route-fragment/v1',
            identity: {
              schemaVersion: 1,
              projectId: 'shop',
              deploymentId: 'main',
              environment: 'production',
            },
            routeId: 'web',
            file: '/etc/nginx/devkit/shop-web.conf',
            sha256: 'a'.repeat(64),
            exposure: 'public',
            bindAddress: '0.0.0.0',
            domains: ['shop.example.com'],
            listeners: [{ port: 443, tls: true }],
            upstream: 'http://127.0.0.1:3001',
            certificate: null,
          },
          {
            schema: 'node-route-fragment/v1',
            identity: {
              schemaVersion: 1,
              projectId: 'shop',
              deploymentId: 'main',
              environment: 'production',
            },
            routeId: 'api',
            file: '/etc/nginx/devkit/shop-api.conf',
            sha256: 'b'.repeat(64),
            exposure: 'public',
            bindAddress: '0.0.0.0',
            domains: ['api.example.com'],
            listeners: [{ port: 443, tls: true }],
            upstream: 'http://127.0.0.1:3001',
            certificate: null,
          },
        ],
      }),
    );

    const adHocProd = baseRow({
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'main',
        environment: 'production',
        targetId: 'web',
      },
      management: 'ad-hoc',
      selector: 'shop/main/production/web',
      alias: 'shop-adhoc',
      process: 'web',
    });
    const releaseProd = baseRow({
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'main',
        environment: 'production',
        targetId: 'api',
      },
      management: 'release',
      selector: 'shop/main/production/api',
      alias: 'shop-api',
      process: 'api',
      releaseSha: 'a'.repeat(40),
      unit: 'shop-api.service',
    });
    const snapshot = HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v4',
      catalogRevision: 1,
      revisionSha256: 'b'.repeat(64),
      capturedAt: '2026-12-19T18:00:00.000Z',
      outcome: 'ok',
      rows: [adHocProd, releaseProd],
      errors: [],
    });
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-a',
      environment: 'production',
      stateRoot,
    });
    const section = await buildAppsSection(
      {
        profile,
        stateRoot,
        catalogFile: path.join(stateRoot, 'catalog.json'),
        publicationRoot: path.join(stateRoot, 'publications'),
        devkitVersion: '0.320.0',
        observedAt: '2026-12-19T18:00:00.000Z',
        now: () => new Date('2026-12-19T18:00:00.000Z'),
        readHostAppsSnapshot: async () => snapshot,
        maxConcurrentReads: 4,
        maxWaitingReads: 4,
        maxSnapshotBytes: 1_048_576,
      },
      snapshot,
    );
    const adHocItem = section.items.find((i) => i.unit === 'sample.service');
    const releaseItem = section.items.find((i) => i.unit === 'shop-api.service');
    expect(adHocItem).toMatchObject({ source: 'ad-hoc', management: 'ad-hoc' });
    expect(adHocItem?.ports).toEqual([]);
    expect(adHocItem?.routes).toEqual([]);
    expect(releaseItem).toMatchObject({ source: 'release', management: 'release' });
    expect(releaseItem?.ports).toEqual([expect.objectContaining({ port: 3001 })]);
    expect(releaseItem?.routes.map((r) => r.domain)).toEqual([
      'shop.example.com',
      'api.example.com',
    ]);
  });

  test('hostAppsDoctor accepts stopped ad-hoc even with environment production while degrading stopped release', async () => {
    const makeDoctor = async (row: ReturnType<typeof baseRow>) =>
      hostAppsDoctor(
        {
          snapshot: async () =>
            HostAppsSnapshotSchema.parse({
              schema: 'host-apps-snapshot/v4',
              catalogRevision: 1,
              revisionSha256: 'a'.repeat(64),
              capturedAt: '2026-12-19T18:00:00.000Z',
              outcome: 'ok',
              rows: [row],
              errors: [],
            }),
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
            observedAt: '2026-12-19T18:00:00.000Z',
          }),
        },
      );

    const stoppedAdHoc = await makeDoctor(
      baseRow({
        management: 'ad-hoc',
        state: 'stopped',
        pid: null,
        uptimeMs: null,
        identity: {
          schemaVersion: 1,
          projectId: 'svc',
          deploymentId: 'svc',
          environment: 'production',
          targetId: 'svc',
        },
      }),
    );
    expect(stoppedAdHoc.status).toBe('ok');

    const stoppedRelease = await makeDoctor(
      baseRow({
        management: 'release',
        state: 'stopped',
        pid: null,
        uptimeMs: null,
        releaseSha: 'a'.repeat(40),
        identity: {
          schemaVersion: 1,
          projectId: 'svc',
          deploymentId: 'svc',
          environment: 'production',
          targetId: 'svc',
        },
      }),
    );
    expect(stoppedRelease.status).toBe('degraded');
  });

  test('readNodeAppsFromClient normalizes legacy remote source quick-run to ad-hoc and filters by management and source', async () => {
    const observedAt = '2026-12-19T18:00:00.000Z';
    const majors = { served: 1, supported: [1], retiring: [] };
    const legacyAppsPayload = {
      schema: NODE_SNAPSHOT_SCHEMA_ID,
      nodeId: 'remote-a',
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
            nodeId: 'remote-a',
            environment: 'development',
            hostname: 'remote-host',
            bootId: 'boot-1',
            bootedAt: '2026-12-19T08:00:00.000Z',
            devkitVersion: '0.320.0',
            platform: 'linux',
            arch: 'x64',
            supervisor: 'systemd',
            capabilities: [{ id: 'host-apps-snapshot', version: 3 }],
            limits: {
              maxConcurrentReads: 8,
              maxWaitingReads: 16,
              maxSnapshotBytes: 1_048_576,
            },
            runtimes: [],
            observedAt,
          },
        },
        apps: {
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
                  projectId: 'legacy-bot',
                  deploymentId: 'legacy-bot',
                  environment: 'quick-run',
                },
                role: 'process',
                selector: 'legacy-bot/legacy-bot/quick-run/process',
                alias: 'legacy-bot',
                unit: 'legacy-bot.service',
                source: 'quick-run',
                presentation: null,
                productRelease: null,
                releaseSha: null,
                repositoryId: null,
                state: 'running',
                condition: 'serving',
                incident: 'none',
                restarts: 0,
                nextRestartDelayMs: null,
                invocationId: null,
                activeEnteredAt: null,
                mainPid: 42,
                workingDirectory: null,
                runtime: { interpreter: null, version: null },
                metrics: {
                  cpuUsageNSec: null,
                  memoryCurrentBytes: null,
                  memoryPeakBytes: null,
                  memoryLimitBytes: null,
                  tasksCurrent: null,
                  tasksMax: null,
                  ioReadBytes: null,
                  ioWriteBytes: null,
                  metricEvidence: {
                    cpuUsageNSec: { status: 'unavailable', reason: 'not-measured' },
                    memoryCurrentBytes: { status: 'unavailable', reason: 'not-measured' },
                    ioReadBytes: { status: 'unavailable', reason: 'not-measured' },
                    ioWriteBytes: { status: 'unavailable', reason: 'not-measured' },
                  },
                },
                ports: [],
                routes: [],
                probe: { status: 'healthy', checkedAt: null },
                lastFailure: null,
                lastControl: null,
              },
            ],
          },
        },
      },
    };
    const parsedLegacy = NodeSnapshotSchema.parse(legacyAppsPayload);
    const fakeClient = {
      call: async (): Promise<CompatibleResidentNodeRead> => ({
        status: 'supported',
        response: {
          schema: 'resident-node-read-response/v1',
          requestId: '11111111-1111-4111-8111-111111111111',
          operation: 'node-snapshot-read',
          status: 'ok',
          result: parsedLegacy,
        },
      }),
    };
    const result = await readNodeAppsFromClient(fakeClient, {
      source: 'ad-hoc',
      management: 'ad-hoc',
    });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.apps).toHaveLength(1);
      expect(result.apps[0]).toMatchObject({
        alias: 'legacy-bot',
        source: 'ad-hoc',
        management: 'ad-hoc',
      });
    }
    const excluded = await readNodeAppsFromClient(fakeClient, { management: 'release' });
    expect(excluded.status).toBe('ok');
    if (excluded.status === 'ok') {
      expect(excluded.apps).toHaveLength(0);
    }
  });

  test('devkit --help covers Linux and macOS without quick-run and devkit dev quick is refused', async () => {
    const commands = delegatedHelpCommands();
    const byName = new Map(commands.map((c) => [c.name, c.description]));
    expect(byName.get('dev')).toContain('Linux');
    expect(byName.get('dev')).toContain('macOS');
    expect(byName.get('process')).toContain('Linux');
    expect(byName.get('process')).toContain('macOS');
    expect(byName.get('process')?.toLowerCase()).not.toContain('quick-run');
    expect(byName.get('run')).toContain('not a background daemon');

    const processLines: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: process.cwd(),
        args: ['--help'],
        write: (line) => {
          processLines.push(line);
        },
      }),
    ).toBe(0);
    const processHelp = processLines.join('\n');
    expect(processHelp.toLowerCase()).not.toContain('quick-run');
    expect(processHelp).toContain('--environment');

    await expect(
      runDevkitDev({
        cwd: process.cwd(),
        args: ['quick', 'list'],
        write: () => {},
      }),
    ).rejects.toThrow('unknown command: quick');
  });
});

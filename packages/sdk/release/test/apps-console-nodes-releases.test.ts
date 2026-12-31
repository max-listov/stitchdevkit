import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { statOrNull } from '../../src/fs-presence.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { runAppsConsole } from '../src/apps/console.ts';
import { createAppsBackgroundController } from '../src/apps/console-background.ts';
import {
  discoverPeerNodes,
  readAppsConsoleConfig,
  writeAppsConsoleConfig,
} from '../src/apps/console-config.ts';
import {
  collectGroupDomains,
  collectRowDomains,
  parseNginxPortDomains,
  resolveLocalRowDomains,
} from '../src/apps/console-domains.ts';
import {
  createAppsConsoleModel,
  reconcileAppsCollection,
  reconcileReleasesCollection,
  resizeAppsConsole,
} from '../src/apps/console-model.ts';
import { navigateAppsConsole } from '../src/apps/console-navigation.ts';
import {
  composeLocatedAppsRows,
  overlayRowKey,
  parseRemoteAppsSnapshot,
} from '../src/apps/console-nodes.ts';
import {
  type AppsReleaseEntry,
  computeReleaseDurationTrend,
  findLatestProjectRelease,
  linkPreviousVersions,
  releaseEntriesOfPage,
  releaseEntryOf,
} from '../src/apps/console-releases.ts';
import type { AppsNodeActivity } from '../src/apps/console-telemetry.ts';
import { createDefaultAppsUnitController } from '../src/apps/console-unit-controller.ts';
import { terminalKeyEvent } from '../src/apps/terminal-keys.ts';
import { renderAppsTui } from '../src/apps/tui.ts';
import { buildReleaseStageLines } from '../src/apps/tui-releases-stages.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import { HostAppRowSchema, HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { ResidentNodeReadUnavailableError } from '../src/node/resident/socket-frame.ts';
import { readNodeSettings } from '../src/node/settings/node-settings.ts';
import { ownedByQuickRun } from '../src/quick-run/ownership.ts';
import type {
  NodeReleaseHistoryPage,
  NodeReleaseSummary,
} from '../src/release-history/contract.ts';
import { stampManagedLaunchdPlist } from '../src/supervisor/launchd-managed-plist.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

function makeRow(overrides: {
  projectId: string;
  environment?: string;
  alias: string;
  process: string;
  selector?: string;
  unit?: string | null;
  pid?: number | null;
  state?: 'running' | 'stopped' | 'failed';
  incident?: string | null;
  releaseSha?: string;
  management?: 'release' | 'declared' | 'ad-hoc';
}) {
  const env = overrides.environment ?? 'development';
  const releaseSha = overrides.releaseSha ?? '0'.repeat(40);
  const management =
    overrides.management ??
    (releaseSha !== '0'.repeat(40) ? 'release' : env === 'local' ? 'ad-hoc' : 'declared');
  return HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: overrides.projectId,
      deploymentId: 'primary',
      environment: env,
      targetId: overrides.process,
    },
    management,
    selector:
      overrides.selector ?? `${overrides.projectId}/primary/${env}/${overrides.process}`,
    alias: overrides.alias,
    process: overrides.process,
    state: overrides.state ?? 'running',
    incident: overrides.incident ?? null,
    releaseSha,
    unit:
      overrides.unit === undefined
        ? `${overrides.alias}-${overrides.process}.service`
        : overrides.unit,
    pid: overrides.pid === undefined ? 2000 : overrides.pid,
    uptimeMs: 60_000,
    restarts: 0,
    cpuUsageNSec: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  });
}

function makeSnapshot(nodeId: string, rows: ReturnType<typeof makeRow>[]) {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    node: { nodeId, assignedAt: '2026-10-01T00:00:00.000Z' },
    catalogRevision: 1,
    revisionSha256: 'b'.repeat(64),
    capturedAt: '2026-10-10T12:00:00.000Z',
    outcome: 'ok',
    rows,
    errors: [],
  });
}

function makeRelease(overrides: {
  id: string;
  projectId: string;
  environment?: string;
  nodeId?: string;
  version: string | null;
  status?: AppsReleaseEntry['status'];
  startedAt: string;
  durationMs: number | null;
  stages?: AppsReleaseEntry['stages'];
}): AppsReleaseEntry {
  return {
    id: overrides.id,
    projectId: overrides.projectId,
    environment: overrides.environment ?? 'production',
    nodeId: overrides.nodeId ?? 'node-prod',
    version: overrides.version,
    previousVersion: null,
    sha: 'c'.repeat(40),
    status: overrides.status ?? 'verified',
    stage: 'verify',
    startedAt: overrides.startedAt,
    finishedAt: overrides.status === 'running' ? null : overrides.startedAt,
    durationMs: overrides.durationMs,
    stages: overrides.stages ?? [],
    actorLabel: 'ci/release',
  };
}

describe('apps console multi-node overlay, domains, and releases analytics', () => {
  test('discovers peer nodes from deployment bindings and persists config fail-closed', async () => {
    const root = await tempRoot('apps-console-config-');
    const policyDir = path.join(root, 'policy');
    await mkdir(path.join(policyDir, 'deployments', 'proj-alpha'), { recursive: true });
    await mkdir(path.join(policyDir, 'deployments', 'proj-beta'), { recursive: true });
    await writeFile(
      path.join(policyDir, 'deployments', 'proj-alpha', 'production.json'),
      JSON.stringify({
        schema: 'deployment-binding/v1',
        project: 'proj-alpha',
        environment: 'production',
        node: 'node-prod',
      }),
    );
    await writeFile(
      path.join(policyDir, 'deployments', 'proj-beta', 'production.json'),
      JSON.stringify({
        schema: 'deployment-binding/v1',
        project: 'proj-beta',
        environment: 'production',
        node: 'node-edge',
      }),
    );
    await writeFile(
      path.join(policyDir, 'deployments', 'proj-beta', 'broken.json'),
      '{not-json',
    );

    const discovered = await discoverPeerNodes(policyDir);
    expect(discovered.nodes).toEqual(['node-edge', 'node-prod']);
    expect(discovered.projectNodes.get('proj-alpha')).toEqual(['node-prod']);
    expect(discovered.projectNodes.get('proj-beta')).toEqual(['node-edge']);

    const configPath = path.join(root, 'config', 'apps-console.json');
    expect(await readAppsConsoleConfig(configPath)).toEqual({
      schema: 'apps-console-config/v1',
      defaultMode: 'local',
      extraNodes: [],
      overlayNodes: [],
    });

    await writeAppsConsoleConfig(
      {
        schema: 'apps-console-config/v1',
        defaultMode: 'overlay',
        extraNodes: ['node-extra', 'node-extra'],
        overlayNodes: ['node-prod'],
      },
      configPath,
    );
    expect(await readAppsConsoleConfig(configPath)).toEqual({
      schema: 'apps-console-config/v1',
      defaultMode: 'overlay',
      extraNodes: ['node-extra'],
      overlayNodes: ['node-prod'],
    });

    await writeFile(configPath, '{corrupt');
    expect((await readAppsConsoleConfig(configPath)).defaultMode).toBe('local');
  });

  test('extracts domains from nginx fragments, live ports, traffic switch, and snapshot routes and displays them in inspectors', async () => {
    const nginxA = `
      upstream api_pool { server 127.0.0.1:4100; }
      server {
        server_name app.example.invalid api.example.invalid _ localhost ~^ignore\\.invalid$;
        location / { proxy_pass http://api_pool; }
      }
      server {
        server_name web.example.invalid;
        location / { proxy_pass http://127.0.0.1:4101; }
      }
    `;
    const byPort = parseNginxPortDomains([nginxA, 'server { broken']);
    expect(byPort.get(4100)).toEqual(['api.example.invalid', 'app.example.invalid']);
    expect(byPort.get(4101)).toEqual(['web.example.invalid']);

    const root = await tempRoot('apps-console-nginx-');
    await writeFile(path.join(root, 'site.conf'), nginxA);
    const apiRow = makeRow({
      projectId: 'proj-alpha',
      alias: 'alpha-dev',
      process: 'api',
      pid: 3100,
    });
    const webRow = makeRow({
      projectId: 'proj-alpha',
      alias: 'alpha-dev',
      process: 'web',
      pid: 3101,
    });

    const resolved = await resolveLocalRowDomains([apiRow, webRow], undefined, {
      nginxDirectories: [root],
      readRowPorts: async (row) => (row.process === 'api' ? [4100] : [4101]),
    });
    expect(collectRowDomains(apiRow, undefined, resolved)).toEqual([
      'api.example.invalid',
      'app.example.invalid',
    ]);
    expect(collectGroupDomains([apiRow, webRow], undefined, resolved)).toEqual([
      'api.example.invalid',
      'app.example.invalid',
      'web.example.invalid',
    ]);

    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    model.resolvedDomains = resolved;
    reconcileAppsCollection(model, makeSnapshot('node-dev', [apiRow, webRow]));

    const groupTui = Bun.stripANSI(renderAppsTui(model));
    expect(groupTui).toContain('Domains');
    expect(groupTui).toContain('api.example.invalid');
    expect(groupTui).toContain('web.example.invalid');

    // Move to child row -> Process Inspector also shows its matched Domains
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    const rowTui = Bun.stripANSI(renderAppsTui(model));
    expect(rowTui).toContain('Domains');
    expect(rowTui).toContain('app.example.invalid');
  });

  test('supports multi-node switching, overlay merging by projectId without selector collision, remote control refusal, and saving defaults', async () => {
    const root = await tempRoot('apps-console-overlay-');
    const policyDir = path.join(root, 'policy');
    const configPath = path.join(root, 'apps-console.json');
    await mkdir(path.join(policyDir, 'deployments', 'proj-alpha'), { recursive: true });
    await writeFile(
      path.join(policyDir, 'deployments', 'proj-alpha', 'production.json'),
      JSON.stringify({
        schema: 'deployment-binding/v1',
        project: 'proj-alpha',
        environment: 'production',
        node: 'peer-prod',
      }),
    );

    const sharedSelector = 'proj-alpha/primary/shared/api';
    const localRow = makeRow({
      projectId: 'proj-alpha',
      environment: 'development',
      alias: 'alpha-dev',
      process: 'api',
      selector: sharedSelector,
      unit: 'alpha-dev-api.service',
    });
    const remoteRow = makeRow({
      projectId: 'proj-alpha',
      environment: 'production',
      alias: 'alpha-prod',
      process: 'api',
      selector: sharedSelector,
      unit: 'alpha-prod-api.service',
      releaseSha: 'a'.repeat(40),
    });

    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    model.peerAliases = ['peer-prod', 'peer-down'];
    model.overlayEnabledPeers = new Set(['peer-prod', 'peer-down']);
    model.nodes.set('peer-prod', {
      alias: 'peer-prod',
      nodeId: 'node-prod',
      isLocal: false,
      status: 'ok',
      snapshot: makeSnapshot('node-prod', [remoteRow]),
      releaseEntries: [],
    });
    model.nodes.set('peer-down', {
      alias: 'peer-down',
      nodeId: 'peer-down',
      isLocal: false,
      status: 'unreachable',
      detail: 'Connection refused',
      releaseEntries: [],
    });
    reconcileAppsCollection(model, makeSnapshot('node-dev', [localRow]));

    // `n` cycles local -> peer-prod -> peer-down -> overlay -> local
    expect(navigateAppsConsole(model, { type: 'text', text: 'n' })).toBe('node-changed');
    expect(model.activeNodeAlias).toBe('peer-prod');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('@ node-prod');

    // Remote single-node safety guard: s, u, r MUST refuse cleanly
    navigateAppsConsole(model, { type: 'text', text: 's' });
    expect(model.operation.status).toBe('idle');
    expect(model.message).toContain('Remote node control is disabled');
    navigateAppsConsole(model, { type: 'text', text: 'r' });
    expect(model.operation.status).toBe('idle');
    expect(model.message).toContain('Remote node control is disabled');

    // Cycling to offline peer surfaces honest offline card without crashing
    navigateAppsConsole(model, { type: 'text', text: 'n' });
    expect(model.activeNodeAlias).toBe('peer-down');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('unreachable');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('Connection refused');

    // Cycling once more enters overlay mode merging identical selectors under canonical projectId `proj-alpha`
    navigateAppsConsole(model, { type: 'text', text: 'n' });
    expect(model.nodeMode).toBe('overlay');
    const overlayFrame = Bun.stripANSI(renderAppsTui(model));
    expect(overlayFrame).toContain('(overlay)');
    expect(overlayFrame).toContain('▼ proj-alpha');
    expect(overlayFrame).toContain('dev·node-dev');
    expect(overlayFrame).toContain('prod·node-prod');

    // Group control on mixed local+remote overlay group MUST also refuse safely
    navigateAppsConsole(model, { type: 'text', text: 's' });
    expect(model.operation.status).toBe('idle');
    expect(model.message).toContain('Remote node control is disabled');

    // `N` opens Nodes & Overlay picker; Space toggles peer; `d` requests save-config
    navigateAppsConsole(model, { type: 'text', text: 'N' });
    expect(model.view).toBe('nodes');
    const modalFrame = Bun.stripANSI(renderAppsTui(model));
    expect(modalFrame).toContain('NODES & OVERLAY');
    expect(modalFrame).toContain('peer-prod');
    expect(modalFrame).toContain('✖ offline');
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'text', text: ' ' });
    expect(model.overlayEnabledPeers.has('peer-down')).toBe(false);
    expect(navigateAppsConsole(model, { type: 'text', text: 'd' })).toBe('save-config');

    // End-to-end CLI `--overlay` + `N` + `d` persists overlay default via runHostAppsCli
    const baseOp = createHostAppsOperator({
      catalogFile: absentPath(root, 'catalog.json'),
    });
    const op = { ...baseOp, snapshot: async () => makeSnapshot('node-dev', [localRow]) };
    const keys = ['N', 'd'];
    const outputs: string[] = [];
    const code = await runHostAppsCli({
      args: ['--overlay'],
      isTTY: true,
      term: 'xterm-256color',
      env: {},
      noColor: null,
      columns: () => 160,
      rows: () => 28,
      operator: op,
      configPath,
      policyDir,
      peerFetcher: {
        fetchSnapshot: async () => makeSnapshot('node-prod', [remoteRow]),
        fetchReleases: async () => [],
      },
      readKey: () => {
        if (!outputs.some((o) => o.includes('prod·node-prod'))) return null;
        if (keys.length > 0) return keys.shift() ?? null;
        return outputs.some((o) => o.includes('Saved default:')) ? 'q' : null;
      },
      refreshMs: 25,
      maxRefreshes: 30,
      write: (text) => {
        outputs.push(Bun.stripANSI(text));
      },
    });
    expect(code).toBe(0);
    const saved = await readAppsConsoleConfig(configPath);
    expect(saved.defaultMode).toBe('overlay');
    expect(saved.overlayNodes).toEqual(['peer-prod']);

    // Legacy 0.309.x remote v2 snapshot with non-systemd instance & legacy-process metric source lifts cleanly
    const legacyV2 = {
      schema: 'host-apps-snapshot/v2',
      node: { nodeId: 'node-legacy', assignedAt: '2026-08-01T00:00:00.000Z' },
      catalogRevision: 1,
      revisionSha256: 'b'.repeat(64),
      capturedAt: '2026-10-10T12:00:00.000Z',
      outcome: 'ok',
      rows: [
        {
          identity: {
            schemaVersion: 1,
            projectId: 'proj-legacy',
            deploymentId: 'primary',
            environment: 'production',
            targetId: 'worker',
          },
          selector: 'proj-legacy/primary/production/worker',
          alias: 'legacy-worker',
          process: 'worker',
          state: 'running',
          incident: null,
          releaseSha: 'a'.repeat(40),
          unit: 'legacy-worker.service',
          instance: { kind: 'legacy-manager', managerId: 1, pid: 1234 },
          pid: 1234,
          uptimeMs: 5_000,
          restarts: 0,
          cpuUsageNSec: null,
          cpuPercent: null,
          memoryCurrentBytes: 64 * 1_048_576,
          memoryPeakBytes: null,
          memoryHighBytes: null,
          memoryLimitBytes: null,
          tasksCurrent: null,
          metricEvidence: {
            cpuUsageNSec: {
              status: 'unsupported',
              source: 'legacy-process',
              capturedAt: '2026-10-10T12:00:00.000Z',
              sampleWindowMs: null,
            },
            cpuPercent: {
              status: 'unsupported',
              source: 'legacy-process',
              capturedAt: '2026-10-10T12:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryCurrentBytes: {
              status: 'measured',
              source: 'legacy-process',
              capturedAt: '2026-10-10T12:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryPeakBytes: {
              status: 'unsupported',
              source: 'legacy-process',
              capturedAt: '2026-10-10T12:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryHighBytes: {
              status: 'unsupported',
              source: 'legacy-process',
              capturedAt: '2026-10-10T12:00:00.000Z',
              sampleWindowMs: null,
            },
            memoryLimitBytes: {
              status: 'unsupported',
              source: 'legacy-process',
              capturedAt: '2026-10-10T12:00:00.000Z',
              sampleWindowMs: null,
            },
            tasksCurrent: {
              status: 'unsupported',
              source: 'legacy-process',
              capturedAt: '2026-10-10T12:00:00.000Z',
              sampleWindowMs: null,
            },
          },
          contract: 'operator-v1',
          observation: {
            kind: 'legacy-probe',
            checkedAt: '2026-10-10T12:00:00.000Z',
          },
          application: {
            runtimeMode: 'legacy-manager',
            appId: 'proj-legacy',
          },
        },
      ],
      errors: [],
    };
    const lifted = parseRemoteAppsSnapshot(legacyV2);
    expect(lifted.schema).toBe('host-apps-snapshot/v4');
    expect(lifted.rows[0]?.memoryCurrentBytes).toBe(64 * 1_048_576);
    expect(lifted.rows[0]?.metricEvidence.memoryCurrentBytes.status).toBe('measured');
  });

  test('normalizes releases, links previousVersion, computes duration trend sparkline, and renders Releases page + inspector release transitions', async () => {
    // 1. A deployment and a publication of the history in one shape
    const release: NodeReleaseSummary = {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'deployment',
      identity: {
        schemaVersion: 1,
        projectId: 'proj-alpha',
        deploymentId: 'primary',
        environment: 'production',
      },
      version: '2026.10.09.1',
      tag: null,
      sha: 'd'.repeat(40),
      previousSha: null,
      command: 'deploy',
      attemptNumber: 1,
      outcome: 'verified',
      stage: 'verify',
      reason: null,
      actor: null,
      startedAt: '2026-10-09T10:00:00.000Z',
      updatedAt: '2026-10-09T10:01:42.000Z',
      finishedAt: '2026-10-09T10:01:42.000Z',
      durationMs: 102_000,
      stages: [],
      availability: null,
      timing: null,
      migrations: null,
      recovery: null,
      commitSubject: null,
      node: null,
      transferred: null,
      summary: null,
    };
    const normalizedNode = releaseEntryOf(release, 'node-prod');
    expect(normalizedNode.version).toBe('2026.10.09.1');
    expect(normalizedNode.durationMs).toBe(102_000);
    expect(normalizedNode.stages).toHaveLength(0);

    const published: NodeReleaseSummary = {
      ...release,
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'publication',
      identity: {
        schemaVersion: 1,
        kind: 'publication',
        projectId: 'proj-sdk',
        registry: 'npm',
        packageName: 'proj-sdk',
      },
      version: '0.20.0',
      stage: 'publish',
      durationMs: 120_000,
      actor: { kind: 'human', name: 'operator' },
      stages: [
        { name: 'gate', state: 'passed', durationMs: 70_000 },
        { name: 'build', state: 'passed', durationMs: 30_000 },
        { name: 'publish', state: 'passed', durationMs: 20_000 },
      ],
    };
    /* Another machine prints its page, and one that prints something else has no releases to show. */
    const page: NodeReleaseHistoryPage = {
      schema: 'release-history/v1',
      releases: [published],
      total: 1,
      nextCursor: null,
      mark: null,
      continued: null,
      completeSince: '2026-10-01T00:00:00.000Z',
      oldestAt: published.startedAt,
    };
    expect(releaseEntriesOfPage({ schema: 'something-else' }, 'node-dev')).toEqual([]);
    const [normalizedPub] = releaseEntriesOfPage(page, 'node-dev');
    if (normalizedPub === undefined) throw new Error('the page lost its release');
    expect(normalizedPub).toMatchObject({ environment: 'npm', status: 'verified' });
    expect(normalizedPub.durationMs).toBe(120_000);
    expect(normalizedPub.actorLabel).toBe('operator');
    expect(normalizedPub.stages.map((s) => [s.stage, s.durationMs])).toEqual([
      ['gate', 70_000],
      ['build', 30_000],
      ['publish', 20_000],
    ]);

    // 2. Duration trend: 10 verified releases showing slowdown (+60% slower) & speedup (-40% faster) + sparse negative control
    const slowerSeries = Array.from({ length: 10 }, (_, idx) =>
      makeRelease({
        id: `slow-${idx}`,
        projectId: 'proj-alpha',
        version: `2026.10.${String(idx + 1).padStart(2, '0')}.1`,
        startedAt: `2026-10-${String(idx + 1).padStart(2, '0')}T10:00:00.000Z`,
        durationMs: idx < 5 ? 100_000 : 160_000,
      }),
    );
    const linked = linkPreviousVersions([
      ...slowerSeries,
      normalizedNode,
      normalizedPub,
      makeRelease({
        id: 'fail-mid',
        projectId: 'proj-alpha',
        version: '2026.10.10.2',
        status: 'failed',
        startedAt: '2026-10-10T11:00:00.000Z',
        durationMs: 45_000,
      }),
    ]);
    const latestVerifiedAlpha = findLatestProjectRelease(
      linked,
      'proj-alpha',
      'development',
    );
    expect(latestVerifiedAlpha?.matchKind).toBe('cross-env');
    expect(latestVerifiedAlpha?.entry.version).toBe('2026.10.10.1');
    expect(latestVerifiedAlpha?.entry.previousVersion).toBe('2026.10.09.1');

    const slowTrend = computeReleaseDurationTrend(slowerSeries);
    expect(slowTrend.sampleCount).toBe(10);
    expect(slowTrend.sparkline.length).toBe(10);
    expect(slowTrend.comparison).toMatchObject({
      label: 'last 5 vs prior 5',
      deltaPercent: 60,
      direction: 'slower',
    });

    const fastSeries = Array.from({ length: 10 }, (_, idx) =>
      makeRelease({
        id: `fast-${idx}`,
        projectId: 'proj-beta',
        version: `1.0.${idx}`,
        startedAt: `2026-10-${String(idx + 1).padStart(2, '0')}T10:00:00.000Z`,
        durationMs: idx < 5 ? 200_000 : 120_000,
      }),
    );
    expect(computeReleaseDurationTrend(fastSeries).comparison).toMatchObject({
      label: 'last 5 vs prior 5',
      deltaPercent: -40,
      direction: 'faster',
    });

    const smallTrend = computeReleaseDurationTrend(slowerSeries.slice(0, 6));
    expect(smallTrend.comparison?.label).toBe('last 3 vs prior 3');
    expect(computeReleaseDurationTrend(slowerSeries.slice(0, 1)).comparison).toBeNull();

    // 3. TUI: Inspector shows `Prod rel v2026.10.10.1 (← 2026.10.09.1)`, `R` jumps to project Releases, `g` toggles Global, stages render bars + honest no-stage message
    const devApi = makeRow({
      projectId: 'proj-alpha',
      environment: 'development',
      alias: 'alpha-dev',
      process: 'api',
    });
    const devWeb = makeRow({
      projectId: 'proj-alpha',
      environment: 'development',
      alias: 'alpha-dev',
      process: 'web',
    });
    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    model.releases = linked;
    resizeAppsConsole(model, 160, 28);
    reconcileAppsCollection(model, makeSnapshot('node-dev', [devApi, devWeb]));
    reconcileReleasesCollection(model);

    const processFrame = Bun.stripANSI(renderAppsTui(model));
    expect(processFrame).toContain('[1 Processes]');
    expect(processFrame).toContain('2 Releases');
    expect(processFrame).toContain('Prod rel');
    expect(processFrame).toContain('v2026.10.10.1 (← 2026.10.09.1)');

    // `R` on group jumps to Releases filtered to `proj-alpha`
    expect(navigateAppsConsole(model, { type: 'text', text: 'R' })).toBe(
      'releases-opened',
    );
    expect(model.view).toBe('releases');
    expect(model.releasesScope).toBe('project');
    expect(model.releasesProjectId).toBe('proj-alpha');
    const projReleasesFrame = Bun.stripANSI(renderAppsTui(model));
    expect(projReleasesFrame).toContain('[2 Releases]');
    expect(projReleasesFrame).toContain('[Project: proj-alpha]');
    expect(projReleasesFrame).toContain('Trend (last 5 vs prior 5)');
    expect(projReleasesFrame).toContain('slower');
    expect(projReleasesFrame).toContain('Per-stage timings not recorded');

    // `g` switches to Global view; select `proj-sdk` publication run -> shows per-stage breakdown bars & percentages
    navigateAppsConsole(model, { type: 'text', text: 'g' });
    expect(model.releasesScope).toBe('global');
    navigateAppsConsole(model, { type: 'text', text: ']' });
    // Cycle until `proj-sdk` is active
    if (model.releasesProjectId !== 'proj-sdk') {
      navigateAppsConsole(model, { type: 'text', text: ']' });
    }
    expect(model.releasesProjectId).toBe('proj-sdk');
    const stagesFrame = Bun.stripANSI(renderAppsTui(model));
    expect(stagesFrame).toContain('STAGES');
    expect(stagesFrame).toContain('gate');
    expect(stagesFrame).toContain('58%');
    expect(stagesFrame).toContain('build');
    expect(stagesFrame).toContain('25%');
    expect(stagesFrame).toContain('operator');

    // Returning via `1` goes back to Processes, and `R` inside `logs` STILL triggers evidence reload!
    navigateAppsConsole(model, { type: 'text', text: '1' });
    expect(model.view).toBe('list');
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'text', text: 'l' });
    expect(model.view).toBe('logs');
    expect(navigateAppsConsole(model, { type: 'text', text: 'R' })).toBe('reload');

    // Non-blocking background release + domain refresh in runAppsConsole
    const baseOp = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-bg-'), 'catalog.json'),
    });
    const frames: string[] = [];
    await runAppsConsole({
      operator: {
        ...baseOp,
        snapshot: async () => makeSnapshot('node-dev', [devApi, devWeb]),
        logSlice: async () => {
          throw new ResidentNodeReadUnavailableError('absent');
        },
        failureEventSlice: async () => {
          throw new ResidentNodeReadUnavailableError('absent');
        },
      },
      write: (text) => {
        frames.push(Bun.stripANSI(text));
      },
      columns: () => 160,
      rows: () => 28,
      readKey: () => null,
      refreshMs: 25,
      maxRefreshes: 2,
      readLocalDomains: async () => new Map([[devApi.selector, ['bg.example.invalid']]]),
      readLocalReleases: async () => [normalizedPub],
    });
    expect(frames.some((f) => f.includes('bg.example.invalid'))).toBe(true);
  });

  test('reads its own releases when it is told that they changed, and stops listening with the console', async () => {
    const model = createAppsConsoleModel(160, 28);
    model.nodes.set('local', {
      alias: 'local',
      nodeId: 'node-dev',
      isLocal: true,
      status: 'ok',
      releaseEntries: [],
    });
    const own: AppsReleaseEntry = {
      id: '10000000-0000-4000-8000-000000000001',
      projectId: 'shop',
      environment: 'production',
      nodeId: 'node-dev',
      version: '1.0.0',
      previousVersion: null,
      sha: null,
      status: 'verified',
      stage: null,
      startedAt: '2026-10-10T10:00:00.000Z',
      finishedAt: '2026-10-10T10:01:00.000Z',
      durationMs: 60_000,
      stages: [],
      actorLabel: null,
    };
    let reads = 0;
    let isListening = true;
    let changed: () => void = () => {};
    const background = createAppsBackgroundController({
      model,
      deps: {
        readLocalReleases: async () => {
          reads += 1;
          return reads === 1 ? [] : [own];
        },
        watchLocalReleases: async (told) => {
          changed = told;
          return () => {
            isListening = false;
          };
        },
      },
      isDone: () => false,
      onChange: () => {},
    });
    background.start();
    await until(() => reads === 1);
    changed();
    await until(() => model.releases.length === 1);
    expect(reads).toBe(2);
    background.stop();
    expect(isListening).toBe(false);
  });

  test('clears failed units on stop, surfaces group incidents, moves inspector toggle to i, and confirms ownership-verified delete (d/Delete)', async () => {
    const failedBackend = makeRow({
      projectId: 'proj-school',
      environment: 'development',
      alias: 'school-dev',
      process: 'backend',
      unit: 'school-dev-backend.service',
      pid: null,
      state: 'failed',
      incident: 'timeout',
    });
    const stoppedFrontend = makeRow({
      projectId: 'proj-school',
      environment: 'development',
      alias: 'school-dev',
      process: 'frontend',
      unit: 'school-dev-frontend.service',
      pid: null,
      state: 'stopped',
    });
    const doneInitJob = makeRow({
      projectId: 'proj-school',
      environment: 'development',
      alias: 'school-dev',
      process: 'db-migrate',
      unit: 'school-dev-db-migrate.service',
      pid: null,
      state: 'running',
    });
    const quickRunRow = makeRow({
      projectId: 'quick-demo',
      environment: 'local',
      management: 'ad-hoc',
      alias: 'quick-demo',
      process: 'quick-demo',
      unit: 'devkit-quick-demo.service',
      pid: 4201,
      state: 'running',
    });
    const prodManagedRow = makeRow({
      projectId: 'proj-prod',
      environment: 'production',
      alias: 'prod-app',
      process: 'api',
      unit: 'prod-app-api.service',
      pid: 4300,
      state: 'running',
      releaseSha: 'a'.repeat(40),
    });

    const activity: AppsNodeActivity = {
      observedAt: '2026-10-10T12:00:00.000Z',
      activeRuns: [],
      queuedRuns: [],
      pausedUnits: new Map(),
      activePublications: [],
      appFacts: new Map(),
      unitStates: new Map([
        ['school-dev-db-migrate.service', { activeState: 'active', subState: 'exited' }],
      ]),
    };

    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    model.nodeActivity = activity;
    reconcileAppsCollection(
      model,
      makeSnapshot('node-dev', [
        failedBackend,
        stoppedFrontend,
        doneInitJob,
        quickRunRow,
        prodManagedRow,
      ]),
    );

    // 1. Group Inspector shows Incident header + action hint + per-role incident text instead of empty dashes
    const groupFrame = Bun.stripANSI(renderAppsTui(model));
    expect(groupFrame).toContain('Incident');
    expect(groupFrame).toContain('backend: timeout');
    expect(groupFrame).toContain('f fail · l logs · s clear');
    expect(groupFrame).toContain('✖ backend');
    expect(groupFrame).toContain('i hide');
    expect(groupFrame).toContain('d del');
    expect(groupFrame).toContain('i insp');

    // 2. Pressing `s` on group with a `failed` role opens CONFIRM STOP targeting the failed unit (does NOT refuse as "already stopped")
    navigateAppsConsole(model, { type: 'text', text: 's' });
    expect(model.operation.status).toBe('confirming');
    expect(model.pendingAction?.action).toBe('stop');
    expect(model.pendingAction?.execution).toEqual({
      kind: 'units',
      units: ['school-dev-backend.service'],
      target: {
        kind: 'dev-stand',
        id: 'proj-school',
        roles: ['backend'],
        units: ['school-dev-backend.service'],
      },
    });
    navigateAppsConsole(model, { type: 'text', text: 'n' });
    expect(model.operation.status).toBe('idle');

    // Single failed role also allows `s` stop; single already-stopped role still refuses cleanly
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'text', text: 's' });
    expect(model.operation.status).toBe('confirming');
    expect(model.pendingAction?.action).toBe('stop');
    navigateAppsConsole(model, { type: 'text', text: 'n' });

    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'text', text: 's' });
    expect(model.operation.status).toBe('idle');
    expect(model.message).toContain('already stopped');

    // 3. `i` toggles inspector visibility (and back); `d` and Delete key (`\u001b[3~`) open CONFIRM DELETE
    navigateAppsConsole(model, { type: 'key', name: 'home' });
    expect(model.inspectorVisible).toBe(true);
    navigateAppsConsole(model, { type: 'text', text: 'i' });
    expect(model.inspectorVisible).toBe(false);
    navigateAppsConsole(model, { type: 'text', text: 'i' });
    expect(model.inspectorVisible).toBe(true);

    // Group delete on DEV stand includes hidden completed oneshot (`db-migrate`) alongside active roles
    navigateAppsConsole(model, { type: 'text', text: 'd' });
    expect(model.operation.status).toBe('confirming');
    expect(model.pendingAction?.action).toBe('remove');
    expect(model.pendingAction?.execution).toEqual({
      kind: 'units',
      units: [
        'school-dev-backend.service',
        'school-dev-frontend.service',
        'school-dev-db-migrate.service',
      ],
      target: {
        kind: 'dev-stand',
        id: 'proj-school',
        roles: ['backend', 'frontend', 'db-migrate'],
        units: [
          'school-dev-backend.service',
          'school-dev-frontend.service',
          'school-dev-db-migrate.service',
        ],
      },
    });
    const confirmDeleteFrame = Bun.stripANSI(renderAppsTui(model));
    expect(confirmDeleteFrame).toContain('CONFIRM REMOVE');
    expect(confirmDeleteFrame).toContain('Stops and removes owned unit files:');
    expect(confirmDeleteFrame).toContain('school-dev-db-migrate.service');
    navigateAppsConsole(model, { type: 'text', text: 'n' });

    // Hardware Delete key (`\u001b[3~`) decodes to `{ type: 'key', name: 'delete' }` and works on quick-run row
    const decodedDelete = terminalKeyEvent('\u001b[3~');
    expect(decodedDelete).toEqual({ type: 'key', name: 'delete' });
    // Move past school-dev group + 2 visible roles onto quick-demo (3 downs from home)
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    if (decodedDelete) navigateAppsConsole(model, decodedDelete);
    expect(model.operation.status).toBe('confirming');
    expect(model.pendingAction?.action).toBe('remove');
    expect(model.pendingAction?.execution).toEqual({
      kind: 'units',
      units: ['devkit-quick-demo.service'],
      target: {
        kind: 'ad-hoc',
        id: 'quick-demo',
        roles: ['quick-demo'],
        units: ['devkit-quick-demo.service'],
      },
    });
    navigateAppsConsole(model, { type: 'text', text: 'n' });

    // Managed production row MUST refuse `d` fail-closed
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'text', text: 'd' });
    expect(model.operation.status).toBe('idle');
    expect(model.message).toBe(
      'Cannot remove managed production deployment from console; use release retire',
    );

    // 4. Linux stop runs `stop` THEN `reset-failed`; Linux delete preflights ownership, timer, symlinks, and prunes the stands of the settings
    const root = await tempRoot('apps-delete-linux-');
    const unitDir = path.join(root, 'systemd');
    const policyDir = path.join(root, 'policy');
    const stateRoot = path.join(root, 'state');
    await mkdir(unitDir, { recursive: true });
    await mkdir(policyDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const ownedService = ownedByStand(
      ['[Unit]', 'Description=Demo Backend', '[Service]', 'ExecStart=/bin/true'],
      'school-dev',
      'backend',
      '/srv/demo',
    ).contents;
    const ownedTimer = ownedByStand(
      ['[Unit]', 'Description=Demo Timer', '[Timer]', 'OnCalendar=hourly'],
      'school-dev',
      'backend',
      '/srv/demo',
    ).contents;
    const ownedQuick = ownedByQuickRun(
      ['[Unit]', 'Description=Quick Demo', '[Service]', 'ExecStart=/bin/true'],
      {
        name: 'demo',
        cwd: '/srv/demo',
        executable: '/usr/bin/env',
        args: ['bun', 'run', 'dev'],
        env: {},
        envFile: null,
        port: null,
        memoryMb: 512,
        cpuPercent: 100,
        restart: 'on-failure',
      },
    ).contents;
    await writeFile(path.join(unitDir, 'school-dev-backend.service'), ownedService);
    await writeFile(path.join(unitDir, 'school-dev-backend.timer'), ownedTimer);
    await writeFile(path.join(unitDir, 'devkit-quick-demo.service'), ownedQuick);
    await writeFile(
      path.join(unitDir, 'foreign-app.service'),
      '[Unit]\nDescription=Foreign\n',
    );
    await symlink(
      path.join(unitDir, 'school-dev-backend.service'),
      path.join(unitDir, 'linked-app.service'),
    );
    await writeNodeSettings(policyDir, {
      'pause-stands': {
        'school-dev-backend.service': 'dev stand',
        'other-stand-api.service': 'keep other stand',
      },
      'keep-stands': { 'devkit-quick-demo.service': 'quick run' },
    });

    const sysCalls: string[][] = [];
    const linuxController = createDefaultAppsUnitController('linux', {
      systemdUnitDir: unitDir,
      policyDir,
      stateRoot,
      runSystemctl: async (args) => {
        sysCalls.push([...args]);
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    });

    // Stop runs `stop` followed immediately by `reset-failed`
    const stopRes = await linuxController({
      action: 'stop',
      units: ['school-dev-backend.service'],
    });
    expect(stopRes).toEqual({ status: 'ok' });
    expect(sysCalls).toEqual([
      ['stop', '--', 'school-dev-backend.service'],
      ['reset-failed', '--', 'school-dev-backend.service'],
    ]);
    sysCalls.length = 0;

    // Negative control: mixed owned + foreign unit refuses BEFORE mutating anything
    const foreignRes = await linuxController({
      action: 'remove',
      units: ['school-dev-backend.service', 'foreign-app.service'],
    });
    expect(foreignRes.status).toBe('failed');
    expect(foreignRes.detail).toContain('foreign unit');
    expect(sysCalls).toHaveLength(0);
    expect(await statOrNull(path.join(unitDir, 'school-dev-backend.service'))).not.toBe(
      null,
    );

    // Negative control: symlinked unit refuses via O_NOFOLLOW BEFORE mutating anything
    const symlinkRes = await linuxController({
      action: 'remove',
      units: ['linked-app.service'],
    });
    expect(symlinkRes.status).toBe('failed');
    expect(sysCalls).toHaveLength(0);

    // Positive control: deletes owned DEV stand service + companion timer + quick-run, reloads, resets-failed, and prunes the stands of the settings
    const deleteRes = await linuxController({
      action: 'remove',
      units: ['school-dev-backend.service', 'devkit-quick-demo.service'],
    });
    expect(deleteRes).toEqual({ status: 'ok' });
    expect(sysCalls[0]).toEqual([
      'stop',
      '--',
      'school-dev-backend.timer',
      'school-dev-backend.service',
      'devkit-quick-demo.service',
    ]);
    expect(sysCalls[1]?.[0]).toBe('disable');
    expect(sysCalls[2]).toEqual(['daemon-reload']);
    expect(sysCalls[3]?.[0]).toBe('reset-failed');
    expect(await statOrNull(path.join(unitDir, 'school-dev-backend.service'))).toBe(null);
    expect(await statOrNull(path.join(unitDir, 'school-dev-backend.timer'))).toBe(null);
    expect(await statOrNull(path.join(unitDir, 'devkit-quick-demo.service'))).toBe(null);
    expect(readNodeSettings(policyDir, (settings) => settings['pause-stands'])).toEqual({
      'other-stand-api.service': 'keep other stand',
    });
    expect(readNodeSettings(policyDir, (settings) => settings['keep-stands'])).toEqual(
      {},
    );

    // 5. macOS launchd delete verifies ownership fail-closed before stopping and unlinking
    const darwinRoot = await tempRoot('apps-delete-darwin-');
    const agentsDir = path.join(darwinRoot, 'LaunchAgents');
    await mkdir(agentsDir, { recursive: true });
    const basePlist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      '  <string>com.stitchdevkit.dev.demo-api</string>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    const ownedPlist = stampManagedLaunchdPlist(basePlist, 'dev-stand', {
      id: 'demo',
      role: 'api',
      root: '/srv/demo',
      unit: 'com.stitchdevkit.dev.demo-api',
      kind: 'service',
      logPath: '/tmp/demo.log',
    }).contents;
    await writeFile(
      path.join(agentsDir, 'com.stitchdevkit.dev.demo-api.plist'),
      ownedPlist,
    );
    await writeFile(
      path.join(agentsDir, 'com.stitchdevkit.dev.foreign.plist'),
      basePlist,
    );

    const launchctlCalls: string[][] = [];
    const darwinController = createDefaultAppsUnitController('darwin', {
      agentsDir,
      uid: 501,
      runLaunchctl: async (args) => {
        launchctlCalls.push([...args]);
        if (args[0] === 'print' && args[1]?.includes('/')) {
          return {
            exitCode: 113,
            signal: null,
            stdout: new Uint8Array(),
            stderr: new TextEncoder().encode('Could not find service'),
            timedOut: false,
            cancelled: false,
            descendantsStopped: false,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: new Uint8Array(),
          stderr: new Uint8Array(),
          timedOut: false,
          cancelled: false,
          descendantsStopped: false,
        };
      },
    });

    // Protected macOS infrastructure LaunchAgents fail-closed before ANY launchctl call (even when mixed with valid unit!)
    for (const protectedAgent of [
      'com.stitchdevkit.runtime-owner',
      'com.stitchdevkit.surface-update',
      'com.stitchdevkit.agent',
      'com.stitchdevkit.release.demo',
    ]) {
      const blocked = await darwinController({
        action: 'stop',
        units: ['com.stitchdevkit.dev.demo-api', protectedAgent],
      });
      expect(blocked.status).toBe('failed');
      expect(blocked.detail).toContain('protected infrastructure');
      expect(launchctlCalls).toHaveLength(0);
    }

    const darwinForeign = await darwinController({
      action: 'remove',
      units: ['com.stitchdevkit.dev.foreign.plist'],
    });
    expect(darwinForeign.status).toBe('failed');
    expect(darwinForeign.detail).toContain('foreign LaunchAgent');
    expect(launchctlCalls).toHaveLength(0);

    const darwinOwned = await darwinController({
      action: 'remove',
      units: ['com.stitchdevkit.dev.demo-api'],
    });
    expect(darwinOwned).toEqual({ status: 'ok' });
    expect(
      await statOrNull(path.join(agentsDir, 'com.stitchdevkit.dev.demo-api.plist')),
    ).toBe(null);
  });

  test('enforces audit invariants: kept stands stay, 2-role hidden-oneshot grouping, remote isolation, nginx hardening, overlay dedupe, peer-poll race, and Releases polish', async () => {
    // 1. Removing the last stand that may pause leaves the ones that are kept.
    const memRoot = await tempRoot('apps-delete-keep-guard-');
    const unitDir = path.join(memRoot, 'systemd');
    const policyDir = path.join(memRoot, 'policy');
    const stateRoot = path.join(memRoot, 'state');
    await mkdir(unitDir, { recursive: true });
    await mkdir(policyDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      path.join(unitDir, 'only-pausable.service'),
      ownedByStand(
        ['[Unit]', 'Description=Only Pausable', '[Service]', 'ExecStart=/bin/true'],
        'only-pausable',
        'api',
        '/srv/demo',
      ).contents,
    );
    await writeNodeSettings(policyDir, {
      'pause-stands': { 'only-pausable.service': 'pausable' },
      'keep-stands': { 'pinned-stand.service': 'kept' },
    });
    const guardCalls: string[][] = [];
    const guardedController = createDefaultAppsUnitController('linux', {
      systemdUnitDir: unitDir,
      policyDir,
      stateRoot,
      runSystemctl: async (args) => {
        guardCalls.push([...args]);
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    const guardRes = await guardedController({
      action: 'remove',
      units: ['only-pausable.service'],
    });
    expect(guardRes.status).toBe('ok');
    expect(guardCalls.length).toBeGreaterThan(0);
    expect(await statOrNull(path.join(unitDir, 'only-pausable.service'))).toBe(null);
    expect(readNodeSettings(policyDir, (settings) => settings['pause-stands'])).toEqual(
      {},
    );
    expect(readNodeSettings(policyDir, (settings) => settings['keep-stands'])).toEqual({
      'pinned-stand.service': 'kept',
    });

    // 2. 2-role DEV stand (1 active daemon + 1 hidden completed oneshot) stays a group so inspector shows Init jobs & `d` deletes BOTH units
    const webDaemon = makeRow({
      projectId: 'proj-pair',
      environment: 'development',
      alias: 'pair-dev',
      process: 'web',
      unit: 'pair-dev-web.service',
      state: 'running',
    });
    const initJob = makeRow({
      projectId: 'proj-pair',
      environment: 'development',
      alias: 'pair-dev',
      process: 'migrate',
      unit: 'pair-dev-migrate.service',
      pid: null,
      state: 'running',
    });
    const pairModel = createAppsConsoleModel(160, 28);
    pairModel.inventory = 'ready';
    pairModel.nodeActivity = {
      observedAt: '2026-10-10T12:00:00.000Z',
      activeRuns: [],
      queuedRuns: [],
      pausedUnits: new Map(),
      activePublications: [],
      appFacts: new Map(),
      unitStates: new Map([
        ['pair-dev-migrate.service', { activeState: 'active', subState: 'exited' }],
      ]),
    };
    reconcileAppsCollection(pairModel, makeSnapshot('node-dev', [webDaemon, initJob]));
    const pairFrame = Bun.stripANSI(renderAppsTui(pairModel));
    expect(pairFrame).toContain('▼ proj-pair');
    expect(pairFrame).toContain('Init jobs');
    expect(pairFrame).toContain('1 done');
    navigateAppsConsole(pairModel, { type: 'text', text: 'd' });
    expect(pairModel.operation.status).toBe('confirming');
    expect(pairModel.pendingAction?.execution).toEqual({
      kind: 'units',
      units: ['pair-dev-web.service', 'pair-dev-migrate.service'],
      target: {
        kind: 'dev-stand',
        id: 'proj-pair',
        roles: ['web', 'migrate'],
        units: ['pair-dev-web.service', 'pair-dev-migrate.service'],
      },
    });
    navigateAppsConsole(pairModel, { type: 'text', text: 'n' });

    // 3. Remote isolation (l/f refused, local domains/activity never bleed to remote rows, remote clock shown) + overlay self-peer dedupe & flat focus
    const sharedSelector = 'proj-shared/primary/production/api';
    const localShared = makeRow({
      projectId: 'proj-shared',
      environment: 'development',
      alias: 'shared-dev',
      process: 'api',
      selector: sharedSelector,
      unit: 'shared-dev-api.service',
    });
    const remoteShared = makeRow({
      projectId: 'proj-shared',
      environment: 'production',
      alias: 'shared-prod',
      process: 'api',
      selector: sharedSelector,
      unit: 'shared-prod-api.service',
      releaseSha: 'b'.repeat(40),
    });
    const remoteSnap = HostAppsSnapshotSchema.parse({
      ...makeSnapshot('node-prod', [remoteShared]),
      capturedAt: '2026-10-10T14:22:33.000Z',
    });
    const selfPeerSnap = makeSnapshot('node-dev', [localShared]);
    const locatedOverlay = composeLocatedAppsRows({
      nodeMode: 'overlay',
      activeNodeAlias: 'local',
      localSnapshot: makeSnapshot('node-dev', [localShared]),
      nodes: new Map([
        [
          'local',
          {
            alias: 'local',
            nodeId: 'node-dev',
            isLocal: true,
            status: 'ok',
            snapshot: makeSnapshot('node-dev', [localShared]),
            releaseEntries: [],
          },
        ],
        [
          'peer-self',
          {
            alias: 'peer-self',
            nodeId: 'node-dev',
            isLocal: false,
            status: 'ok',
            snapshot: selfPeerSnap,
            releaseEntries: [],
          },
        ],
        [
          'peer-prod',
          {
            alias: 'peer-prod',
            nodeId: 'node-prod',
            isLocal: false,
            status: 'ok',
            snapshot: remoteSnap,
            releaseEntries: [],
          },
        ],
      ]),
      peerAliases: ['peer-prod', 'peer-self'],
      overlayEnabledPeers: new Set(['peer-prod', 'peer-self']),
    });
    expect(locatedOverlay).toHaveLength(2);
    expect(locatedOverlay.map((entry) => entry.key)).toEqual([
      overlayRowKey('local', sharedSelector),
      overlayRowKey('peer-prod', sharedSelector),
    ]);

    const isoModel = createAppsConsoleModel(160, 28);
    isoModel.inventory = 'ready';
    isoModel.peerAliases = ['peer-prod'];
    isoModel.overlayEnabledPeers = new Set(['peer-prod']);
    isoModel.resolvedDomains = new Map([
      [sharedSelector, ['local-only.example.invalid']],
    ]);
    isoModel.nodes.set('peer-prod', {
      alias: 'peer-prod',
      nodeId: 'node-prod',
      isLocal: false,
      status: 'ok',
      snapshot: remoteSnap,
      releaseEntries: [],
    });
    reconcileAppsCollection(isoModel, makeSnapshot('node-dev', [localShared]));
    navigateAppsConsole(isoModel, { type: 'text', text: 'n' });
    expect(isoModel.activeNodeAlias).toBe('peer-prod');
    const remoteSingleFrame = Bun.stripANSI(renderAppsTui(isoModel));
    expect(remoteSingleFrame).toContain('14:22:33Z');
    expect(remoteSingleFrame).not.toContain('local-only.example.invalid');
    navigateAppsConsole(isoModel, { type: 'text', text: 'l' });
    expect(isoModel.view).toBe('list');
    expect(isoModel.message).toContain('remote nodes are unavailable');
    navigateAppsConsole(isoModel, { type: 'text', text: 'f' });
    expect(isoModel.view).toBe('list');
    expect(isoModel.message).toContain('remote nodes are unavailable');

    navigateAppsConsole(isoModel, { type: 'text', text: 'm' });
    expect(isoModel.nodeMode).toBe('overlay');
    navigateAppsConsole(isoModel, { type: 'text', text: 'g' });
    expect(isoModel.grouped).toBe(false);
    expect(isoModel.collection.selectedKey).toBe(overlayRowKey('local', sharedSelector));

    // 4. pollPeerSnapshot preserves concurrent releaseEntries written by pollReleases
    let resolveSnap: ((snap: ReturnType<typeof makeSnapshot>) => void) | undefined;
    const snapPromise = new Promise<ReturnType<typeof makeSnapshot>>((resolve) => {
      resolveSnap = resolve;
    });
    const raceModel = createAppsConsoleModel(160, 28);
    raceModel.peerAliases = ['peer-race'];
    raceModel.overlayEnabledPeers = new Set(['peer-race']);
    raceModel.nodeMode = 'overlay';
    const relEntry: AppsReleaseEntry = {
      id: 'race-rel-1',
      projectId: 'proj-race',
      environment: 'production',
      nodeId: 'node-prod',
      version: '2.0.0',
      previousVersion: null,
      sha: null,
      status: 'verified',
      stage: 'done',
      startedAt: '2026-10-10T10:00:00Z',
      finishedAt: '2026-10-10T10:01:00Z',
      durationMs: 60_000,
      stages: [],
      actorLabel: null,
    };
    const bg = createAppsBackgroundController({
      model: raceModel,
      deps: {
        peerFetcher: {
          fetchSnapshot: () => snapPromise,
          fetchReleases: async () => [relEntry],
        },
      },
      isDone: () => false,
      onChange: () => undefined,
    });
    bg.onNodeChanged();
    bg.onReleasesOpened();
    await until(() => raceModel.nodes.get('peer-race')?.releaseEntries.length === 1);
    expect(raceModel.nodes.get('peer-race')?.releaseEntries).toHaveLength(1);
    resolveSnap?.(remoteSnap);
    await until(() => raceModel.nodes.get('peer-race')?.status === 'ok');
    expect(raceModel.nodes.get('peer-race')?.status).toBe('ok');
    expect(raceModel.nodes.get('peer-race')?.releaseEntries).toHaveLength(1);
    bg.stop();

    // 5. Hardened nginx domain & loopback upstream parser
    const hardenedPorts = parseNginxPortDomains([
      [
        'upstream down_pool { server 127.0.0.1:4100 down; }',
        'server {',
        '  server_name *.wild.example.invalid 10.0.0.1 $host _ localhost good.example.invalid;',
        '  location /a { proxy_pass http://127.0.0.1:4101; }',
        '  location /b { proxy_pass http://10.0.0.5:4102; }',
        '  location /c { proxy_pass http://down_pool; }',
        '  location /d { proxy_pass http://$dynamic_upstream; }',
        '  location /e { proxy_pass http://[::1]:4103; }',
        '}',
      ].join('\n'),
    ]);
    expect(hardenedPorts.get(4101)).toEqual(['good.example.invalid']);
    expect(hardenedPorts.get(4103)).toEqual(['good.example.invalid']);
    expect(hardenedPorts.has(4100)).toBe(false);
    expect(hardenedPorts.has(4102)).toBe(false);

    // 6. Numeric timestamp sorting across timezone offsets, and `i` toggle in Releases view
    const tzLinked = linkPreviousVersions([
      {
        id: 'rel-earlier',
        projectId: 'proj-tz',
        environment: 'production',
        nodeId: 'n1',
        version: '1.0.0',
        previousVersion: null,
        sha: null,
        status: 'verified',
        stage: 'done',
        startedAt: '2026-10-10T12:00:00+04:00',
        finishedAt: '2026-10-10T12:01:00+04:00',
        durationMs: 60_000,
        stages: [],
        actorLabel: null,
      },
      {
        id: 'rel-later',
        projectId: 'proj-tz',
        environment: 'production',
        nodeId: 'n1',
        version: '1.1.0',
        previousVersion: null,
        sha: null,
        status: 'verified',
        stage: 'done',
        startedAt: '2026-10-10T10:00:00Z',
        finishedAt: '2026-10-10T10:01:00Z',
        durationMs: 60_000,
        stages: [],
        actorLabel: null,
      },
    ]);
    const latestTz = tzLinked[0];
    expect(latestTz?.version).toBe('1.1.0');
    expect(latestTz?.previousVersion).toBe('1.0.0');
    if (latestTz) {
      const stageLines = buildReleaseStageLines({
        release: latestTz,
        nowMs: Date.parse('2026-10-10T12:00:00Z'),
        innerWidth: 50,
      }).join('\n');
      expect(stageLines).toContain('Per-stage timings not recorded');
    }

    navigateAppsConsole(isoModel, { type: 'text', text: '2' });
    expect(isoModel.view).toBe('releases');
    isoModel.inspectorVisible = true;
    navigateAppsConsole(isoModel, { type: 'text', text: 'd' });
    expect(isoModel.inspectorVisible).toBe(true);
    navigateAppsConsole(isoModel, { type: 'text', text: 'i' });
    expect(isoModel.inspectorVisible).toBe(false);
  });
});

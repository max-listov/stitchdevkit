import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import type {
  DeploymentRouteLoggingPolicy,
  NodeRouteLoggingOwnership,
} from '../src/contract/route-logging.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { readRouteLogs } from '../src/node/read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-dispatch.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { deploymentRouteGroupId } from '../src/node/route/domain-policy.ts';
import { routeLogSources } from '../src/node/route/route-logging.ts';
import {
  NODE_ROUTE_LOGS_READ,
  NodeRouteLogsReadInputSchema,
} from '../src/node/route-logs/contract.ts';
import {
  decodeRouteLogsCursor,
  encodeRouteLogsCursor,
} from '../src/node/route-logs/cursor.ts';
import { projectTrafficSwitchMetricsToL7 } from '../src/node/route-logs/metrics.ts';
import {
  parseNginxAccessLine,
  readNginxAccessLogFile,
} from '../src/node/route-logs/nginx-access.ts';
import { buildNodeRouteAttributionIndex } from '../src/node/route-logs/route-index.ts';
import { readNodeRouteLogs } from '../src/node/route-logs/route-logs-read.ts';
import { assembleNodeSnapshot } from '../src/node/snapshot/assemble.ts';
import type {
  TrafficSwitchMetricsResponse,
  TrafficSwitchRequestsResponse,
  TrafficSwitchStatus,
} from '../src/traffic-switch/contract.ts';
import { trafficSwitchNodeLayout } from '../src/traffic-switch/node-layout.ts';
import type { TrafficSwitchNodeReport } from '../src/traffic-switch/node-report.ts';

const tempRoot = temporaryRoots();
const SAMPLE_SHA = 'a'.repeat(40);
const SAMPLE_HASH = 'b'.repeat(64);
const NOW_ISO = '2026-12-19T12:00:00.000Z';

function sampleLoggingOwnership(logRoot: string): NodeRouteLoggingOwnership {
  return {
    schema: 'node-route-logging-owner/v1',
    nodeId: 'node-alpha',
    logRoot,
    securitySnippetFile: path.join(logRoot, 'security.conf'),
    securitySnippetSha256: SAMPLE_HASH,
    securityAccessFile: path.join(logRoot, 'security-access.log'),
    accessFormat: 'combined',
    securityFormat: 'combined',
    retentionSeconds: 86_400,
    maxGenerations: 7,
    maxBytes: 10_485_760,
    writerUid: 33,
    writerGid: 4,
  };
}

async function createRouteCatalogFixture(
  root: string,
  options: { readonly withLogging?: boolean } = {},
) {
  const stateRoot = path.join(root, 'apps');
  const logRoot = path.join(root, 'logs');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(logRoot, { recursive: true });

  const loggingOwner = options.withLogging ? sampleLoggingOwnership(logRoot) : undefined;
  const shopLoggingPolicy: DeploymentRouteLoggingPolicy | undefined = options.withLogging
    ? {
        owner: 'node-owned',
        ordinary: { errorLevel: 'warn' },
        security: 'node-owned',
      }
    : undefined;
  const docsLoggingPolicy: DeploymentRouteLoggingPolicy | undefined = options.withLogging
    ? {
        owner: 'node-owned',
        ordinary: { errorLevel: 'warn' },
        security: 'node-owned',
      }
    : undefined;

  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'shop',
          deploymentId: 'primary',
          environment: 'production',
        },
        repositoryId: 'example/shop',
        releaseSha: SAMPLE_SHA,
        runtimeRoot: path.join(root, 'srv', 'shop'),
        targets: [
          {
            id: 'api',
            kind: 'systemd',
            unit: 'shop-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: { app: 'shop', process: 'api', log: { kind: 'journal' } },
          },
        ],
        routes: [
          {
            id: 'web',
            targetId: 'api',
            exposure: 'public',
            domains: ['shop.example.com'],
            listeners: [{ port: 443, tls: true }],
            upstream: 'http://127.0.0.1:3100',
            pathPrefix: '/',
            ...(shopLoggingPolicy ? { logging: shopLoggingPolicy } : {}),
          },
        ],
        releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
        ownedSystemdTargets: [],
        registeredAt: NOW_ISO,
      },
      {
        identity: {
          schemaVersion: 1,
          projectId: 'docs',
          deploymentId: 'site',
          environment: 'production',
        },
        repositoryId: 'example/docs',
        releaseSha: SAMPLE_SHA,
        runtimeRoot: path.join(root, 'srv', 'docs'),
        targets: [
          {
            id: 'site',
            kind: 'static',
            serving: { root: 'dist' },
            lifecycle: 'continuous',
            criticality: 'non-critical',
            probes: [],
          },
        ],
        routes: [
          {
            id: 'landing',
            targetId: 'site',
            exposure: 'public',
            domains: ['docs.example.com'],
            listeners: [{ port: 443, tls: true }],
            serving: { root: 'dist' },
            pathPrefix: '/',
            ...(docsLoggingPolicy ? { logging: docsLoggingPolicy } : {}),
          },
        ],
        releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
        ownedSystemdTargets: [],
        registeredAt: NOW_ISO,
      },
    ],
  });

  await writeFile(path.join(stateRoot, 'catalog.json'), JSON.stringify(catalog, null, 2));

  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    nodeId: 'node-alpha',
    environment: 'production',
    mode: 'systemd',
    stateRoot,
    ...(loggingOwner
      ? {
          routes: {
            logging: loggingOwner,
            exposureAddresses: { localhost: '127.0.0.1' },
          },
        }
      : {}),
  });

  const shopAccessFile =
    loggingOwner && shopLoggingPolicy
      ? (routeLogSources({
          identity: {
            schemaVersion: 1,
            projectId: 'shop',
            deploymentId: 'primary',
            environment: 'production',
          },
          routeId: 'web',
          policy: shopLoggingPolicy,
          ownership: loggingOwner,
        }).find((src) => src.scope === 'project' && src.kind === 'access')?.file ?? null)
      : null;

  const docsAccessFile =
    loggingOwner && docsLoggingPolicy
      ? (routeLogSources({
          identity: {
            schemaVersion: 1,
            projectId: 'docs',
            deploymentId: 'site',
            environment: 'production',
          },
          routeId: 'landing',
          policy: docsLoggingPolicy,
          ownership: loggingOwner,
        }).find((src) => src.scope === 'project' && src.kind === 'access')?.file ?? null)
      : null;

  return {
    stateRoot,
    logRoot,
    profile,
    loggingOwner,
    shopAccessFile,
    docsAccessFile,
  };
}

function makeSwitchStatus(
  services: ReadonlyArray<{ readonly name: string; readonly hosts: readonly string[] }>,
): TrafficSwitchStatus {
  return {
    schema: 'traffic-switch-status/v1',
    version: '0.320.0',
    pid: 4242,
    startedAt: '2026-12-19T11:00:00.000Z',
    listen: '127.0.0.1:8080',
    stateUnreadable: null,
    services: services.map((svc) => ({
      name: svc.name,
      hosts: [...svc.hosts],
      pathPrefix: '/',
      maxConnections: 256,
      state: 'running',
      pausedAt: null,
      queued: 0,
      target: { address: '127.0.0.1:3100', inflight: 0, webSockets: 0 },
      draining: [],
      counters: { requests: 10, failures: 0, rejected: 0, targetErrors: 0 },
      lastSwitchAt: null,
    })),
  };
}

function makeSwitchMetrics(
  service: string,
  capturedAt = NOW_ISO,
): TrafficSwitchMetricsResponse {
  return {
    schema: 'traffic-switch-metrics/v1',
    epoch: '0123456789abcdef',
    windowSec: 900,
    capturedAt,
    summary: {
      counts: { total: 4, s2xx: 3, s3xx: 0, s4xx: 0, s5xx: 1, other: 0 },
      rps: 0.0044,
      errorRate: 0.25,
      latencyMs: { p50: 12.5, p75: 18.0, p95: 42.1 },
    },
    buckets: [
      {
        start: '2026-12-19T11:59:00.000Z',
        counts: { total: 4, s2xx: 3, s3xx: 0, s4xx: 0, s5xx: 1, other: 0 },
        rps: 0.0667,
        latencyMs: { p50: 12.5, p75: 18.0, p95: 42.1 },
      },
    ],
    services: [
      {
        service,
        counts: { total: 4, s2xx: 3, s3xx: 0, s4xx: 0, s5xx: 1, other: 0 },
        rps: 0.0044,
        errorRate: 0.25,
        latencyMs: { p50: 12.5, p75: 18.0, p95: 42.1 },
      },
    ],
  };
}

describe('node-route-logs-read cursors, nginx parser, attribution, metrics and resident wiring', () => {
  test('rl1_ cursor round-trips, rejects malformed values, and stays browser-safe', async () => {
    const encoded = encodeRouteLogsCursor({
      switchPos: { epoch: '0123456789abcdef', seq: 42 },
      nginxPos: { aabbccddeeff: { inode: '1:2', offset: 128 } },
    });
    expect(encoded).not.toBeNull();
    expect(encoded?.startsWith('rl1_')).toBe(true);
    expect(decodeRouteLogsCursor(encoded ?? '')).toEqual({
      switchPos: { epoch: '0123456789abcdef', seq: 42 },
      nginxPos: { aabbccddeeff: { inode: '1:2', offset: 128 } },
    });
    expect(encodeRouteLogsCursor({})).toBeNull();
    expect(decodeRouteLogsCursor('tl1_invalid')).toBeNull();
    expect(decodeRouteLogsCursor('rl1_not-valid-base64!!!')).toBeNull();

    const cursorSrc = await readFile(
      path.resolve(import.meta.dir, '../src/node/route-logs/cursor.ts'),
      'utf8',
    );
    const contractSrc = await readFile(
      path.resolve(import.meta.dir, '../src/node/route-logs/contract.ts'),
      'utf8',
    );
    expect(cursorSrc).not.toMatch(/from\s+['"]node:/u);
    expect(contractSrc).not.toMatch(/from\s+['"]node:/u);
  });

  test('parseNginxAccessLine strips query secrets, preserves nullable durationMs, and reads JSON/combined/vhost_combined', () => {
    const jsonLine = JSON.stringify({
      time_iso8601: '2026-12-19T11:59:10+00:00',
      host: 'SHOP.EXAMPLE.COM:443',
      method: 'post',
      request_uri: '/api/login?token=super-secret&code=123#frag',
      status: 201,
      request_time: 0.0425,
      request_id: 'req-abc_123',
    });
    expect(parseNginxAccessLine(jsonLine, 'fallback.example.com')).toEqual({
      time: '2026-12-19T11:59:10.000Z',
      host: 'shop.example.com',
      method: 'POST',
      path: '/api/login',
      status: 201,
      durationMs: 42.5,
      requestId: 'req-abc_123',
    });

    const combinedLine =
      '127.0.0.1 - - [19/Dec/2026:11:59:20 +0000] "GET /items?api_key=secret-value HTTP/1.1" 200 512 "-" "curl/8.0"';
    const parsedCombined = parseNginxAccessLine(combinedLine, 'docs.example.com');
    expect(parsedCombined).toEqual({
      time: '2026-12-19T11:59:20.000Z',
      host: 'docs.example.com',
      method: 'GET',
      path: '/items',
      status: 200,
      durationMs: null,
      requestId: null,
    });

    const vhostLine =
      'docs.example.com:443 127.0.0.1 - - [19/Dec/2026:11:59:30 +0000] "GET /guide?secret=1 HTTP/2.0" 304 0 "-" "Mozilla/5.0" rt=0.015 rid=bad/request/id';
    const parsedVhost = parseNginxAccessLine(vhostLine, '');
    expect(parsedVhost).toEqual({
      time: '2026-12-19T11:59:30.000Z',
      host: 'docs.example.com',
      method: 'GET',
      path: '/guide',
      status: 304,
      durationMs: 15,
      requestId: null,
    });
  });

  test('readNginxAccessLogFile tracks offsets incrementally, detects rotation, and refuses symlinks with O_NOFOLLOW', async () => {
    const root = await tempRoot('devkit-route-logs-file-');
    const logFile = path.join(root, 'access.log');
    const secretFile = path.join(root, 'secret.txt');
    const linkFile = path.join(root, 'link.log');
    await writeFile(secretFile, 'top-secret\n');
    await symlink(secretFile, linkFile);

    const symlinkResult = await readNginxAccessLogFile({ file: linkFile });
    expect(symlinkResult.status).toBe('unreadable');

    await writeFile(logFile, 'line-1\nline-2\n');
    const first = await readNginxAccessLogFile({ file: logFile });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;
    expect(first.lines.map((line) => line.text)).toEqual(['line-1', 'line-2']);
    expect(first.rotated).toBe(false);
    expect(first.hasMore).toBe(false);

    await writeFile(logFile, 'line-1\nline-2\nline-3\n');
    const second = await readNginxAccessLogFile({
      file: logFile,
      previous: { inode: first.inode, offset: first.nextOffset },
    });
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') return;
    expect(second.lines.map((line) => line.text)).toEqual(['line-3']);
    expect(second.rotated).toBe(false);

    // Truncation / rotation shrinks the file below previous offset.
    await writeFile(logFile, 'rot-1\n');
    const rotated = await readNginxAccessLogFile({
      file: logFile,
      previous: { inode: second.inode, offset: second.nextOffset },
    });
    expect(rotated.status).toBe('ok');
    if (rotated.status !== 'ok') return;
    expect(rotated.rotated).toBe(true);
    expect(rotated.lines.map((line) => line.text)).toEqual(['rot-1']);
  });

  test('returns honest not-configured and unavailable statuses when sources are absent or failing', async () => {
    const root = await tempRoot('devkit-route-logs-empty-');
    const fixture = await createRouteCatalogFixture(root);

    const notConfigured = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({}),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient: null,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(notConfigured.status).toBe('not-configured');
    expect(notConfigured.events).toEqual([]);
    expect(notConfigured.nextCursor).toBeNull();

    const unavailable = await readNodeRouteLogs(NodeRouteLogsReadInputSchema.parse({}), {
      stateRoot: fixture.stateRoot,
      profile: fixture.profile,
      switchClient: {
        status: async () => {
          throw new Error('connect ECONNREFUSED');
        },
        requests: async () => {
          throw new Error('connect ECONNREFUSED');
        },
        metrics: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      },
      readEffectiveNginx: async () => null,
      now: () => new Date(NOW_ISO),
    });
    expect(unavailable.status).toBe('unavailable');
    expect(unavailable.detail).toContain('ECONNREFUSED');
  });

  test('reads switch + project nginx logs, suppresses double-counting, excludes shared-security, and handles gaps/filters/budgets', async () => {
    const root = await tempRoot('devkit-route-logs-mixed-');
    const fixture = await createRouteCatalogFixture(root, { withLogging: true });
    if (!fixture.shopAccessFile || !fixture.docsAccessFile || !fixture.loggingOwner) {
      throw new Error('expected project access log paths');
    }

    await mkdir(path.dirname(fixture.shopAccessFile), { recursive: true });
    await mkdir(path.dirname(fixture.docsAccessFile), { recursive: true });

    // shop.example.com is served by switch AND logged by nginx -> must NOT double-count in source: 'all'.
    await writeFile(
      fixture.shopAccessFile,
      `${JSON.stringify({
        time_iso8601: '2026-12-19T11:59:11Z',
        host: 'shop.example.com',
        method: 'GET',
        request_uri: '/orders?secret=leak1',
        status: 200,
        request_time: 0.012,
      })}\n`,
    );
    // docs.example.com is static-site / nginx-only (combined format without durationMs).
    await writeFile(
      fixture.docsAccessFile,
      '127.0.0.1 - - [19/Dec/2026:11:59:12 +0000] "GET /guide?token=leak2 HTTP/1.1" 200 1024 "-" "curl/8.0"\n',
    );
    // Shared security access log MUST NEVER be exposed even when populated.
    await writeFile(
      fixture.loggingOwner.securityAccessFile,
      `${JSON.stringify({
        time_iso8601: '2026-12-19T11:59:13Z',
        host: 'shop.example.com',
        method: 'GET',
        request_uri: '/security-probe-must-not-appear',
        status: 403,
        request_time: 0.001,
      })}\n`,
    );

    let currentEpoch = 'epoch11111111111';
    let switchGap = false;
    const switchEvents: TrafficSwitchRequestsResponse['events'] = [
      {
        seq: 1,
        time: '2026-12-19T11:59:11.000Z',
        service: 'shop-primary-web',
        host: 'shop.example.com',
        method: 'GET',
        path: '/orders?secret=leak1',
        status: 200,
        durationMs: 11.4,
        requestId: 'req-order-1',
      },
      {
        seq: 2,
        time: '2026-12-19T11:59:14.000Z',
        service: 'shop-primary-web',
        host: 'shop.example.com',
        method: 'POST',
        path: '/orders',
        status: 502,
        durationMs: 42.1,
        requestId: 'req-order-2',
      },
    ];

    const switchClient = {
      status: async () =>
        makeSwitchStatus([{ name: 'shop-primary-web', hosts: ['shop.example.com'] }]),
      requests: async (query?: {
        afterSeq?: number;
        epoch?: string;
      }): Promise<TrafficSwitchRequestsResponse> => {
        const epochChanged = query?.epoch !== undefined && query.epoch !== currentEpoch;
        const filtered =
          query?.afterSeq !== undefined && !epochChanged
            ? switchEvents.filter((ev) => ev.seq > (query.afterSeq ?? 0))
            : switchEvents;
        return {
          schema: 'traffic-switch-requests/v1',
          epoch: currentEpoch,
          earliestSeq: switchEvents[0]?.seq ?? 0,
          latestSeq: switchEvents.at(-1)?.seq ?? 0,
          gap: epochChanged || switchGap,
          truncated: false,
          events: filtered,
        };
      },
      metrics: async () => makeSwitchMetrics('shop-primary-web'),
    };

    const page = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({ includeMetrics: true, windowMinutes: 15 }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );

    expect(page.status).toBe('events');
    expect(page.sources).toEqual(['switch', 'nginx']);
    // 2 switch events + 1 nginx-only docs event; shop nginx duplicate & shared-security suppressed!
    expect(page.events).toHaveLength(3);
    expect(
      page.events.map((e) => `${e.source}:${e.projectId}:${e.path}:${e.status}`),
    ).toEqual([
      'switch:shop:/orders:200',
      'nginx:docs:/guide:200',
      'switch:shop:/orders:502',
    ]);
    // Query secrets stripped everywhere.
    expect(JSON.stringify(page)).not.toContain('leak1');
    expect(JSON.stringify(page)).not.toContain('leak2');
    expect(JSON.stringify(page)).not.toContain('security-probe-must-not-appear');
    // Nginx combined line keeps durationMs: null (never fabricated 0).
    expect(page.events[1]?.durationMs).toBeNull();
    expect(page.metrics?.source).toBe('mixed');
    // Go switch sliding metrics (4) + nginx-only docs event (1) = 5 (never drops Go switch window).
    expect(page.metrics?.summary.counts.total).toBe(5);
    expect(page.metrics?.summary.counts.s5xx).toBe(1);

    // Explicit source: 'nginx' reads nginx lines even for routes behind switch, and keeps nullable quantiles when combined-only.
    const docsNginxOnly = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({
        source: 'nginx',
        project: 'docs',
        includeMetrics: true,
      }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(docsNginxOnly.events).toHaveLength(1);
    expect(docsNginxOnly.metrics?.summary.latencyMs).toEqual({
      p50: null,
      p75: null,
      p95: null,
    });

    // Foreign project filter returns 0 events cleanly (idle).
    const foreign = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({ project: 'nonexistent-project' }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(foreign.status).toBe('idle');
    expect(foreign.events).toEqual([]);

    // StatusClass + method filter.
    const only5xx = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({ statusClass: '5xx', method: 'post' }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(only5xx.events).toHaveLength(1);
    expect(only5xx.events[0]?.status).toBe(502);

    // Tight maxBytes trims without skipping the remaining switch event in nextCursor.
    const smallBudget = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({
        source: 'switch',
        cursor:
          encodeRouteLogsCursor({ switchPos: { epoch: currentEpoch, seq: 0 } }) ??
          undefined,
        maxBytes: 260,
      }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(smallBudget.truncated).toBe(true);
    expect(smallBudget.events).toHaveLength(1);
    expect(smallBudget.events[0]?.status).toBe(200);
    const resumed = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({
        source: 'switch',
        cursor: smallBudget.nextCursor ?? undefined,
      }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(resumed.events).toHaveLength(1);
    expect(resumed.events[0]?.status).toBe(502);

    // Switch restart/handover epoch change emits explicit `gap` (`switch-restarted`).
    currentEpoch = 'epoch22222222222';
    const restarted = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({
        source: 'switch',
        cursor: page.nextCursor ?? undefined,
      }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(restarted.status).toBe('gap');
    expect(restarted.gap?.reason).toBe('switch-restarted');

    // Ring eviction without epoch change emits `ring-evicted`.
    switchGap = true;
    const evicted = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({
        source: 'switch',
        cursor:
          encodeRouteLogsCursor({ switchPos: { epoch: currentEpoch, seq: 1 } }) ??
          undefined,
      }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(evicted.status).toBe('gap');
    expect(evicted.gap?.reason).toBe('ring-evicted');
  });

  test('resident processor, readRouteLogs client, ignoredFields tolerance, and node-snapshot/v1 trafficSwitch.l7 work end-to-end', async () => {
    const root = await tempRoot('devkit-route-logs-resident-');
    const fixture = await createRouteCatalogFixture(root);

    const switchClient = {
      status: async () =>
        makeSwitchStatus([{ name: 'shop-primary-web', hosts: ['shop.example.com'] }]),
      requests: async (): Promise<TrafficSwitchRequestsResponse> => ({
        schema: 'traffic-switch-requests/v1',
        epoch: '0123456789abcdef',
        earliestSeq: 1,
        latestSeq: 1,
        gap: false,
        truncated: false,
        events: [
          {
            seq: 1,
            time: '2026-12-19T11:59:50.000Z',
            service: 'shop-primary-web',
            host: 'shop.example.com',
            method: 'GET',
            path: '/health',
            status: 200,
            durationMs: 3.5,
          },
        ],
      }),
      metrics: async () => makeSwitchMetrics('shop-primary-web'),
    };

    const handlers: ResidentNodeReadHandlers = {
      snapshot: async () => ({}),
      failures: async () => ({ events: [] }),
      targets: async () => ({
        schema: 'node-targets-read/v1',
        revision: 0,
        deployments: [],
      }),
      observations: async () => ({ observations: [] }),
      plane: async () => ({}),
      ports: async () => ({}),
      routes: async () => ({}),
      databases: async () => ({}),
      receipt: async () => ({}),
      log: async () => ({}),
      nodeRouteLogs: (input, options) =>
        readNodeRouteLogs(input, {
          stateRoot: fixture.stateRoot,
          profile: fixture.profile,
          switchClient,
          readEffectiveNginx: async () => null,
          now: () => new Date(NOW_ISO),
          signal: options?.signal,
        }),
    };

    const processor = createResidentNodeReadProcessor({ handlers });
    const client = createNodeReadOnlyClient({
      delivery: async (request) => processor('observer', request),
    });

    const outcome = await readRouteLogs(client, {
      includeMetrics: true,
      windowMinutes: 15,
    });
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(outcome.data.status).toBe('events');
    expect(outcome.data.events[0]?.projectId).toBe('shop');
    expect(outcome.data.metrics?.source).toBe('switch');
    expect(outcome.data.metrics?.routes[0]?.projectId).toBe('shop');

    // Forward-evolution: unknown future request fields are stripped and echoed in ignoredFields.
    const withExtra = await processor('observer', {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: NODE_ROUTE_LOGS_READ,
      futureFilterFlag: 'v2',
    });
    expect(withExtra.status).toBe('ok');
    if (withExtra.status === 'ok' && withExtra.operation === NODE_ROUTE_LOGS_READ) {
      expect(withExtra.result.ignoredFields).toEqual(['futureFilterFlag']);
    }

    // Snapshot `trafficSwitch.l7` projects switch metrics and keeps revision stable when only capturedAt changes.
    let capturedAt = '2026-12-19T12:00:00.000Z';
    const switchReport: TrafficSwitchNodeReport = {
      schema: 'traffic-switch-node/v1',
      declared: true,
      installed: true,
      devkitVersion: '0.320.0',
      binaryVersion: '0.320.0',
      socketActive: true,
      restarts: 0,
      serviceState: 'active',
      answer: {
        status: 'answering',
        switch: makeSwitchStatus([
          { name: 'shop-primary-web', hosts: ['shop.example.com'] },
        ]),
      },
      routes: {
        status: 'observed',
        items: [
          {
            identity: {
              schemaVersion: 1,
              projectId: 'shop',
              deploymentId: 'primary',
              environment: 'production',
            },
            route: 'web',
            targetId: 'api',
            service: 'shop-primary-web',
            canonical: '127.0.0.1:3100',
            standby: '127.0.0.1:3101',
            target: '127.0.0.1:3100',
            slot: 'canonical',
            state: 'running',
            draining: [],
          },
        ],
      },
      services: [],
      findings: [],
    };

    const snap1 = await assembleNodeSnapshot(
      { sections: ['node', 'trafficSwitch'] },
      {
        stateRoot: fixture.stateRoot,
        devkitVersion: '0.320.0',
        now: () => new Date(capturedAt),
        readHostAppsSnapshot: async () => {
          throw new Error('should not be called when apps section is not requested');
        },
        readTrafficSwitch: async () => switchReport,
        readTrafficSwitchMetrics: async () =>
          makeSwitchMetrics('shop-primary-web', capturedAt),
      },
    );
    const ts1 = snap1.sections.trafficSwitch;
    expect(ts1?.status).toBe('ok');
    if (ts1?.status !== 'ok') return;
    expect(ts1.data.l7?.summary.counts.total).toBe(4);
    expect(ts1.data.l7?.routes[0]?.projectId).toBe('shop');
    expect(ts1.data.l7?.routes[0]?.routeId).toBe('web');
    expect(ts1.data.l7?.routes[0]?.host).toBe('shop.example.com');

    const nodeSec = snap1.sections.node;
    expect(nodeSec?.status).toBe('ok');
    if (nodeSec?.status === 'ok') {
      expect(nodeSec.data.capabilities).toContainEqual({
        id: 'node-route-logs-read',
        version: 1,
      });
    }

    // Second snapshot with only capturedAt ticking returns `unchanged` for trafficSwitch!
    capturedAt = '2026-12-19T12:00:05.000Z';
    const snap2 = await assembleNodeSnapshot(
      { sections: ['trafficSwitch'], known: { trafficSwitch: ts1.revision } },
      {
        stateRoot: fixture.stateRoot,
        devkitVersion: '0.320.0',
        now: () => new Date(capturedAt),
        readHostAppsSnapshot: async () => {
          throw new Error('should not be called');
        },
        readTrafficSwitch: async () => switchReport,
        readTrafficSwitchMetrics: async () =>
          makeSwitchMetrics('shop-primary-web', capturedAt),
      },
    );
    expect(snap2.sections.trafficSwitch?.status).toBe('unchanged');

    // When a switch service declares no hosts, l7.routes[].host stays null (never leaks routeId 'web').
    const hostlessReport: TrafficSwitchNodeReport = {
      ...switchReport,
      answer: {
        status: 'answering',
        switch: makeSwitchStatus([{ name: 'shop-primary-web', hosts: [] }]),
      },
    };
    const hostlessSnap = await assembleNodeSnapshot(
      { sections: ['trafficSwitch'] },
      {
        stateRoot: fixture.stateRoot,
        devkitVersion: '0.320.0',
        now: () => new Date(capturedAt),
        readHostAppsSnapshot: async () => {
          throw new Error('should not be called');
        },
        readTrafficSwitch: async () => hostlessReport,
        readTrafficSwitchMetrics: async () =>
          makeSwitchMetrics('shop-primary-web', capturedAt),
      },
    );
    expect(hostlessSnap.sections.trafficSwitch?.status).toBe('ok');
    if (hostlessSnap.sections.trafficSwitch?.status === 'ok') {
      expect(hostlessSnap.sections.trafficSwitch.data.l7?.routes[0]?.host).toBeNull();
    }

    // When report.routes.items is empty, trafficSwitch.l7 falls back to catalog/route registry attribution by host+pathPrefix.
    const emptyRoutesReport: TrafficSwitchNodeReport = {
      ...switchReport,
      routes: { status: 'observed', items: [] },
    };
    const fallbackSnap = await assembleNodeSnapshot(
      { sections: ['trafficSwitch'] },
      {
        stateRoot: fixture.stateRoot,
        devkitVersion: '0.320.0',
        now: () => new Date(capturedAt),
        readHostAppsSnapshot: async () => {
          throw new Error('should not be called');
        },
        readTrafficSwitch: async () => emptyRoutesReport,
        readTrafficSwitchMetrics: async () =>
          makeSwitchMetrics('shop-primary-web', capturedAt),
      },
    );
    expect(fallbackSnap.sections.trafficSwitch?.status).toBe('ok');
    if (fallbackSnap.sections.trafficSwitch?.status === 'ok') {
      expect(fallbackSnap.sections.trafficSwitch.data.l7?.routes[0]?.projectId).toBe(
        'shop',
      );
      expect(fallbackSnap.sections.trafficSwitch.data.l7?.routes[0]?.routeId).toBe('web');
      expect(fallbackSnap.sections.trafficSwitch.data.l7?.routes[0]?.host).toBe(
        'shop.example.com',
      );
    }
  });

  test('validator regressions: real Unix socket detection, nginx lossless pagination/rotation, mixed cursor metrics, effectiveNginxText non-root/shared, domainPolicies, and multi-prefix switch attribution', async () => {
    const root = await tempRoot.shortRoot('rl-reg-');
    const fixture = await createRouteCatalogFixture(root, { withLogging: true });

    // 1. Real Unix domain socket: lstatOrNull().isSocket() succeeds and readNodeRouteLogs talks over real UDS
    const socketPath = path.join(root, 'control.sock');
    const policyFile = path.join(root, 'policy.json');
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/v1/status')) {
        res.end(
          JSON.stringify(
            makeSwitchStatus([{ name: 'shop-primary-web', hosts: ['shop.example.com'] }]),
          ),
        );
        return;
      }
      if (req.url?.startsWith('/v1/metrics')) {
        res.end(JSON.stringify(makeSwitchMetrics('shop-primary-web')));
        return;
      }
      if (req.url?.startsWith('/v1/requests')) {
        const payload: TrafficSwitchRequestsResponse = {
          schema: 'traffic-switch-requests/v1',
          epoch: 'uds-epoch-0001',
          earliestSeq: 1,
          latestSeq: 1,
          gap: false,
          truncated: false,
          events: [
            {
              seq: 1,
              time: '2026-12-19T11:59:45.000Z',
              service: 'shop-primary-web',
              host: 'shop.example.com',
              method: 'GET',
              path: '/uds-check',
              status: 200,
              durationMs: 2.1,
            },
          ],
        };
        res.end(JSON.stringify(payload));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      expect((await lstatOrNull(socketPath))?.isSocket()).toBe(true);
      const udsPage = await readNodeRouteLogs(
        NodeRouteLogsReadInputSchema.parse({ source: 'switch', includeMetrics: true }),
        {
          stateRoot: fixture.stateRoot,
          profile: fixture.profile,
          switchLayout: {
            ...trafficSwitchNodeLayout(),
            controlSocket: socketPath,
            policyFile,
          },
          readEffectiveNginx: async () => null,
          now: () => new Date(NOW_ISO),
        },
      );
      expect(udsPage.status).toBe('events');
      expect(udsPage.sources).toEqual(['switch']);
      expect(udsPage.events[0]?.path).toBe('/uds-check');
      expect(udsPage.metrics?.summary.counts.total).toBe(4);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 2. Nginx multi-page limit & maxBytes pagination loses 0 lines; >maxBytes same inode paginates with hasMore=true, rotated=false; rotated mid-file drops partial first line
    const bigLog = path.join(root, 'paginate.log');
    const fiveLines = Array.from(
      { length: 5 },
      (_, i) =>
        `${JSON.stringify({
          time_iso8601: `2026-12-19T11:59:0${i + 1}Z`,
          host: 'docs.example.com',
          method: 'GET',
          request_uri: `/page-${i + 1}`,
          status: 200,
          request_time: 0.01,
        })}\n`,
    );
    if (!fixture.docsAccessFile) throw new Error('expected docs access file');
    await mkdir(path.dirname(fixture.docsAccessFile), { recursive: true });
    await writeFile(fixture.docsAccessFile, fiveLines.join(''));

    // Start from cursor at offset 0 and paginate 2 lines at a time -> must collect all 5 lines!
    const initRead = await readNginxAccessLogFile({ file: fixture.docsAccessFile });
    expect(initRead.status).toBe('ok');
    if (initRead.status !== 'ok') return;
    const docsIndex = await buildNodeRouteAttributionIndex({
      stateRoot: fixture.stateRoot,
      profile: fixture.profile,
    });
    const docsKey = docsIndex.nginxSources.find(
      (s) => s.file === fixture.docsAccessFile,
    )?.key;
    expect(docsKey).toBeDefined();
    let cur = encodeRouteLogsCursor({
      nginxPos: { [docsKey ?? '']: { inode: initRead.inode, offset: 0 } },
    });
    const collectedPaths: string[] = [];
    for (let pageNo = 0; pageNo < 4; pageNo += 1) {
      const p = await readNodeRouteLogs(
        NodeRouteLogsReadInputSchema.parse({
          source: 'nginx',
          limit: 2,
          cursor: cur ?? undefined,
        }),
        {
          stateRoot: fixture.stateRoot,
          profile: fixture.profile,
          switchClient: null,
          readEffectiveNginx: async () => null,
          now: () => new Date(NOW_ISO),
        },
      );
      collectedPaths.push(...p.events.map((e) => e.path));
      cur = p.nextCursor;
      if (!p.truncated) break;
    }
    expect(collectedPaths).toEqual([
      '/page-1',
      '/page-2',
      '/page-3',
      '/page-4',
      '/page-5',
    ]);

    // >maxBytes growth on same inode sets hasMore=true, rotated=false and delivers every line across chunks
    const manyLines = Array.from(
      { length: 40 },
      (_, i) => `chunk-line-${String(i).padStart(2, '0')}-${'x'.repeat(50)}\n`,
    );
    await writeFile(bigLog, manyLines.join(''));
    const statRead = await readNginxAccessLogFile({ file: bigLog, maxBytes: 1024 });
    expect(statRead.status).toBe('ok');
    if (statRead.status !== 'ok') return;
    let offset = 0;
    const seenChunkLines: string[] = [];
    for (let step = 0; step < 10; step += 1) {
      const chunkRead = await readNginxAccessLogFile({
        file: bigLog,
        previous: { inode: statRead.inode, offset },
        maxBytes: 1024,
      });
      expect(chunkRead.status).toBe('ok');
      if (chunkRead.status !== 'ok') break;
      expect(chunkRead.rotated).toBe(false);
      seenChunkLines.push(...chunkRead.lines.map((l) => l.text));
      offset = chunkRead.nextOffset;
      if (!chunkRead.hasMore) break;
    }
    expect(seenChunkLines).toHaveLength(40);
    expect(seenChunkLines[0]).toStartWith('chunk-line-00-');
    expect(seenChunkLines[39]).toStartWith('chunk-line-39-');

    // Rotation into a file > maxBytes drops partial leading fragment cleanly (every line starts with 'chunk-line-')
    const rotatedBig = await readNginxAccessLogFile({
      file: bigLog,
      previous: { inode: '0:0', offset: 999_999 },
      maxBytes: 1024,
    });
    expect(rotatedBig.status).toBe('ok');
    if (rotatedBig.status === 'ok') {
      expect(rotatedBig.rotated).toBe(true);
      expect(rotatedBig.lines.length).toBeGreaterThan(0);
      expect(rotatedBig.lines.every((l) => l.text.startsWith('chunk-line-'))).toBe(true);
    }

    // 3. includeMetrics=true with incremental cursor on mixed switch+nginx keeps full sliding window (NOT 0-event delta)
    const idleSwitchClient = {
      status: async () =>
        makeSwitchStatus([{ name: 'shop-primary-web', hosts: ['shop.example.com'] }]),
      requests: async (): Promise<TrafficSwitchRequestsResponse> => ({
        schema: 'traffic-switch-requests/v1',
        epoch: 'epoch-idle',
        earliestSeq: 1,
        latestSeq: 10,
        gap: false,
        truncated: false,
        events: [],
      }),
      metrics: async () => makeSwitchMetrics('shop-primary-web'),
    };
    const idleCursor = encodeRouteLogsCursor({
      switchPos: { epoch: 'epoch-idle', seq: 10 },
      nginxPos: {
        [docsKey ?? '']: { inode: initRead.inode, offset: initRead.nextOffset },
      },
    });
    const idleMixed = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({
        source: 'all',
        cursor: idleCursor ?? undefined,
        includeMetrics: true,
        windowMinutes: 15,
      }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient: idleSwitchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(idleMixed.status).toBe('idle');
    expect(idleMixed.events).toEqual([]);
    expect(idleMixed.metrics?.source).toBe('mixed');
    // 4 from Go switch sliding metrics + 5 trailing docs nginx lines = 9!
    expect(idleMixed.metrics?.summary.counts.total).toBe(9);

    // Project filter on switch + cursor narrows Go metrics cleanly without falling back to empty cursor delta
    const filteredSwitchMetrics = await readNodeRouteLogs(
      NodeRouteLogsReadInputSchema.parse({
        source: 'switch',
        project: 'shop',
        cursor: idleCursor ?? undefined,
        includeMetrics: true,
      }),
      {
        stateRoot: fixture.stateRoot,
        profile: fixture.profile,
        switchClient: idleSwitchClient,
        readEffectiveNginx: async () => null,
        now: () => new Date(NOW_ISO),
      },
    );
    expect(filteredSwitchMetrics.metrics?.source).toBe('switch');
    expect(filteredSwitchMetrics.metrics?.summary.counts.total).toBe(4);
    expect(filteredSwitchMetrics.metrics?.routes).toHaveLength(1);

    // 4. effectiveNginxText non-root /api route & shared access log safety + multi-prefix switch attribution + domainPolicies
    const multiStateRoot = path.join(root, 'multi-state');
    const sharedLogFile = path.join(root, 'shared-access.log');
    const apiLogFile = path.join(root, 'api-access.log');
    await mkdir(multiStateRoot, { recursive: true });
    await writeFile(
      path.join(multiStateRoot, 'catalog.json'),
      JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [
            {
              identity: {
                schemaVersion: 1,
                projectId: 'portal',
                deploymentId: 'web',
                environment: 'production',
              },
              repositoryId: 'example/portal',
              releaseSha: SAMPLE_SHA,
              runtimeRoot: path.join(root, 'srv', 'portal-web'),
              targets: [
                {
                  id: 'web',
                  kind: 'systemd',
                  unit: 'portal-web.service',
                  lifecycle: 'continuous',
                  criticality: 'critical',
                  probes: [],
                  resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                  operator: { app: 'portal', process: 'web', log: { kind: 'journal' } },
                },
              ],
              routes: [
                {
                  id: 'root-web',
                  targetId: 'web',
                  exposure: 'public',
                  domains: ['portal.example.com'],
                  listeners: [{ port: 443, tls: true }],
                  upstream: 'http://127.0.0.1:4100',
                  pathPrefix: '/',
                },
              ],
              releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
              ownedSystemdTargets: [],
              registeredAt: NOW_ISO,
            },
            {
              identity: {
                schemaVersion: 1,
                projectId: 'portal-api',
                deploymentId: 'api',
                environment: 'production',
              },
              repositoryId: 'example/portal-api',
              releaseSha: SAMPLE_SHA,
              runtimeRoot: path.join(root, 'srv', 'portal-api'),
              targets: [
                {
                  id: 'api',
                  kind: 'systemd',
                  unit: 'portal-api.service',
                  lifecycle: 'continuous',
                  criticality: 'critical',
                  probes: [],
                  resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                  operator: {
                    app: 'portal-api',
                    process: 'api',
                    log: { kind: 'journal' },
                  },
                },
              ],
              routes: [
                {
                  id: 'api-v1',
                  targetId: 'api',
                  exposure: 'public',
                  domains: ['portal.example.com'],
                  listeners: [{ port: 443, tls: true }],
                  upstream: 'http://127.0.0.1:4101',
                  pathPrefix: '/api',
                },
              ],
              releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
              ownedSystemdTargets: [],
              registeredAt: NOW_ISO,
            },
            {
              identity: {
                schemaVersion: 1,
                projectId: 'only-api',
                deploymentId: 'main',
                environment: 'production',
              },
              repositoryId: 'example/only-api',
              releaseSha: SAMPLE_SHA,
              runtimeRoot: path.join(root, 'srv', 'only-api'),
              targets: [
                {
                  id: 'api',
                  kind: 'systemd',
                  unit: 'only-api.service',
                  lifecycle: 'continuous',
                  criticality: 'critical',
                  probes: [],
                  resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                  operator: { app: 'only-api', process: 'api', log: { kind: 'journal' } },
                },
              ],
              routes: [
                {
                  id: 'subpath',
                  targetId: 'api',
                  exposure: 'public',
                  domains: ['sub.example.com'],
                  listeners: [{ port: 443, tls: true }],
                  upstream: 'http://127.0.0.1:4102',
                  pathPrefix: '/api',
                },
              ],
              releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
              ownedSystemdTargets: [],
              registeredAt: NOW_ISO,
            },
          ],
        }),
      ),
    );

    const effectiveNginx = [
      `server { server_name sub.example.com; access_log ${apiLogFile} combined; }`,
      `server { server_name portal.example.com; access_log ${sharedLogFile} combined; }`,
      `server { server_name foreign.example.com; access_log ${sharedLogFile} combined; }`,
    ].join('\n');
    const switchServiceRoutes = new Map<
      string,
      { readonly hosts: readonly string[]; readonly pathPrefix: string }
    >([
      ['portal-root', { hosts: ['portal.example.com'], pathPrefix: '/' }],
      ['portal-api-svc', { hosts: ['portal.example.com'], pathPrefix: '/api' }],
    ]);
    const multiIndex = await buildNodeRouteAttributionIndex({
      stateRoot: multiStateRoot,
      profile: null,
      effectiveNginxText: effectiveNginx,
      switchServiceRoutes,
    });
    // Non-root /api route gets discovered & single-owned cleanly
    const apiSrc = multiIndex.nginxSources.find((s) => s.file === apiLogFile);
    expect(apiSrc?.attribution?.projectId).toBe('only-api');
    expect(apiSrc?.primaryDomain).toBe('sub.example.com');
    // Shared log with an unattributed foreign server keeps attribution=null & primaryDomain=''
    const sharedSrc = multiIndex.nginxSources.find((s) => s.file === sharedLogFile);
    expect(sharedSrc?.attribution).toBeNull();
    expect(sharedSrc?.primaryDomain).toBe('');
    // Multi-prefix switch services on the same host attribute distinctly via pathPrefix!
    const multiProjected = projectTrafficSwitchMetricsToL7(
      {
        ...makeSwitchMetrics('portal-api-svc'),
        services: [
          {
            service: 'portal-root',
            counts: { total: 2, s2xx: 2, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 },
            rps: 0.0022,
            errorRate: 0,
            latencyMs: { p50: 5, p75: 6, p95: 7 },
          },
          {
            service: 'portal-api-svc',
            counts: { total: 2, s2xx: 1, s3xx: 0, s4xx: 0, s5xx: 1, other: 0 },
            rps: 0.0022,
            errorRate: 0.5,
            latencyMs: { p50: 15, p75: 16, p95: 17 },
          },
        ],
      },
      multiIndex,
      switchServiceRoutes,
    );
    expect(multiProjected.routes.map((r) => `${r.service}->${r.projectId}`)).toEqual([
      'portal-root->portal',
      'portal-api-svc->portal-api',
    ]);

    // domainPolicies routeLoggingIdentity override resolves domain-<digest> access log file
    const customProfile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      nodeId: 'node-alpha',
      environment: 'production',
      mode: 'systemd',
      stateRoot: fixture.stateRoot,
      routes: {
        logging: fixture.loggingOwner,
        domainPolicies: [
          {
            identity: {
              schemaVersion: 1,
              projectId: 'shop',
              deploymentId: 'primary',
              environment: 'production',
            },
            domains: ['shop.example.com'],
          },
        ],
        exposureAddresses: { localhost: '127.0.0.1' },
      },
    });
    const customIndex = await buildNodeRouteAttributionIndex({
      stateRoot: fixture.stateRoot,
      profile: customProfile,
    });
    const expectedCustomShopFile = fixture.loggingOwner
      ? routeLogSources({
          identity: {
            schemaVersion: 1,
            projectId: 'shop',
            deploymentId: 'primary',
            environment: 'production',
          },
          routeId: deploymentRouteGroupId(['shop.example.com']),
          policy: {
            owner: 'node-owned',
            ordinary: { errorLevel: 'warn' },
            security: 'node-owned',
          },
          ownership: fixture.loggingOwner,
        }).find((s) => s.scope === 'project' && s.kind === 'access')?.file
      : undefined;
    expect(expectedCustomShopFile).toBeDefined();
    expect(expectedCustomShopFile).not.toBe(fixture.shopAccessFile);
    expect(
      customIndex.nginxSources.some((src) => src.file === expectedCustomShopFile),
    ).toBe(true);
  });
});

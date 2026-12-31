import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  CompatibleDeploymentInstallResultSchema,
  CompatibleDevStandNextCachePlanSchema,
  CompatibleDevStandNextCacheReceiptSchema,
  CompatibleLocalCheckCachePlanSchema,
  CompatibleLocalCheckCacheReceiptSchema,
  CompatibleNodeMemoryPauseSnapshotSchema,
} from '../src/contract/compatible-cli-contracts.ts';
import {
  checkReaderSchemaEvolution,
  validateAgainstReaderJsonDocument,
} from '../src/contract/node-contract-evolution.ts';
import {
  closedEnum,
  contractObject,
  freezeReaderJsonDocument,
  isUnknownEnumValue,
  openEnum,
  type ReaderJsonDocument,
} from '../src/contract/node-contract-shape.ts';
import {
  NodeEventPageContract,
  NodeEventPageSchema,
  NodeEventPageWriterSchema,
} from '../src/node/events/contract.ts';
import { formatNodeEventCursor } from '../src/node/events/cursor.ts';
import {
  NodeTargetLogPageContract,
  NodeTargetLogPageSchema,
  NodeTargetLogPageWriterSchema,
} from '../src/node/logs/contract.ts';
import { encodeTargetLogCursor } from '../src/node/logs/target-log-cursor.ts';
import {
  NodeRouteLogsPageContract,
  NodeRouteLogsPageSchema,
  NodeRouteLogsPageWriterSchema,
} from '../src/node/route-logs/contract.ts';
import { encodeRouteLogsCursor } from '../src/node/route-logs/cursor.ts';
import {
  NODE_SNAPSHOT_SECTION_CONTRACTS,
  NodeSnapshotContract,
  NodeSnapshotSchema,
  type NodeSnapshotSectionName,
  NodeSnapshotWriterSchema,
} from '../src/node/snapshot/contract.ts';
import type {
  AppsSectionDataWriter,
  MemorySectionDataWriter,
  NodeSectionDataWriter,
  ReleasesSectionDataWriter,
  RunsSectionDataWriter,
} from '../src/node/snapshot/section-contracts.ts';
import type {
  GateSectionDataWriter,
  ScheduledSectionDataWriter,
  StandsSectionDataWriter,
  TrafficSwitchSectionDataWriter,
  UnitsSectionDataWriter,
} from '../src/node/snapshot/section-contracts-extra.ts';

import {
  NodeReleaseHistoryPageContract,
  NodeReleaseHistoryPageSchema,
  type NodeReleaseHistoryPageWriter,
  NodeReleaseHistoryPageWriterSchema,
} from '../src/release-history/contract.ts';

const CONTRACTS_DIR = path.resolve(import.meta.dir, '../../../../contracts/node');
const SAMPLE_SHA = 'a'.repeat(40);
const SAMPLE_DIGEST = 'b'.repeat(64);
const SAMPLE_EPOCH = '0123456789abcdef';
const SAMPLE_NOW = '2026-12-09T10:00:00.000Z';

const ReaderJsonDocumentParser: z.ZodType<ReaderJsonDocument> = z.lazy(() =>
  z.object({
    $schema: z.string().optional(),
    title: z.string().optional(),
    type: z.union([z.string(), z.array(z.string())]).optional(),
    const: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    enum: z.array(z.string()).optional(),
    'x-devkit-open-enum': z.array(z.string()).optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    pattern: z.string().optional(),
    properties: z.record(z.string(), ReaderJsonDocumentParser).optional(),
    required: z.array(z.string()).optional(),
    additionalProperties: z.union([z.boolean(), ReaderJsonDocumentParser]).optional(),
    items: ReaderJsonDocumentParser.optional(),
    anyOf: z.array(ReaderJsonDocumentParser).optional(),
  }),
);

async function loadFrozenSchema(filename: string): Promise<ReaderJsonDocument> {
  const raw = await readFile(path.join(CONTRACTS_DIR, filename), 'utf8');
  return ReaderJsonDocumentParser.parse(JSON.parse(raw));
}

interface SampleSectionPayloads {
  node: NodeSectionDataWriter;
  apps: AppsSectionDataWriter;
  releases: ReleasesSectionDataWriter;
  runs: RunsSectionDataWriter;
  memory: MemorySectionDataWriter;
  gate: GateSectionDataWriter;
  stands: StandsSectionDataWriter;
  trafficSwitch: TrafficSwitchSectionDataWriter;
  scheduled: ScheduledSectionDataWriter;
  units: UnitsSectionDataWriter;
}

const releasesPage = (): NodeReleaseHistoryPageWriter =>
  NodeReleaseHistoryPageWriterSchema.parse({
    schema: 'release-history/v1',
    releases: [
      {
        id: '0b79d089-178c-46dd-b310-a8241ac19bed',
        kind: 'publication',
        identity: {
          schemaVersion: 1,
          kind: 'publication',
          projectId: 'kit',
          registry: 'npm',
          packageName: 'kit',
        },
        version: '1.4.0',
        tag: 'v1.4.0',
        sha: SAMPLE_SHA,
        previousSha: null,
        command: null,
        attemptNumber: null,
        outcome: 'failed',
        stage: 'npm',
        reason: 'no token',
        actor: { kind: 'human', name: 'Release Owner' },
        startedAt: SAMPLE_NOW,
        updatedAt: SAMPLE_NOW,
        finishedAt: SAMPLE_NOW,
        durationMs: 5,
        stages: [{ name: 'npm', state: 'failed', durationMs: 5 }],
        availability: { status: 'measured', interruptionMs: 0 },
        timing: {
          scope: 'full-pipeline',
          gateMs: 1,
          buildMs: null,
          publishMs: 5,
          deployMs: null,
          totalMs: 6,
        },
        migrations: { status: 'none', count: 0, names: [], reason: null },
        recovery: { state: 'not-needed', reasons: [] },
        commitSubject: 'feat: one',
        node: null,
        transferred: { from: 'the old keeper', at: SAMPLE_NOW },
        summary: null,
        purpose: null,
        contents: [{ unit: 'kit', version: '1.4.0', summary: null, notes: '- one' }],
        workItems: [{ repositoryId: 'owner/kit', workItemId: 'one' }],
      },
    ],
    total: 1,
    nextCursor: null,
    mark: 'rhm1_bWFyaw',
    continued: true,
    completeSince: SAMPLE_NOW,
    oldestAt: SAMPLE_NOW,
  });

function sampleSections() {
  const cursor = formatNodeEventCursor(SAMPLE_EPOCH, 12);
  const logCursor = encodeTargetLogCursor('s=abc;i=1', {
    unit: 'shop-api.service',
    namespace: null,
  });
  const sectionPayloads: SampleSectionPayloads = {
    node: {
      nodeId: 'node-alpha',
      environment: 'production',
      hostname: 'node-alpha.example.internal',
      bootId: 'boot-1',
      bootedAt: SAMPLE_NOW,
      devkitVersion: '0.320.0',
      platform: 'linux',
      arch: 'x64',
      supervisor: 'systemd',
      capabilities: [{ id: 'node-snapshot-read', version: 1 }],
      limits: { maxConcurrentReads: 8, maxWaitingReads: 4, maxSnapshotBytes: 2_097_152 },
      runtimes: [{ kind: 'bun', version: '1.4.5', executable: '/usr/local/bin/bun' }],
      observedAt: SAMPLE_NOW,
    },
    apps: {
      items: [
        {
          deployment: {
            schemaVersion: 1,
            projectId: 'shop',
            deploymentId: 'primary',
            environment: 'production',
          },
          role: 'api',
          selector: 'shop/primary/production:api',
          alias: 'shop-api',
          unit: 'shop-api.service',
          source: 'release',
          management: 'release',
          presentation: {
            icon: 'lucide:box',
            asset: {
              status: 'available',
              sha256: SAMPLE_DIGEST,
              bytes: 1024,
              mediaType: 'image/png',
            },
          },
          productRelease: '1.2.0',
          releaseSha: SAMPLE_SHA,
          repositoryId: 'example/shop',
          state: 'running',
          condition: 'serving',
          incident: 'none',
          restarts: 0,
          nextRestartDelayMs: null,
          invocationId: '0'.repeat(32),
          activeEnteredAt: SAMPLE_NOW,
          mainPid: 4242,
          workingDirectory: '/srv/shop/current',
          runtime: { interpreter: 'bun', version: '1.4.5' },
          metrics: {
            cpuUsageNSec: '123450000',
            memoryCurrentBytes: 64_000_000,
            memoryPeakBytes: 96_000_000,
            memoryLimitBytes: 512_000_000,
            tasksCurrent: 8,
            tasksMax: 128,
            ioReadBytes: null,
            ioWriteBytes: null,
            metricEvidence: {
              cpuUsageNSec: { status: 'available', reason: 'systemd-cgroup' },
              memoryCurrentBytes: { status: 'available', reason: 'systemd-cgroup' },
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
          ports: [{ role: 'api', port: 3100, standbyPort: 3101, protocol: 'tcp' }],
          routes: [
            {
              domain: 'shop.example.com',
              target: 'api',
              status: 'active',
              routeId: 'api',
              pathPrefix: '/',
              upstream: 'http://127.0.0.1:3100',
              switchStatus: 'bound',
              switchService: 'shop-primary-production-api',
              switchActiveTarget: '127.0.0.1:3100',
              switchHosts: ['shop.example.com'],
              switchDetail: null,
            },
          ],
          probe: {
            status: 'healthy',
            checkedAt: SAMPLE_NOW,
            kind: 'http',
            path: '/health',
            url: 'http://127.0.0.1:3100/health',
          },
          lastFailure: null,
          lastControl: null,
        },
      ],
    },
    releases: {
      deployments: [
        {
          identity: {
            schemaVersion: 1,
            projectId: 'shop',
            deploymentId: 'primary',
            environment: 'production',
          },
          repositoryId: 'example/shop',
          runtimeRoot: '/srv/shop',
          activeReleaseSha: SAMPLE_SHA,
          productRelease: '1.2.0',
          registeredAt: SAMPLE_NOW,
          targets: [
            {
              id: 'api',
              kind: 'systemd',
              unit: 'shop-api.service',
              lifecycle: 'continuous',
            },
          ],
          retained: [
            {
              releaseSha: SAMPLE_SHA,
              productRelease: '1.2.0',
              recordedAt: SAMPLE_NOW,
              active: true,
              manifestPresent: true,
            },
          ],
        },
      ],
      observation: { status: 'ok' },
      publications: [],
      databases: [],
    },
    runs: {
      limits: { maxConcurrentRuns: 1, maxMemoryMb: 9216 },
      active: [
        {
          id: 'run-1',
          label: 'shop-test',
          kind: 'test',
          requestedMemoryMb: 2048,
          pid: 5555,
          scopeUnit: 'stitchdevkit-run-1.scope',
          startedAt: SAMPLE_NOW,
          usage: {
            cpuUsageNSec: '9000000',
            memoryCurrentBytes: 128_000_000,
            metricEvidence: {
              cpuUsageNSec: { status: 'available', reason: 'systemd-cgroup' },
              memoryCurrentBytes: { status: 'available', reason: 'systemd-cgroup' },
            },
          },
          raised: null,
          shortPlace: false,
          resourcePlace: false,
          usualMs: null,
          outOfTurn: null,
        },
      ],
      queued: [],
    },
    memory: {
      envelope: {
        concurrentRuns: 1,
        memoryMb: 9216,
        hostTotalMb: 32_768,
        reservedMb: 9216,
        headroomMb: 23_552,
      },
      pauses: [
        {
          unit: 'shop-dev-web.service',
          standId: null,
          roleId: null,
          reason: 'run-headroom',
          pausedAt: SAMPLE_NOW,
          resumedAt: null,
          active: true,
          runId: null,
          pid: 5555,
          label: 'shop-test',
          project: 'shop',
          kind: 'test',
          expectedReturnAt: SAMPLE_NOW,
        },
      ],
      history: [],
      configured: { pause: ['shop-dev-web.service'], keep: [] },
      drift: [],
      pauseRuns: [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 5555,
          admissionId: null,
          label: 'shop-test',
          project: 'shop',
          kind: 'test',
          stands: [{ name: 'shop-dev-web.service', reason: 'frees memory for tests' }],
          pausedAt: SAMPLE_NOW,
          endedAt: SAMPLE_NOW,
          interrupted: false,
          outcome: 'started-externally',
          detail: null,
        },
      ],
    },
    gate: {
      indexPath: '/var/lib/stitchdevkit/apps/gate-index',
      entries: [
        {
          key: 'shop-full',
          projectId: 'shop',
          repositoryId: 'example/shop',
          gitSha: SAMPLE_SHA,
          gate: 'full',
          verdict: 'pass',
          recordedAt: SAMPLE_NOW,
          fresh: true,
          expiresAt: null,
          durationMs: 12_400,
        },
      ],
    },
    stands: {
      items: [
        {
          standId: 'shop-dev',
          projectId: 'shop',
          projectRoot: '/srv/dev/shop',
          repositoryId: 'example/shop',
          roleId: 'web',
          unit: 'shop-dev-web.service',
          kind: 'systemd',
          state: 'running',
          condition: 'serving',
          paused: false,
          pauseReason: null,
          pinned: false,
          pinExpiresAt: null,
          workingDirectory: '/srv/dev/shop',
          activeEnteredAt: SAMPLE_NOW,
          mainPid: 4300,
          startsAtBoot: true,
        },
      ],
      policyConfigured: true,
      autoParkEnabled: false,
      stands: [
        {
          standId: 'shop-dev',
          projectId: 'shop',
          lifecycle: 'pinned',
          since: SAMPLE_NOW,
          permanent: false,
          pin: {
            until: SAMPLE_NOW,
            reason: 'demo for the client',
            setBy: 'operator',
            setAt: SAMPLE_NOW,
          },
          reclaimableBytes: 1_048_576,
          lastFreedBytes: null,
        },
        {
          standId: 'worker-dev',
          projectId: 'worker',
          lifecycle: 'hot',
          since: null,
          permanent: false,
          pin: null,
          reclaimableBytes: null,
          lastFreedBytes: null,
        },
      ],
    },
    trafficSwitch: {
      declared: true,
      provider: 'nginx',
      status: 'ready',
      domains: [
        {
          domain: 'shop.example.com',
          activeBackend: '127.0.0.1:3100',
          standbyBackend: '127.0.0.1:3101',
          healthy: true,
        },
      ],
      detail: null,
      l7: null,
    },
    scheduled: {
      items: [
        {
          deployment: {
            schemaVersion: 1,
            projectId: 'shop',
            deploymentId: 'primary',
            environment: 'production',
          },
          role: 'cleanup',
          unit: 'shop-cleanup.service',
          timer: 'shop-cleanup.timer',
          schedule: 'daily',
          timerState: 'armed',
          condition: 'serving',
          nextRunAt: SAMPLE_NOW,
          lastRun: {
            startedAt: SAMPLE_NOW,
            finishedAt: SAMPLE_NOW,
            exitCode: 0,
            result: 'succeeded',
            durationMs: 500,
          },
        },
      ],
    },
    units: {
      items: [
        {
          unit: 'shop-api.service',
          kind: 'service',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          condition: 'serving',
          attribution: 'devkit-release',
          owner: 'shop/primary/production:api',
          description: 'Shop API',
        },
      ],
    },
  };

  const majors = { served: 1, supported: [1], retiring: [] };
  const snapshot = NodeSnapshotWriterSchema.parse({
    schema: 'node-snapshot/v1',
    nodeId: 'node-alpha',
    bootId: 'boot-1',
    observedAt: SAMPLE_NOW,
    revision: SAMPLE_DIGEST,
    eventCursor: cursor,
    sections: Object.fromEntries(
      Object.entries(sectionPayloads).map(([name, data]) => [
        name,
        {
          schema: `${name}/v1`,
          status: 'ok',
          revision: SAMPLE_DIGEST,
          observedAt: SAMPLE_NOW,
          majors,
          data,
        },
      ]),
    ),
  });

  const eventPage = NodeEventPageWriterSchema.parse({
    schema: 'node-event-page/v1',
    status: 'events',
    events: [
      {
        schema: 'node-event/v1',
        cursor,
        occurredAt: SAMPLE_NOW,
        section: 'apps',
        kind: 'app.failed',
        subject: { kind: 'app', id: 'shop/primary/production:api' },
        sectionRevision: SAMPLE_DIGEST,
        data: { exitCode: 'exited' },
        ref: {
          operation: 'host-app-failure-read',
          input: { target: 'shop/primary/production:api', after: null, limit: 20 },
        },
      },
    ],
    nextCursor: cursor,
    head: cursor,
    oldest: cursor,
  });

  const logPage = NodeTargetLogPageWriterSchema.parse({
    schema: 'node-target-log-page/v1',
    status: 'lines',
    unit: 'shop-api.service',
    namespace: null,
    lines: [
      {
        cursor: logCursor,
        at: SAMPLE_NOW,
        stream: 'stdout',
        priority: 6,
        pid: 4242,
        message: 'listening on 3100',
        truncated: false,
      },
    ],
    olderCursor: logCursor,
    newerCursor: logCursor,
    returnedBytes: 17,
    omittedBytes: 0,
  });

  const routeLogsCursor = encodeRouteLogsCursor({
    switchPos: { epoch: SAMPLE_EPOCH, seq: 12 },
  });
  const routeLogsPage = NodeRouteLogsPageWriterSchema.parse({
    schema: 'node-route-logs-page/v1',
    status: 'events',
    sources: ['switch'],
    events: [
      {
        time: SAMPLE_NOW,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
        routeId: 'web',
        service: 'shop-web',
        host: 'shop.example.com',
        method: 'GET',
        path: '/health',
        status: 200,
        durationMs: 4.2,
        source: 'switch',
        requestId: 'req-1',
      },
    ],
    nextCursor: routeLogsCursor,
    returnedBytes: 220,
    truncated: false,
    metrics: {
      windowSec: 900,
      capturedAt: SAMPLE_NOW,
      source: 'switch',
      summary: {
        counts: { total: 1, s2xx: 1, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 },
        rps: 0.0011,
        errorRate: 0,
        latencyMs: { p50: 4.2, p75: 4.2, p95: 4.2 },
      },
      buckets: [
        {
          start: SAMPLE_NOW,
          counts: { total: 1, s2xx: 1, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 },
          rps: 0.0167,
          latencyMs: { p50: 4.2, p75: 4.2, p95: 4.2 },
        },
      ],
      routes: [
        {
          projectId: 'shop',
          deploymentId: 'primary',
          routeId: 'web',
          service: 'shop-web',
          host: 'shop.example.com',
          counts: { total: 1, s2xx: 1, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 },
          rps: 0.0011,
          errorRate: 0,
          latencyMs: { p50: 4.2, p75: 4.2, p95: 4.2 },
        },
      ],
    },
  });

  return { sectionPayloads, snapshot, eventPage, logPage, routeLogsPage };
}

describe('node contract dual-projection evolution rules', () => {
  test('current writer payloads pass all frozen reader JSON Schemas and evolution checks', async () => {
    const { sectionPayloads, snapshot, eventPage, logPage, routeLogsPage } =
      sampleSections();
    const sectionNames: readonly NodeSnapshotSectionName[] = [
      'node',
      'apps',
      'releases',
      'runs',
      'memory',
      'gate',
      'stands',
      'trafficSwitch',
      'scheduled',
      'units',
    ];

    for (const name of sectionNames) {
      const contract = NODE_SNAPSHOT_SECTION_CONTRACTS[name];
      const frozen = await loadFrozenSchema(`${name}.v1.reader.json`);
      const currentSchema = freezeReaderJsonDocument(`${name}/v1`, contract);
      expect(checkReaderSchemaEvolution(frozen, currentSchema)).toEqual([]);

      const strictPayload = contract.writer.parse(sectionPayloads[name]);
      expect(validateAgainstReaderJsonDocument(frozen, strictPayload)).toEqual([]);
      expect(contract.reader.safeParse(strictPayload).success).toBe(true);
    }

    const frozenSnapshot = await loadFrozenSchema('node-snapshot.v1.reader.json');
    expect(
      checkReaderSchemaEvolution(
        frozenSnapshot,
        freezeReaderJsonDocument('node-snapshot/v1', NodeSnapshotContract),
      ),
    ).toEqual([]);
    expect(validateAgainstReaderJsonDocument(frozenSnapshot, snapshot)).toEqual([]);
    expect(NodeSnapshotSchema.safeParse(snapshot).success).toBe(true);

    const frozenEvents = await loadFrozenSchema('node-event-page.v1.reader.json');
    expect(
      checkReaderSchemaEvolution(
        frozenEvents,
        freezeReaderJsonDocument('node-event-page/v1', NodeEventPageContract),
      ),
    ).toEqual([]);
    expect(validateAgainstReaderJsonDocument(frozenEvents, eventPage)).toEqual([]);
    expect(NodeEventPageSchema.safeParse(eventPage).success).toBe(true);

    const frozenLogs = await loadFrozenSchema('node-target-log-page.v1.reader.json');
    expect(
      checkReaderSchemaEvolution(
        frozenLogs,
        freezeReaderJsonDocument('node-target-log-page/v1', NodeTargetLogPageContract),
      ),
    ).toEqual([]);
    expect(validateAgainstReaderJsonDocument(frozenLogs, logPage)).toEqual([]);
    expect(NodeTargetLogPageSchema.safeParse(logPage).success).toBe(true);

    const frozenRouteLogs = await loadFrozenSchema('node-route-logs-page.v1.reader.json');
    expect(
      checkReaderSchemaEvolution(
        frozenRouteLogs,
        freezeReaderJsonDocument('node-route-logs-page/v1', NodeRouteLogsPageContract),
      ),
    ).toEqual([]);
    expect(validateAgainstReaderJsonDocument(frozenRouteLogs, routeLogsPage)).toEqual([]);
    expect(NodeRouteLogsPageSchema.safeParse(routeLogsPage).success).toBe(true);

    const frozenReleases = await loadFrozenSchema('release-history.v1.reader.json');
    expect(
      checkReaderSchemaEvolution(
        frozenReleases,
        freezeReaderJsonDocument('release-history/v1', NodeReleaseHistoryPageContract),
      ),
    ).toEqual([]);
    expect(validateAgainstReaderJsonDocument(frozenReleases, releasesPage())).toEqual([]);
  });

  test('a page of releases from a later node is read: its outcomes, its actors and its fields are open', () => {
    const page = releasesPage();
    const [release] = page.releases;
    const later = NodeReleaseHistoryPageSchema.parse({
      ...page,
      tide: 'high',
      releases: [
        {
          ...release,
          outcome: 'handed-back',
          actor: { kind: 'robot', name: 'one' },
          stages: [{ name: 'npm', state: 'skipped', durationMs: null, why: 'none' }],
          recovery: { state: 'handed-over', reasons: ['a-later-reason'] },
        },
      ],
    });
    expect(later.releases).toMatchObject([
      {
        outcome: { value: 'unknown', raw: 'handed-back' },
        actor: { kind: 'unknown' },
        stages: [{ name: 'npm', state: { value: 'unknown', raw: 'skipped' } }],
        recovery: { state: { value: 'unknown', raw: 'handed-over' } },
      },
    ]);
    expect(
      NodeReleaseHistoryPageWriterSchema.safeParse({ ...page, tide: 1 }).success,
    ).toBe(false);
  });

  test('additive field and new openEnum value pass old reader, while removing a field or expanding closed condition fails', async () => {
    const { sectionPayloads, snapshot } = sampleSections();
    const frozenApps = await loadFrozenSchema('apps.v1.reader.json');
    const frozenSnapshot = await loadFrozenSchema('node-snapshot.v1.reader.json');

    /* 1) Additive field + future openEnum value succeeds on BOTH frozen JSON Schema and tolerant Zod reader. */
    const futureAppsPayload = {
      items: [
        {
          ...sectionPayloads.apps.items[0],
          state: 'draining-for-upgrade',
          condition: 'transitional',
          futureDiagnostics: { score: 99 },
        },
      ],
      futureTopLevelHint: 'ignored-by-older-reader',
    };
    expect(validateAgainstReaderJsonDocument(frozenApps, futureAppsPayload)).toEqual([]);
    const parsedFutureApps =
      NODE_SNAPSHOT_SECTION_CONTRACTS.apps.reader.parse(futureAppsPayload);
    const firstApp = parsedFutureApps.items[0];
    expect(firstApp).toBeDefined();
    expect(isUnknownEnumValue(firstApp?.state)).toBe(true);
    expect(firstApp?.state).toEqual({ value: 'unknown', raw: 'draining-for-upgrade' });
    expect(firstApp?.condition).toBe('transitional');

    /* Future snapshot section also tolerated by older reader. */
    const futureSnapshot = {
      ...snapshot,
      futureBanner: 'ok',
      sections: {
        ...snapshot.sections,
        futureTelemetry: {
          schema: 'futureTelemetry/v1',
          status: 'ok',
          revision: SAMPLE_DIGEST,
          observedAt: SAMPLE_NOW,
          data: { samples: 1 },
        },
      },
    };
    expect(validateAgainstReaderJsonDocument(frozenSnapshot, futureSnapshot)).toEqual([]);
    expect(NodeSnapshotSchema.safeParse(futureSnapshot).success).toBe(true);

    /* 2) Breaking change A: removing a required field fails both payload validation and schema evolution. */
    const firstItem = sectionPayloads.apps.items[0];
    if (!firstItem) throw new Error('expected sample app item');
    const { unit: _removedUnit, ...missingFieldItem } = firstItem;
    const missingFieldPayload = { items: [missingFieldItem] };
    expect(
      validateAgainstReaderJsonDocument(frozenApps, missingFieldPayload).length,
    ).toBeGreaterThan(0);
    expect(
      NODE_SNAPSHOT_SECTION_CONTRACTS.apps.reader.safeParse(missingFieldPayload).success,
    ).toBe(false);

    const itemsProp = frozenApps.properties?.items;
    const itemProps = itemsProp?.items?.properties ?? {};
    const { unit: _droppedProp, ...remainingProps } = itemProps;
    const brokenSchemaRemovedField: ReaderJsonDocument = {
      ...frozenApps,
      properties: {
        ...frozenApps.properties,
        items: {
          ...itemsProp,
          items: {
            ...itemsProp?.items,
            properties: remainingProps,
            required: (itemsProp?.items?.required ?? []).filter((k) => k !== 'unit'),
          },
        },
      },
    };
    expect(
      checkReaderSchemaEvolution(frozenApps, brokenSchemaRemovedField).length,
    ).toBeGreaterThan(0);

    /* 3) Breaking change B: adding a new value to closed `condition` fails both validation and evolution check. */
    const badConditionPayload = {
      items: [
        {
          ...firstItem,
          condition: 'partially-serving',
        },
      ],
    };
    expect(
      validateAgainstReaderJsonDocument(frozenApps, badConditionPayload).length,
    ).toBeGreaterThan(0);
    expect(
      NODE_SNAPSHOT_SECTION_CONTRACTS.apps.reader.safeParse(badConditionPayload).success,
    ).toBe(false);

    const v1Shape = contractObject({
      state: openEnum(['running', 'stopped']),
      condition: closedEnum([
        'serving',
        'not-serving',
        'transitional',
        'absent',
        'unknown',
      ]),
    });
    const v1Additive = contractObject({
      state: openEnum(['running', 'stopped', 'draining']),
      condition: closedEnum([
        'serving',
        'not-serving',
        'transitional',
        'absent',
        'unknown',
      ]),
    });
    const v1BrokenClosed = contractObject({
      state: openEnum(['running', 'stopped']),
      condition: closedEnum([
        'serving',
        'not-serving',
        'transitional',
        'absent',
        'unknown',
        'degraded-future',
      ]),
    });
    expect(checkReaderSchemaEvolution(v1Shape.jsonSchema, v1Additive.jsonSchema)).toEqual(
      [],
    );
    expect(
      checkReaderSchemaEvolution(v1Shape.jsonSchema, v1BrokenClosed.jsonSchema).some(
        (msg) => msg.includes('closed enum added value'),
      ),
    ).toBe(true);
  });

  test('tolerant CLI action contracts accept extra future fields and unknown open-enum reasons', () => {
    const installResult = CompatibleDeploymentInstallResultSchema.parse({
      schema: 'deployment-install-result/v1',
      status: 'refused',
      code: 'future-policy-refusal',
      confirmedDigest: null,
      currentDigest: SAMPLE_DIGEST,
      futureHint: 'upgrade-cli',
    });
    expect(installResult.status).toBe('refused');
    if (installResult.status === 'refused') {
      expect(installResult.code).toEqual({
        value: 'unknown',
        raw: 'future-policy-refusal',
      });
    }

    const cachePlan = CompatibleLocalCheckCachePlanSchema.parse({
      schema: 'local-check-cache-plan/v1',
      root: '/tmp/cache',
      rootIdentity: { dev: 1, ino: 2 },
      plannedAt: SAMPLE_NOW,
      maxAgeMs: 259_200_000,
      planId: SAMPLE_DIGEST,
      entries: [
        {
          name: 'shop',
          kind: 'project',
          identity: { dev: 1, ino: 3 },
          lastUsedAt: SAMPLE_NOW,
          bytes: 4096,
          verdict: 'refused',
          reason: 'future-lock-reason',
        },
      ],
      extraPlanField: true,
    });
    expect(cachePlan.entries[0]?.reason).toEqual({
      value: 'unknown',
      raw: 'future-lock-reason',
    });

    const cacheReceipt = CompatibleLocalCheckCacheReceiptSchema.parse({
      schema: 'local-check-cache-receipt/v1',
      planId: SAMPLE_DIGEST,
      root: '/tmp/cache',
      appliedAt: SAMPLE_NOW,
      entries: [
        {
          name: 'shop',
          outcome: 'removed',
          reason: null,
          bytes: 4096,
        },
      ],
      removedBytes: 4096,
      futureReceiptTag: 'v2',
    });
    expect(cacheReceipt.removedBytes).toBe(4096);

    const nextCachePlan = CompatibleDevStandNextCachePlanSchema.parse({
      schema: 'dev-stand-next-cache-plan/v1',
      plannedAt: SAMPLE_NOW,
      maxAgeMs: 86_400_000,
      planId: SAMPLE_DIGEST,
      entries: [
        {
          standId: 'shop',
          projectId: 'shop',
          projectRoot: '/srv/shop',
          relativePath: 'packages/frontend/.next/dev',
          kind: 'next-dev',
          identity: { dev: 1, ino: 4 },
          lastUsedAt: SAMPLE_NOW,
          bytes: 8192,
          verdict: 'refused',
          reason: 'future-stand-reason',
        },
      ],
      futurePlanField: true,
    });
    expect(nextCachePlan.entries[0]?.reason).toEqual({
      value: 'unknown',
      raw: 'future-stand-reason',
    });

    const nextCacheReceipt = CompatibleDevStandNextCacheReceiptSchema.parse({
      schema: 'dev-stand-next-cache-receipt/v1',
      planId: SAMPLE_DIGEST,
      appliedAt: SAMPLE_NOW,
      entries: [
        {
          standId: 'shop',
          projectId: 'shop',
          relativePath: 'packages/frontend/.next/dev',
          kind: 'next-dev',
          outcome: 'removed',
          reason: null,
          bytes: 8192,
        },
      ],
      removedBytes: 8192,
      futureReceiptField: 'v2',
    });
    expect(nextCacheReceipt.removedBytes).toBe(8192);

    const pauses = CompatibleNodeMemoryPauseSnapshotSchema.parse({
      status: 'unavailable',
      observedAt: SAMPLE_NOW,
      reason: 'future-memory-reason',
      detail: 'sensor busy',
      futureField: 123,
    });
    expect(pauses.status).toBe('unavailable');
    if (pauses.status === 'unavailable') {
      expect(pauses.reason).toEqual({ value: 'unknown', raw: 'future-memory-reason' });
    }
  });
});

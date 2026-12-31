import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  gateFreshnessIndexDir,
  writeNodeGateIndexEntry,
} from '../../src/gate-freshness-index.ts';
import {
  HostAppsCatalogSchema,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { appendFailureEvent } from '../src/host-apps/failure-journal.ts';
import { systemdObservation } from '../src/host-apps/systemd-observation.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';
import { appendPauseHistory } from '../src/node/memory/pause-history.ts';
import { RELEASE_MEMORY_PAUSES } from '../src/node/memory/stand-pause.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { NODE_OBSERVATION_REVISION } from '../src/node/observation/policy.ts';
import { readNodeSnapshot } from '../src/node/read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-dispatch.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { assembleNodeSnapshot } from '../src/node/snapshot/assemble.ts';
import { NODE_SNAPSHOT_GZIP_SCHEMA_ID } from '../src/node/snapshot/contract.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../src/publication/observation.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const SAMPLE_SHA = 'a'.repeat(40);
const OLD_SHA = 'c'.repeat(40);
const DIGEST_A = '1'.repeat(64);
const NOW_ISO = '2026-12-09T10:00:00.000Z';

async function buildSnapshotFixture(
  options: {
    corruptRunEnvelope?: boolean;
    includeScheduled?: boolean;
    tellsReleases?: boolean;
  } = {},
) {
  const root = await tempRoot('devkit-node-snapshot-');
  const etcDir = path.join(root, 'etc');
  const stateRoot = path.join(root, 'state', 'apps');
  const runtimeRoot = path.join(root, 'srv', 'shop');
  await mkdir(etcDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await mkdir(path.join(runtimeRoot, 'releases', SAMPLE_SHA), { recursive: true });
  await mkdir(path.join(runtimeRoot, 'releases', OLD_SHA), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, 'releases', SAMPLE_SHA, '.release.json'),
    `${JSON.stringify({ sha: SAMPLE_SHA })}\n`,
  );

  const profileFile = path.join(etcDir, 'profile.json');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
      ...(options.tellsReleases
        ? {
            releaseLifecycleTopic: 'release.node-alpha.lifecycle',
            releaseLifecycleTransport: {
              kind: 'stitchwire-events/v1',
              socketPath: path.join(root, 'wire.sock'),
            },
          }
        : {}),
    }),
  );

  const runEnvelopeFile = path.join(etcDir, NODE_SETTINGS_FILE);
  if (options.corruptRunEnvelope) {
    await writeFile(runEnvelopeFile, '{ not valid json');
  } else {
    await writeNodeSettings(etcDir, {
      places: 1,
      'run-budget': { memoryMb: 9216, cpuPercent: 200, scratchMb: 2048 },
      'queue-folder': stateRoot,
    });
  }

  const catalogFile = path.join(stateRoot, 'catalog.json');
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 2,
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
        runtimeRoot,
        targets: [
          {
            id: 'api',
            kind: 'systemd',
            unit: 'shop-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 512, cpuPercent: 100 },
            operator: { app: 'shop', process: 'api', log: { kind: 'journal' } },
          },
        ],
        routes: [],
        releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
        ownedSystemdTargets: [],
        registeredAt: NOW_ISO,
      },
    ],
  });
  await writeFile(catalogFile, `${JSON.stringify(catalog)}\n`);

  await writeNodeGateIndexEntry(gateFreshnessIndexDir(stateRoot), {
    root: runtimeRoot,
    projectId: 'shop',
    repositoryId: 'example/shop',
    gitSha: SAMPLE_SHA,
    gate: 'full',
    verdict: 'pass',
    recordedAt: NOW_ISO,
    worktreeFingerprint: DIGEST_A,
    durationMs: 4200,
  });

  await appendFailureEvent({
    stateRoot,
    event: {
      schema: 'host-app-failure-event/v1',
      eventId: DIGEST_A,
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
        targetId: 'api',
      },
      releaseSha: SAMPLE_SHA,
      catalogRevision: 2,
      catalogRevisionSha256: DIGEST_A,
      unitBindingSha256: DIGEST_A,
      invocationId: 'a'.repeat(32),
      kind: 'terminal-failure',
      occurredAt: NOW_ISO,
      serviceResult: 'exit-code',
      exitCode: 'exited',
      exitStatus: '1',
    },
  });

  const journal = createNodeEventJournal({ stateRoot });
  const initialEvent = await journal.append({
    occurredAt: NOW_ISO,
    section: 'node',
    kind: 'node.capabilities',
    subject: { kind: 'node', id: 'node-alpha' },
    sectionRevision: null,
    data: { boot: true },
  });

  const hostAppsSnapshot = HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    node: { nodeId: 'node-alpha', assignedAt: NOW_ISO },
    catalogRevision: 2,
    revisionSha256: DIGEST_A,
    capturedAt: NOW_ISO,
    outcome: 'ok',
    rows: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'shop',
          deploymentId: 'primary',
          environment: 'production',
          targetId: 'api',
        },
        management: 'release',
        repositoryId: 'example/shop',
        selector: 'shop/primary/production:api',
        alias: 'shop-api',
        process: 'api',
        state: 'running',
        incident: null,
        releaseSha: SAMPLE_SHA,
        unit: 'shop-api.service',
        pid: 4242,
        uptimeMs: 60_000,
        restarts: 1,
        nextRestartDelayMs: null,
        cpuUsageNSec: 120_000_000,
        cpuUsageNSecExact: '120000000',
        memoryCurrentBytes: 64_000_000,
        memoryPeakBytes: 96_000_000,
        memoryHighBytes: null,
        memoryLimitBytes: 512_000_000,
        tasksCurrent: 8,
        contract: 'operator-v1',
      },
      ...(options.includeScheduled
        ? [
            {
              identity: {
                schemaVersion: 1,
                projectId: 'shop',
                deploymentId: 'primary',
                environment: 'production',
                targetId: 'cleanup',
              },
              management: 'release',
              repositoryId: 'example/shop',
              selector: 'shop/primary/production:cleanup',
              alias: 'shop-cleanup',
              process: 'cleanup',
              state: 'scheduled',
              incident: null,
              releaseSha: SAMPLE_SHA,
              unit: 'shop-cleanup.service',
              pid: null,
              uptimeMs: null,
              restarts: 0,
              nextRestartDelayMs: null,
              schedule: {
                timer: 'shop-cleanup.timer',
                armed: true,
                nextRunAt: '2026-12-10T00:00:00.000Z',
                running: false,
                lastRun: {
                  invocationId: 'b'.repeat(32),
                  startedAt: '2026-12-09T09:59:55.000Z',
                  finishedAt: NOW_ISO,
                  durationMs: 5000,
                  result: 'success',
                  exitCode: 'exited',
                  exitStatus: '0',
                },
              },
              cpuUsageNSec: null,
              cpuUsageNSecExact: null,
              memoryCurrentBytes: null,
              memoryPeakBytes: null,
              memoryHighBytes: null,
              memoryLimitBytes: null,
              tasksCurrent: null,
              contract: 'operator-v1',
            },
          ]
        : []),
    ],
    errors: [],
  });

  const driver: HostAppsDriver = {
    async observe(unit) {
      return {
        unit,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        result: 'success',
        pid: 4242,
        invocationId: 'c'.repeat(32),
        restarts: 1,
        activeEnterTimestampMonotonic: 1000,
        activeEnteredAt: '2026-12-09T09:59:00.000Z',
        cpuUsageNSec: 120_000_000n,
        ioReadBytes: null,
        ioWriteBytes: null,
        execStartPath: '/usr/local/bin/bun',
        memoryCurrentBytes: 64_000_000,
        memoryPeakBytes: 96_000_000,
        memoryHighBytes: null,
        memoryLimitBytes: 512_000_000,
        cpuQuotaPercent: 100,
        tasksCurrent: 8,
        tasksMax: 128,
        workingDirectory: path.join(runtimeRoot, 'current'),
      };
    },
    async observeMany(units) {
      const map = new Map();
      for (const unit of units) map.set(unit, await this.observe(unit));
      return map;
    },
    async restart() {},
    async journal() {
      return { status: 'unavailable' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return true;
    },
  };

  const publicationRoot = path.join(root, 'publications');
  const eventOrder: string[] = [];
  const snapshotHandler = (input: Parameters<typeof assembleNodeSnapshot>[0]) =>
    assembleNodeSnapshot(input, {
      profileFile,
      stateRoot,
      catalogFile,
      publicationRoot,
      devkitVersion: '0.320.0',
      now: () => new Date(NOW_ISO),
      driver,
      readEventHeadCursor: async () => {
        eventOrder.push('eventCursor');
        return journal.headCursor();
      },
      readHostAppsSnapshot: async () => {
        eventOrder.push('hostAppsSnapshot');
        return hostAppsSnapshot;
      },
      readDevStands: async () => ({
        schema: 'node-dev-stands-read/v1',
        policyConfigured: true,
        autoParkEnabled: false,
        observedAt: NOW_ISO,
        stands: [
          {
            id: 'shop-dev',
            projectId: 'shop',
            projectRoot: '/srv/dev/shop',
            state: 'pinned',
            since: NOW_ISO,
            permanent: false,
            pin: {
              until: NOW_ISO,
              reason: 'demo for the client',
              setBy: 'operator',
              setAt: NOW_ISO,
            },
            reclaimableBytes: 0,
            lastFreedBytes: 2048,
            lastPark: null,
            lastWake: null,
            roles: [
              {
                id: 'web',
                kind: 'systemd',
                status: 'running',
                pid: 4500,
                unit: 'shop-dev-web.service',
                processName: null,
              },
            ],
            activity: {
              status: 'measured',
              lastSourceChangeAt: NOW_ISO,
              sourceFileCount: 1,
              activeRuns: 0,
              activeRunsSince: null,
              reason: null,
            },
          },
        ],
      }),
      listSystemdUnits: async () => [
        {
          unit: 'shop-api.service',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          description: 'Shop API',
        },
        {
          unit: 'stitchdevkit-run-test.scope',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          description: 'DevKit run scope',
        },
        {
          unit: 'cron.service',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          description: 'System cron',
        },
      ],
    });

  const handlers: ResidentNodeReadHandlers = {
    snapshot: async () => hostAppsSnapshot,
    failures: async () => ({}),
    targets: async () => ({}),
    observations: async () => ({}),
    plane: async () => ({}),
    ports: async () => ({}),
    routes: async () => ({}),
    databases: async () => ({}),
    receipt: async () => ({}),
    log: async () => ({}),
    nodeSnapshot: snapshotHandler,
  };
  const processRequest = createResidentNodeReadProcessor({
    handlers,
    now: () => new Date(NOW_ISO),
  });
  const client = createNodeReadOnlyClient({
    delivery: (request) => processRequest(null, request),
  });
  return {
    root,
    profileFile,
    stateRoot,
    publicationRoot,
    initialEvent,
    eventOrder,
    processRequest,
    client,
  };
}

describe('node-snapshot-read contract, isolation, negotiation and capabilities', () => {
  test('a node says that it tells its releases only when its profile gives them a topic and a way', async () => {
    const said = async (tellsReleases: boolean) => {
      const { client } = await buildSnapshotFixture({ tellsReleases });
      const snapshot = await readNodeSnapshot(client, { sections: ['node'] });
      const node = snapshot.status === 'ok' ? snapshot.data.sections.node : undefined;
      if (node?.status !== 'ok') throw new Error(JSON.stringify(snapshot));
      return node.data.capabilities.filter(({ id }) => id === 'node-release-news');
    };
    expect(await said(true)).toEqual([{ id: 'node-release-news', version: 1 }]);
    expect(await said(false)).toEqual([]);
  });

  test('assembles all 10 sections with eventCursor read first, Step 6 data gaps closed, and unchanged on repeat with known', async () => {
    const fixture = await buildSnapshotFixture({ includeScheduled: true });

    const first = await readNodeSnapshot(fixture.client);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;

    /* eventCursor MUST be captured BEFORE assembling snapshot sections. */
    expect(fixture.eventOrder[0]).toBe('eventCursor');
    expect(fixture.eventOrder).toContain('hostAppsSnapshot');
    expect(first.data.eventCursor).toBe(fixture.initialEvent.cursor);

    /* node section carries versioned capabilities. */
    const nodeSec = first.data.sections.node;
    expect(nodeSec?.status).toBe('ok');
    if (nodeSec?.status === 'ok') {
      expect(nodeSec.majors).toEqual({ served: 1, supported: [1], retiring: [] });
      expect(nodeSec.data.capabilities).toContainEqual({
        id: 'node-snapshot-read',
        version: 1,
      });
      expect(nodeSec.data.capabilities).toContainEqual({
        id: 'node-events-read',
        version: 1,
      });
      expect(nodeSec.data.capabilities).toContainEqual({
        id: 'node-target-log-read',
        version: 1,
      });
    }

    /* apps section closes activeEnteredAt, workingDirectory, runtime, I/O null+unavailable evidence. */
    const appsSec = first.data.sections.apps;
    expect(appsSec?.status).toBe('ok');
    if (appsSec?.status === 'ok') {
      const api = appsSec.data.items.find((item) => item.unit === 'shop-api.service');
      expect(api).toBeDefined();
      expect(api?.activeEnteredAt).toBe('2026-12-09T09:59:00.000Z');
      expect(api?.workingDirectory).toContain('/srv/shop/current');
      expect(api?.runtime.interpreter).toBe('bun');
      expect(api?.metrics.ioReadBytes).toBeNull();
      expect(api?.metrics.ioWriteBytes).toBeNull();
      expect(api?.metrics.metricEvidence.ioReadBytes.status).toBe('unavailable');
      expect(api?.metrics.metricEvidence.ioWriteBytes.status).toBe('unavailable');
      expect(api?.condition).toBe('serving');
      expect(api?.lastFailure?.ref?.operation).toBe('host-app-failure-read');
    }

    /* releases section includes retained generations. */
    const releasesSec = first.data.sections.releases;
    expect(releasesSec?.status).toBe('ok');
    if (releasesSec?.status === 'ok') {
      const dep = releasesSec.data.deployments[0];
      expect(dep?.retained.map((g) => g.releaseSha).sort()).toEqual(
        [SAMPLE_SHA, OLD_SHA].sort(),
      );
      expect(dep?.retained.find((g) => g.releaseSha === SAMPLE_SHA)?.active).toBe(true);
      expect(
        dep?.retained.find((g) => g.releaseSha === SAMPLE_SHA)?.manifestPresent,
      ).toBe(true);
    }

    /* The stands section carries what `node-dev-stands-read` keeps about each stand. */
    expect(first.data.sections.stands?.status).toBe('ok');
    if (first.data.sections.stands?.status === 'ok') {
      const { data } = first.data.sections.stands;
      expect(data.policyConfigured).toBe(true);
      expect(data.autoParkEnabled).toBe(false);
      /* Each role names the root its stand is declared in, where `devkit dev` runs. */
      expect(data.items.map((item) => [item.unit, item.projectRoot])).toEqual([
        ['shop-dev-web.service', '/srv/dev/shop'],
      ]);
      expect(data.stands).toEqual([
        {
          standId: 'shop-dev',
          projectId: 'shop',
          lifecycle: 'pinned',
          since: NOW_ISO,
          permanent: false,
          pin: {
            until: NOW_ISO,
            reason: 'demo for the client',
            setBy: 'operator',
            setAt: NOW_ISO,
          },
          reclaimableBytes: 0,
          lastFreedBytes: 2048,
        },
      ]);
    }

    /* gate, scheduled, stands, units sections all populated. */
    expect(first.data.sections.gate?.status).toBe('ok');
    if (first.data.sections.gate?.status === 'ok') {
      expect(first.data.sections.gate.data.entries[0]?.fresh).toBe(true);
    }
    expect(first.data.sections.scheduled?.status).toBe('ok');
    if (first.data.sections.scheduled?.status === 'ok') {
      expect(first.data.sections.scheduled.data.items[0]?.lastRun?.result).toBe(
        'succeeded',
      );
    }
    expect(first.data.sections.units?.status).toBe('ok');
    if (first.data.sections.units?.status === 'ok') {
      const byUnit = new Map(
        first.data.sections.units.data.items.map((item) => [item.unit, item]),
      );
      expect(byUnit.get('shop-api.service')?.attribution).toBe('devkit-release');
      expect(byUnit.get('stitchdevkit-run-test.scope')?.attribution).toBe('devkit-run');
      expect(byUnit.get('cron.service')?.attribution).toBe('undeclared');
    }

    /* Repeat with `known` revisions yields `status: 'unchanged'` without payload data. */
    const known: Record<string, string> = {};
    for (const [name, env] of Object.entries(first.data.sections)) {
      if (env && env.status === 'ok' && 'revision' in env) known[name] = env.revision;
    }
    const second = await readNodeSnapshot(fixture.client, { known });
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') return;
    expect(second.data.sections.node?.status).toBe('unchanged');
    expect(second.data.sections.apps?.status).toBe('unchanged');
    expect(second.data.sections.releases?.status).toBe('unchanged');
    expect(second.data.sections.gate?.status).toBe('unchanged');
    expect(second.data.sections.units?.status).toBe('unchanged');
  });

  test("the memory section carries each run's closed pause as the node recorded it", async () => {
    const fixture = await buildSnapshotFixture();
    const nowMs = Date.parse(NOW_ISO);
    await appendPauseHistory(
      path.join(fixture.stateRoot, RELEASE_MEMORY_PAUSES),
      [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 42_001,
          admissionId: null,
          label: 'shop-gate',
          project: 'shop',
          kind: 'gate',
          stands: [{ name: 'shop-dev-web.service', reason: 'dev server holds 3 GiB' }],
          pausedAt: new Date(nowMs - 60_000).toISOString(),
          endedAt: new Date(nowMs - 30_000).toISOString(),
          interrupted: true,
          outcome: 'started-externally',
          detail: null,
        },
      ],
      { nowMs },
    );
    const res = await readNodeSnapshot(fixture.client);
    if (res.status !== 'ok') throw new Error(`snapshot ${res.status}`);
    const memory = res.data.sections.memory;
    if (memory?.status !== 'ok') throw new Error(`memory ${memory?.status}`);
    expect(memory.data.pauseRuns).toEqual([
      expect.objectContaining({
        label: 'shop-gate',
        stands: [{ name: 'shop-dev-web.service', reason: 'dev server holds 3 GiB' }],
        endedAt: new Date(nowMs - 30_000).toISOString(),
        interrupted: true,
        outcome: 'started-externally',
      }),
    ]);
    /* The per-unit lines stay for the readers that read them. */
    expect(memory.data.history).toEqual([
      expect.objectContaining({ unit: 'shop-dev-web.service', action: 'resumed' }),
    ]);
  });

  test('the releases section names the newest publications, each by its last transition', async () => {
    const fixture = await buildSnapshotFixture();
    const publish = async (
      version: string,
      transitions: ReadonlyArray<readonly [string, 'running' | 'verified' | 'failed']>,
    ) => {
      const run: PublicationRunDeclaration = {
        identity: {
          schemaVersion: 1,
          kind: 'publication',
          projectId: 'shop-kit',
          registry: 'npm',
          packageName: '@example/shop-kit',
        },
        invocationId: randomUUID(),
        sha: 'b'.repeat(40),
        version,
        plannedStages: ['publish', 'verify'],
      };
      for (const [index, [stage, state]] of transitions.entries()) {
        await appendPublicationEvent({
          root: fixture.publicationRoot,
          run,
          transition: {
            stage,
            state,
            transitionOrdinal: run.plannedStages.indexOf(stage) + 1,
            occurredAt: new Date(
              Date.parse(NOW_ISO) - 60_000 + index * 1_000,
            ).toISOString(),
            durationMs: state === 'running' ? null : 10,
          },
        });
      }
      return run.invocationId;
    };
    const done = await publish('1.0.0', [
      ['publish', 'running'],
      ['publish', 'verified'],
      ['verify', 'running'],
      ['verify', 'verified'],
    ]);
    const midway = await publish('1.1.0', [
      ['publish', 'running'],
      ['publish', 'verified'],
    ]);
    const res = await readNodeSnapshot(fixture.client);
    if (res.status !== 'ok') throw new Error(`snapshot ${res.status}`);
    const releases = res.data.sections.releases;
    if (releases?.status !== 'ok') throw new Error(`releases ${releases?.status}`);
    expect(
      releases.data.publications.map(({ id, status, version, stage, packageName }) => ({
        id,
        status,
        version,
        stage,
        packageName,
      })),
    ).toEqual([
      {
        id: midway,
        status: 'running',
        version: '1.1.0',
        stage: 'publish',
        packageName: '@example/shop-kit',
      },
      {
        id: done,
        status: 'succeeded',
        version: '1.0.0',
        stage: 'verify',
        packageName: '@example/shop-kit',
      },
    ]);
  });

  test('fault isolation: corrupt settings degrade runs/memory to unavailable while sibling sections stay ok', async () => {
    const fixture = await buildSnapshotFixture({ corruptRunEnvelope: true });

    const res = await readNodeSnapshot(fixture.client);
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;

    expect(res.data.sections.runs?.status).toBe('unavailable');
    expect(res.data.sections.memory?.status).toBe('unavailable');
    if (res.data.sections.runs?.status === 'unavailable') {
      expect(res.data.sections.runs.reason).toBe('corrupt-state');
    }
    expect(res.data.sections.node?.status).toBe('ok');
    expect(res.data.sections.apps?.status).toBe('ok');
    expect(res.data.sections.releases?.status).toBe('ok');
    expect(res.data.sections.gate?.status).toBe('ok');
    expect(res.data.sections.stands?.status).toBe('ok');
    expect(res.data.sections.units?.status).toBe('ok');
    /* Without scheduled roles, scheduled section returns not-applicable. */
    expect(res.data.sections.scheduled?.status).toBe('not-applicable');
  });

  test('supports unknown sections, accept major negotiation, acceptGzip, unsupported-operation, ignoredFields and Wire revision 4', async () => {
    const fixture = await buildSnapshotFixture();

    /* Unknown section name + unsupported major negotiation. */
    const negotiated = await readNodeSnapshot(fixture.client, {
      sections: ['node', 'apps', 'futureWidget'],
      accept: { apps: [2] },
    });
    expect(negotiated.status).toBe('ok');
    if (negotiated.status === 'ok') {
      expect(negotiated.data.sections.node?.status).toBe('ok');
      expect(negotiated.data.sections.apps?.status).toBe('unsupported');
      expect(negotiated.data.sections.futureWidget?.status).toBe('unsupported');
    }

    /* acceptGzip wire encoding transparently expanded by read-only client. */
    const rawGzipWire = await fixture.processRequest(null, {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'node-snapshot-read',
      sections: ['node', 'apps'],
      acceptGzip: true,
    });
    expect(rawGzipWire.status).toBe('ok');
    if (rawGzipWire.status === 'ok' && rawGzipWire.operation === 'node-snapshot-read') {
      expect(rawGzipWire.result.schema).toBe(NODE_SNAPSHOT_GZIP_SCHEMA_ID);
    }
    const expanded = await readNodeSnapshot(fixture.client, {
      sections: ['node', 'apps'],
      acceptGzip: true,
    });
    expect(expanded.status).toBe('ok');
    if (expanded.status === 'ok') {
      expect(expanded.data.sections.node?.status).toBe('ok');
    }

    /* Step 5: unknown operation returns refused/unsupported-operation, NOT invalid-request. */
    const unsupportedOp = await fixture.processRequest(null, {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'future-node-quantum-read',
    });
    expect(unsupportedOp).toMatchObject({
      status: 'refused',
      reason: 'unsupported-operation',
    });
    /* A retired operation is one the node does not serve: an older caller learns it the same way. */
    expect(
      await fixture.processRequest(null, {
        schema: 'resident-node-read-request/v1',
        requestId: randomUUID(),
        operation: 'node-publications-read',
      }),
    ).toMatchObject({ status: 'refused', reason: 'unsupported-operation' });

    /* Step 5: unknown field on node-snapshot-read is stripped and echoed in ignoredFields. */
    const withExtraField = await fixture.processRequest(null, {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'node-snapshot-read',
      sections: ['node'],
      futureOptionA: 1,
      futureOptionB: true,
    });
    expect(withExtraField.status).toBe('ok');
    if (
      withExtraField.status === 'ok' &&
      withExtraField.operation === 'node-snapshot-read' &&
      withExtraField.result.schema === 'node-snapshot/v1'
    ) {
      expect(withExtraField.result.ignoredFields).toEqual([
        'futureOptionA',
        'futureOptionB',
      ]);
    }

    /* Control: legacy operation keeps refusing unknown fields with invalid-request. */
    const legacyExtra = await fixture.processRequest(null, {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'node-routes-read',
      futureOption: true,
    });
    expect(legacyExtra).toMatchObject({
      status: 'refused',
      reason: 'invalid-request',
    });

    /* Step 5: Wire observation keeps revision '4' while advertising all 3 new routes. */
    expect(NODE_OBSERVATION_REVISION).toBe('4');
    const opIds = new Set(NODE_OBSERVATION_DESCRIPTOR.operations.map((op) => op.id));
    expect(opIds.has('node-snapshot-read')).toBe(true);
    expect(opIds.has('node-events-read')).toBe(true);
    expect(opIds.has('node-target-log-read')).toBe(true);
  });

  test('systemdObservation parses unix ActiveEnterTimestamp and keeps unavailable IOReadBytes/IOWriteBytes strictly null', () => {
    const unavailable = systemdObservation(
      'shop-api.service',
      new Map([
        ['Id', ['shop-api.service']],
        ['LoadState', ['loaded']],
        ['ActiveState', ['active']],
        ['SubState', ['running']],
        ['Result', ['success']],
        ['ActiveEnterTimestamp', ['@1796810400']],
        ['IOReadBytes', ['[not set]']],
        ['IOWriteBytes', ['18446744073709551615']],
        ['WorkingDirectory', ['/srv/shop/current']],
        [
          'ExecStart',
          ['{ path=/usr/local/bin/bun ; argv[]=/usr/local/bin/bun run start }'],
        ],
      ]),
    );
    expect(unavailable.activeEnteredAt).toBe('2026-12-09T10:00:00.000Z');
    expect(unavailable.workingDirectory).toBe('/srv/shop/current');
    expect(unavailable.execStartPath).toBe('/usr/local/bin/bun');
    expect(unavailable.ioReadBytes).toBeNull();
    expect(unavailable.ioWriteBytes).toBeNull();

    const available = systemdObservation(
      'shop-api.service',
      new Map([
        ['Id', ['shop-api.service']],
        ['IOReadBytes', ['4096']],
        ['IOWriteBytes', ['0']],
      ]),
    );
    expect(available.ioReadBytes).toBe(4096n);
    expect(available.ioWriteBytes).toBe(0n);
  });
});

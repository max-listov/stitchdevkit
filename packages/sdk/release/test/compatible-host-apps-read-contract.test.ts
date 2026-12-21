import { describe, expect, test } from 'bun:test';
import { canonicalDigestPure } from '../../src/canonical-digest-pure.ts';
import {
  HostAppRowSchema,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import { hostAppsSnapshotV2, hostAppsSnapshotV3 } from '../src/host-apps/snapshot-v2.ts';
import {
  type CompatibleHostAppDeclaredRouteRead,
  CompatibleHostAppDeclaredRouteReadSchema,
  type CompatibleHostAppHealthProbeRead,
  CompatibleHostAppHealthProbeReadSchema,
  type CompatibleHostAppRowRead,
  CompatibleHostAppRowReadSchema,
  type CompatibleHostAppSnapshotErrorRead,
  CompatibleHostAppSnapshotErrorReadSchema,
  type CompatibleHostAppSwitchBindingRead,
  CompatibleHostAppSwitchBindingReadSchema,
  type CompatibleHostAppsSnapshotRead,
  CompatibleHostAppsSnapshotReadSchema,
} from '../src/read-only.ts';
import {
  CompatibleHostAppDeclaredRouteReadSchema as ContractsDeclaredRouteReadSchema,
  CompatibleHostAppHealthProbeReadSchema as ContractsHealthProbeReadSchema,
  CompatibleHostAppRowReadSchema as ContractsRowReadSchema,
  CompatibleHostAppSnapshotErrorReadSchema as ContractsSnapshotErrorReadSchema,
  CompatibleHostAppsSnapshotReadSchema as ContractsSnapshotReadSchema,
  CompatibleHostAppSwitchBindingReadSchema as ContractsSwitchBindingReadSchema,
} from '../src/release-contracts.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const HASH_A = '1'.repeat(64);
const HASH_B = '2'.repeat(64);
const HASH_C = '3'.repeat(64);
const INVOCATION_ID = '0123456789abcdef0123456789abcdef';
const CAPTURED_AT = '2026-12-21T08:30:00.000Z';

function buildStrictV4Row(overrides: Record<string, unknown> = {}) {
  const releaseIdentityDigest = canonicalDigestPure({
    sha: SHA_A,
    inputDigest: HASH_A,
  });
  return HostAppRowSchema.parse({
    productRelease: {
      schema: 'product-release/v1',
      unit: {
        id: 'api-unit',
        kind: 'application',
        manifest: 'package.json',
        tagPrefix: 'v',
        changelog: 'CHANGELOG.md',
        shippingPaths: ['apps/api'],
        targets: ['linux-x64'],
        members: [],
        zeroMajorBreaking: 'minor',
      },
      version: '1.4.0',
      tag: 'v1.4.0',
      identity: {
        schema: 'release-identity/v1',
        sha: SHA_A,
        inputDigest: HASH_A,
        digest: releaseIdentityDigest,
      },
      shippingDigest: HASH_B,
      notes: 'Release notes for fixture deployment verification.',
      impact: {
        kind: 'minor',
        audience: [],
        migration: '',
      },
    },
    identity: {
      schemaVersion: 1,
      projectId: 'fixture-app',
      deploymentId: 'primary',
      environment: 'production',
      targetId: 'api',
    },
    management: 'release',
    repositoryId: 'example-org/fixture-app',
    presentation: {
      icon: 'lucide:server',
      asset: {
        status: 'available',
        sha256: HASH_A,
        bytes: 1024,
        mediaType: 'image/png',
      },
    },
    selector: 'fixture-app/primary/production/api',
    alias: 'api',
    process: 'api',
    state: 'running',
    incident: null,
    releaseSha: SHA_A,
    activeReleaseSha: SHA_A,
    activationSet: {
      schema: 'activation-set/v1',
      logicalReleaseSha: SHA_A,
      digest: HASH_B,
    },
    binding: {
      status: 'verified',
      releaseSha: SHA_A,
      releaseRoot: '/srv/fixture-app/releases/active',
      outputs: { 'apps/api': HASH_C },
    },
    unit: 'fixture-app-api.service',
    instance: {
      kind: 'systemd',
      invocationId: INVOCATION_ID,
      pid: 4242,
    },
    pid: 4242,
    uptimeMs: 60_000,
    restarts: 1,
    nextRestartDelayMs: null,
    schedule: {
      timer: 'fixture-app-api.timer',
      armed: true,
      nextRunAt: CAPTURED_AT,
      running: false,
      lastRun: {
        invocationId: INVOCATION_ID,
        startedAt: '2026-12-21T08:29:00.000Z',
        finishedAt: '2026-12-21T08:29:05.000Z',
        durationMs: 5_000,
        result: 'success',
        exitCode: 'exited',
        exitStatus: '0',
      },
    },
    traffic: {
      via: 'switch',
      routes: [
        {
          route: 'api',
          service: 'fixture-app-primary-production-api',
          slot: 'canonical',
          target: '127.0.0.1:3000',
          draining: false,
        },
      ],
    },
    routes: [
      {
        routeId: 'api',
        targetId: 'api',
        domains: ['api.example.test'],
        pathPrefix: '/',
        upstream: 'http://127.0.0.1:3000',
        switchBinding: {
          status: 'bound',
          service: 'fixture-app-primary-production-api',
          activeTarget: '127.0.0.1:3000',
          expectedTarget: '127.0.0.1:3000',
          hosts: ['api.example.test'],
        },
      },
    ],
    healthProbe: {
      kind: 'http',
      path: '/health',
      url: 'http://127.0.0.1:3000/health',
    },
    cpuUsageNSec: 123_456,
    cpuUsageNSecExact: '123456',
    cpuPercent: 1.5,
    memoryCurrentBytes: 64_000_000,
    memoryPeakBytes: 80_000_000,
    memoryHighBytes: 128_000_000,
    memoryLimitBytes: 256_000_000,
    tasksCurrent: 4,
    metricEvidence: {
      cpuUsageNSec: {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: CAPTURED_AT,
        sampleWindowMs: 1_000,
      },
      cpuPercent: {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: CAPTURED_AT,
        sampleWindowMs: 1_000,
      },
      memoryCurrentBytes: {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: CAPTURED_AT,
        sampleWindowMs: null,
      },
      memoryPeakBytes: {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: CAPTURED_AT,
        sampleWindowMs: null,
      },
      memoryHighBytes: {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: CAPTURED_AT,
        sampleWindowMs: null,
      },
      memoryLimitBytes: {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: CAPTURED_AT,
        sampleWindowMs: null,
      },
      tasksCurrent: {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: CAPTURED_AT,
        sampleWindowMs: null,
      },
    },
    contract: 'operator-v1',
    application: {
      schema: 'managed-application-runtime-projection/v1',
      applicationId: 'fixture-api',
      runtimeMode: 'systemd',
      passportSha256: HASH_C,
      state: {
        status: 'observed',
        value: {
          schema: 'managed-application-runtime-snapshot-state/v1',
          identity: {
            schemaVersion: 1,
            projectId: 'fixture-app',
            deploymentId: 'primary',
            environment: 'production',
            targetId: 'api',
          },
          applicationId: 'fixture-api',
          releaseSha: SHA_A,
          declarationSha256: HASH_B,
          reportedAt: CAPTURED_AT,
          snapshot: {
            id: 'fixture-api',
            epoch: '11111111-1111-4111-8111-111111111111',
            revision: 7,
            lifecycle: 'ready',
            health: 'healthy',
            ready: true,
            capturedAt: CAPTURED_AT,
            changedAt: CAPTURED_AT,
            restarting: [],
            admission: {
              accepting: true,
              accepted: 100,
              completed: 99,
              pending: 1,
            },
            resources: [],
          },
        },
      },
    },
    ...overrides,
  });
}

function buildStrictV4Snapshot(
  rows: HostAppsSnapshot['rows'] = [buildStrictV4Row()],
): HostAppsSnapshot {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    node: { nodeId: 'node-alpha', assignedAt: CAPTURED_AT },
    catalogRevision: 12,
    revisionSha256: HASH_A,
    capturedAt: CAPTURED_AT,
    outcome: 'ok',
    rows,
    errors: [],
  });
}

describe('tolerant HostAppRow and HostAppsSnapshot read schemas', () => {
  test('re-exports identical schema instances from read-only and browser-safe contracts', () => {
    expect(ContractsRowReadSchema).toBe(CompatibleHostAppRowReadSchema);
    expect(ContractsSnapshotReadSchema).toBe(CompatibleHostAppsSnapshotReadSchema);
    expect(ContractsDeclaredRouteReadSchema).toBe(
      CompatibleHostAppDeclaredRouteReadSchema,
    );
    expect(ContractsHealthProbeReadSchema).toBe(CompatibleHostAppHealthProbeReadSchema);
    expect(ContractsSwitchBindingReadSchema).toBe(
      CompatibleHostAppSwitchBindingReadSchema,
    );
    expect(ContractsSnapshotErrorReadSchema).toBe(
      CompatibleHostAppSnapshotErrorReadSchema,
    );
  });

  test('parses v1, v2, v3 and v4 snapshots while preserving routes, healthProbe and attachments', () => {
    const v4 = buildStrictV4Snapshot([
      buildStrictV4Row(),
      buildStrictV4Row({
        identity: {
          schemaVersion: 1,
          projectId: 'fixture-app',
          deploymentId: 'primary',
          environment: 'production',
          targetId: 'worker',
        },
        selector: 'fixture-app/primary/production/worker',
        alias: 'worker',
        process: 'worker',
        state: 'crash-looping',
        incident: 'exit-code',
        nextRestartDelayMs: 30_000,
        routes: undefined,
        healthProbe: { kind: 'process', path: null, url: null },
        presentation: {
          icon: null,
          asset: { status: 'unavailable', reason: 'asset-unreadable' },
        },
        application: {
          schema: 'managed-application-runtime-projection/v1',
          applicationId: 'fixture-worker',
          runtimeMode: 'systemd',
          passportSha256: HASH_C,
          state: {
            status: 'observed',
            value: {
              schema: 'managed-application-runtime-server-state/v1',
              identity: {
                schemaVersion: 1,
                projectId: 'fixture-app',
                deploymentId: 'primary',
                environment: 'production',
                targetId: 'worker',
              },
              applicationId: 'fixture-worker',
              releaseSha: SHA_A,
              declarationSha256: HASH_B,
              reportedAt: CAPTURED_AT,
              readiness: 'ready',
              lifecycle: {
                status: 'observed',
                value: {
                  state: 'running',
                  acceptedRequests: 10,
                  completedRequests: 10,
                  pendingRequests: 0,
                  pendingWebSockets: 0,
                },
              },
            },
          },
        },
      }),
    ]);

    const parsedV4: CompatibleHostAppsSnapshotRead =
      CompatibleHostAppsSnapshotReadSchema.parse(v4);
    expect(parsedV4.schema).toBe('host-apps-snapshot/v4');
    expect(parsedV4.node?.nodeId).toBe('node-alpha');
    expect(parsedV4.rows).toHaveLength(2);
    const apiRow: CompatibleHostAppRowRead | undefined = parsedV4.rows[0];
    expect(apiRow?.management).toBe('release');
    expect(apiRow?.productRelease).toMatchObject({
      schema: 'product-release/v1',
      version: '1.4.0',
      tag: 'v1.4.0',
    });
    expect(apiRow?.presentation).toEqual({
      icon: 'lucide:server',
      asset: {
        status: 'available',
        sha256: HASH_A,
        bytes: 1024,
        mediaType: 'image/png',
      },
    });
    expect(apiRow?.instance).toEqual({
      kind: 'systemd',
      invocationId: INVOCATION_ID,
      pid: 4242,
    });
    const probe: CompatibleHostAppHealthProbeRead | null | undefined =
      apiRow?.healthProbe;
    expect(probe).toEqual({
      kind: 'http',
      path: '/health',
      url: 'http://127.0.0.1:3000/health',
    });
    const route: CompatibleHostAppDeclaredRouteRead | undefined = apiRow?.routes?.[0];
    const binding: CompatibleHostAppSwitchBindingRead | undefined = route?.switchBinding;
    expect(route?.routeId).toBe('api');
    expect(route?.domains).toEqual(['api.example.test']);
    expect(binding).toEqual({
      status: 'bound',
      service: 'fixture-app-primary-production-api',
      activeTarget: '127.0.0.1:3000',
      expectedTarget: '127.0.0.1:3000',
      hosts: ['api.example.test'],
    });
    expect(apiRow?.application?.state.status).toBe('observed');

    const v3 = hostAppsSnapshotV3(v4);
    const parsedV3 = CompatibleHostAppsSnapshotReadSchema.parse(v3);
    expect(parsedV3.schema).toBe('host-apps-snapshot/v3');
    expect(parsedV3.rows[0]?.management).toBeUndefined();
    expect(parsedV3.rows[0]?.routes).toBeUndefined();
    expect(parsedV3.rows[0]?.healthProbe).toBeUndefined();
    expect(parsedV3.rows[1]?.state).toBe('crash-looping');

    const v2 = hostAppsSnapshotV2(v4);
    const parsedV2 = CompatibleHostAppsSnapshotReadSchema.parse(v2);
    expect(parsedV2.schema).toBe('host-apps-snapshot/v2');
    expect(parsedV2.rows[1]?.state).toBe('failed');
    expect(parsedV2.rows[1]?.nextRestartDelayMs).toBeUndefined();

    const v1Legacy = {
      schema: 'host-apps-snapshot/v1',
      catalogRevision: 1,
      revisionSha256: HASH_A,
      capturedAt: '2026-08-25T12:00:00+04:00',
      outcome: 'ok',
      rows: [
        {
          identity: {
            schemaVersion: 1,
            projectId: 'legacy-app',
            deploymentId: 'primary',
            environment: 'production',
            targetId: 'web',
          },
          selector: 'legacy-app/primary/production/web',
          alias: 'web',
          process: 'web',
          state: 'running',
          incident: null,
          releaseSha: SHA_B,
          unit: null,
          instance: {
            kind: 'legacy-manager',
            scope: { managerScope: '/srv/legacy/.manager' },
            managerId: 3,
            pid: 9001,
            startedAt: 1_700_000_000_000,
            restarts: 2,
          },
          presentation: {
            icon: 'lucide:globe',
            asset: {
              sha256: HASH_B,
              bytes: 512,
              mediaType: 'image/webp',
            },
          },
          pid: 9001,
          uptimeMs: 12_000,
          restarts: 2,
          cpuUsageNSec: null,
          memoryCurrentBytes: 32_000_000,
          memoryPeakBytes: null,
          memoryHighBytes: null,
          memoryLimitBytes: null,
          tasksCurrent: null,
          contract: 'legacy-manager',
        },
      ],
      errors: [{ deployment: 'broken-app', outcome: 'corrupt-registry' }],
    };
    const parsedV1 = CompatibleHostAppsSnapshotReadSchema.parse(v1Legacy);
    expect(parsedV1.schema).toBe('host-apps-snapshot/v1');
    expect(parsedV1.rows[0]?.contract).toBe('unknown');
    expect(parsedV1.rows[0]?.instance).toEqual({
      kind: 'legacy-manager',
      scope: { managerScope: '/srv/legacy/.manager' },
      managerId: 3,
      pid: 9001,
      startedAt: 1_700_000_000_000,
      restarts: 2,
    });
    expect(parsedV1.rows[0]?.presentation?.asset).toEqual({
      sha256: HASH_B,
      bytes: 512,
      mediaType: 'image/webp',
    });
    const firstError: CompatibleHostAppSnapshotErrorRead | undefined = parsedV1.errors[0];
    expect(firstError).toEqual({
      deployment: 'broken-app',
      outcome: 'corrupt-registry',
    });
  });

  test('ignores unknown future fields and widens unknown dictionary values to unknown', () => {
    const baseRow = buildStrictV4Row();
    const futureSnapshot = {
      schema: 'host-apps-snapshot/v5',
      futureRootBanner: { enabled: true },
      node: {
        nodeId: 'node-beta',
        assignedAt: CAPTURED_AT,
        futureRegion: 'eu-west',
      },
      catalogRevision: 15,
      revisionSha256: HASH_A,
      capturedAt: CAPTURED_AT,
      outcome: 'partial-outage',
      rows: [
        {
          ...baseRow,
          futureRowFlag: 'canary',
          identity: { ...baseRow.identity, futureShard: 's1' },
          management: 'orchestrated-cluster',
          state: 'draining-gracefully',
          contract: 'operator-v2',
          healthProbe: {
            kind: 'grpc',
            path: '/grpc.health.v1.Health/Check',
            url: null,
            futureTls: true,
          },
          routes: [
            {
              routeId: 'api',
              targetId: 'api',
              domains: ['api.example.test'],
              pathPrefix: '/',
              upstream: 'http://127.0.0.1:3000',
              futureProtocol: 'h3',
              switchBinding: {
                status: 'draining-conflict',
                service: 'fixture-app-primary-production-api',
                activeTarget: '127.0.0.1:3000',
                expectedTarget: '127.0.0.1:3000',
                hosts: ['api.example.test'],
                conflictService: 'other-service',
                detail: 'drain still active',
                futureEpoch: 9,
              },
            },
          ],
          traffic: {
            via: 'switch',
            routes: [
              {
                route: 'api',
                service: 'fixture-app-primary-production-api',
                slot: 'canary',
                target: '127.0.0.1:3001',
                draining: true,
                futureWeight: 50,
              },
            ],
          },
          binding: {
            status: 'pending-verification',
            releaseSha: SHA_A,
            releaseRoot: '/srv/fixture-app/releases/active',
            outputs: { 'apps/api': HASH_C },
            futureSigner: 'key-2',
          },
          metricEvidence: {
            cpuUsageNSec: {
              status: 'interpolated',
              source: 'ebpf',
              capturedAt: CAPTURED_AT,
              sampleWindowMs: 500,
              futureSensor: 'perf',
            },
          },
          application: {
            schema: 'managed-application-runtime-projection/v2',
            applicationId: 'fixture-api',
            runtimeMode: 'launchd',
            passportSha256: HASH_C,
            futureField: true,
            state: {
              status: 'observed',
              value: {
                schema: 'managed-application-runtime-snapshot-state/v2',
                reportedAt: CAPTURED_AT,
                futureMeta: 'ignored',
                snapshot: {
                  lifecycle: 'reloading',
                  health: 'warning',
                  ready: true,
                  changedAt: CAPTURED_AT,
                  admission: { pending: 3, futureQueued: 1 },
                  futureNested: 42,
                },
              },
            },
          },
        },
        {
          ...baseRow,
          identity: { ...baseRow.identity, targetId: 'unknown-app-state' },
          selector: 'fixture-app/primary/production/unknown-app-state',
          application: {
            applicationId: 'fixture-api',
            runtimeMode: 'systemd',
            passportSha256: HASH_C,
            state: { status: 'unknown', reason: 'sandbox-blocked' },
          },
        },
      ],
      errors: [
        {
          deployment: 'future-deploy',
          outcome: 'future-registry-error',
          futureContext: 'ignored',
        },
      ],
    };

    const parsed = CompatibleHostAppsSnapshotReadSchema.parse(futureSnapshot);
    expect(parsed.schema).toBe('host-apps-snapshot/v5');
    expect(parsed.outcome).toBe('unknown');
    expect('futureRootBanner' in parsed).toBe(false);
    expect(parsed.errors).toEqual([{ deployment: 'future-deploy', outcome: 'unknown' }]);

    const row = parsed.rows[0];
    expect(row).toBeDefined();
    expect(row && 'futureRowFlag' in row).toBe(false);
    expect(row?.management).toBe('unknown');
    expect(row?.state).toBe('unknown');
    expect(row?.contract).toBe('unknown');
    expect(row?.healthProbe).toEqual({
      kind: 'unknown',
      path: '/grpc.health.v1.Health/Check',
      url: null,
    });
    expect(row?.routes?.[0]).toEqual({
      routeId: 'api',
      targetId: 'api',
      domains: ['api.example.test'],
      pathPrefix: '/',
      upstream: 'http://127.0.0.1:3000',
      switchBinding: {
        status: 'unknown',
        service: 'fixture-app-primary-production-api',
        activeTarget: '127.0.0.1:3000',
        expectedTarget: '127.0.0.1:3000',
        hosts: ['api.example.test'],
        conflictService: 'other-service',
        detail: 'drain still active',
      },
    });
    expect(row?.binding?.status).toBe('unknown');
    expect(row?.metricEvidence?.cpuUsageNSec).toEqual({
      status: 'unknown',
      source: 'unknown',
      capturedAt: CAPTURED_AT,
      sampleWindowMs: 500,
    });
    expect(row?.traffic).toEqual({
      via: 'switch',
      routes: [
        {
          route: 'api',
          service: 'fixture-app-primary-production-api',
          slot: 'unknown',
          target: '127.0.0.1:3001',
          draining: true,
        },
      ],
    });
    expect(row?.application?.runtimeMode).toBe('unknown');
    if (
      row?.application?.state.status === 'observed' &&
      'snapshot' in row.application.state.value
    ) {
      expect(row.application.state.value.snapshot.lifecycle).toBe('unknown');
      expect(row.application.state.value.snapshot.health).toBe('unknown');
      expect(row.application.state.value.snapshot.admission?.pending).toBe(3);
    } else {
      throw new Error('expected observed snapshot state');
    }
    expect(parsed.rows[1]?.application?.state).toEqual({
      status: 'unknown',
      reason: 'unknown',
    });
  });

  test('isolates malformed optional attachments without failing the row or snapshot', () => {
    const baseRow = buildStrictV4Row();
    const withCorruptAttachments = {
      ...baseRow,
      productRelease: { version: 123 },
      presentation: {
        icon: 'lucide:box',
        asset: { status: 'future-unsupported', bytes: 'nope' },
      },
      instance: { kind: 'systemd', invocationId: 'not-a-32-char-hex', pid: 'bad' },
      routes: 'not-an-array',
      healthProbe: { kind: 42, path: 99, url: false },
      schedule: { timer: '', armed: 'yes' },
      traffic: { via: 'unknown-transport' },
      activationSet: { digest: 'short' },
      binding: { outputs: 'broken' },
      metricEvidence: 'corrupt',
      application: {
        applicationId: 'fixture-api',
        runtimeMode: 'systemd',
        passportSha256: HASH_C,
        state: { status: 'observed', value: 'corrupt-value' },
      },
    };

    const parsedRow = CompatibleHostAppRowReadSchema.parse(withCorruptAttachments);
    expect(parsedRow.selector).toBe(baseRow.selector);
    expect(parsedRow.state).toBe('running');
    expect(parsedRow.productRelease).toBeUndefined();
    expect(parsedRow.presentation).toEqual({ icon: 'lucide:box', asset: null });
    expect(parsedRow.instance).toBeUndefined();
    expect(parsedRow.routes).toBeUndefined();
    expect(parsedRow.healthProbe).toBeUndefined();
    expect(parsedRow.schedule).toBeUndefined();
    expect(parsedRow.traffic).toBeUndefined();
    expect(parsedRow.activationSet).toBeUndefined();
    expect(parsedRow.binding).toBeUndefined();
    expect(parsedRow.metricEvidence).toBeUndefined();
    expect(parsedRow.application).toBeUndefined();

    const fullyBrokenPresentation = CompatibleHostAppRowReadSchema.parse({
      ...baseRow,
      presentation: 'broken-string',
      instance: { kind: 'launchd', label: 'com.example.api' },
      routes: [{ routeId: '', switchBinding: null }],
    });
    expect(fullyBrokenPresentation.presentation).toBeUndefined();
    expect(fullyBrokenPresentation.instance).toBeUndefined();
    expect(fullyBrokenPresentation.routes).toBeUndefined();
  });

  test('rejects missing required fields and non-string enum shapes', () => {
    const baseRow = buildStrictV4Row();
    const { selector: _selector, ...withoutSelector } = baseRow;
    expect(CompatibleHostAppRowReadSchema.safeParse(withoutSelector).success).toBe(false);
    expect(
      CompatibleHostAppRowReadSchema.safeParse({ ...baseRow, state: 123 }).success,
    ).toBe(false);
    expect(
      CompatibleHostAppRowReadSchema.safeParse({ ...baseRow, contract: null }).success,
    ).toBe(false);
    expect(
      CompatibleHostAppRowReadSchema.safeParse({ ...baseRow, management: 42 }).success,
    ).toBe(false);
    expect(
      CompatibleHostAppRowReadSchema.safeParse({ ...baseRow, releaseSha: 'short' })
        .success,
    ).toBe(false);
    expect(
      CompatibleHostAppHealthProbeReadSchema.safeParse({
        kind: 123,
        path: null,
        url: null,
      }).success,
    ).toBe(false);
    expect(
      CompatibleHostAppSwitchBindingReadSchema.safeParse({
        status: null,
        service: null,
        activeTarget: null,
        expectedTarget: null,
        hosts: [],
      }).success,
    ).toBe(false);
    expect(
      CompatibleHostAppsSnapshotReadSchema.safeParse({
        ...buildStrictV4Snapshot(),
        schema: '',
      }).success,
    ).toBe(false);
  });

  test('preserves strict writer enforcement on HostAppRowSchema and HostAppsSnapshotSchema', () => {
    const strictRow = buildStrictV4Row();
    const strictSnapshot = buildStrictV4Snapshot([strictRow]);

    expect(
      HostAppRowSchema.safeParse({ ...strictRow, unexpectedFutureKey: true }).success,
    ).toBe(false);
    expect(
      HostAppsSnapshotSchema.safeParse({ ...strictSnapshot, unexpectedRootKey: true })
        .success,
    ).toBe(false);
    expect(
      HostAppRowSchema.safeParse({ ...strictRow, state: 'future-state' }).success,
    ).toBe(false);
    expect(
      HostAppRowSchema.safeParse({ ...strictRow, management: 'future-mode' }).success,
    ).toBe(false);
    expect(
      HostAppRowSchema.safeParse({
        ...strictRow,
        healthProbe: { kind: 'grpc', path: null, url: null },
      }).success,
    ).toBe(false);
    expect(
      HostAppRowSchema.safeParse({
        ...strictRow,
        routes: [
          {
            routeId: 'api',
            targetId: 'api',
            domains: ['api.example.test'],
            pathPrefix: '/',
            upstream: 'http://127.0.0.1:3000',
            switchBinding: {
              status: 'future-status',
              service: 'fixture-app-primary-production-api',
              activeTarget: '127.0.0.1:3000',
              expectedTarget: '127.0.0.1:3000',
              hosts: ['api.example.test'],
            },
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      HostAppRowSchema.safeParse({ ...strictRow, productRelease: { version: 123 } })
        .success,
    ).toBe(false);
  });
});

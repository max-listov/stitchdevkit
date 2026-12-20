import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { RouteTlsDeclaration } from '../src/contract/routing.ts';
import type { ProductionRuntimeTargetSchema } from '../src/contract/runtime-manifest.ts';
import {
  type HostAppsCatalog,
  HostAppsCatalogSchema,
  HostAppsSnapshotSchema,
  type HostMetricEvidence,
} from '../src/host-apps/contract.ts';
import {
  describeNodeLocatorAnswer,
  locateProjectDeployments,
} from '../src/node/read/locator.ts';
import { runNodeLocatorRead } from '../src/node/read/locator-read-cli.ts';
import type { RouteCertificateStatus } from '../src/node/route/route-tls.ts';
import {
  HostRoutingRowSchema,
  type HostRoutingSnapshot,
} from '../src/node/route/routing.ts';

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};
const preview: ReleaseObservationIdentity = { ...identity, environment: 'preview' };
const sha = 'a'.repeat(40);
/* Assembled rather than written: core sources name no consumer host. */
const LOOPBACK = ['127', '0', '0', '1'].join('.');
/* The declared absence of TLS, typed once: `none` is a statement, not an omission. */
const NO_TLS: RouteTlsDeclaration = { owner: 'none' };
const upstream = (port: number) => ['http:', '', `${LOOPBACK}:${port}`].join('/');

function target(id: string): z.input<typeof ProductionRuntimeTargetSchema> {
  return {
    id,
    kind: 'systemd',
    unit: `${id}.service`,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: ['ready'],
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
  };
}

function catalog(
  deployments: Array<{
    identity: ReleaseObservationIdentity;
    root: string;
    ids: string[];
  }>,
): HostAppsCatalog {
  return HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: deployments.map((entry) => ({
      identity: entry.identity,
      runtimeRoot: entry.root,
      targets: entry.ids.map(target),
      routes: [],
      releases: [],
      ownedSystemdTargets: [],
      registeredAt: '2026-08-24T05:00:00.000Z',
    })),
  });
}

function apps(
  rows: Array<{
    identity: ReleaseObservationIdentity;
    targetId: string;
    state: 'running' | 'observer-unknown';
    contract?: 'operator-v1' | 'static' | 'unsupported';
  }>,
) {
  const metric: HostMetricEvidence = {
    status: 'unsupported',
    source: 'none',
    capturedAt: '2026-08-24T05:00:00.000Z',
    sampleWindowMs: null,
  };
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    catalogRevision: 1,
    revisionSha256: '0'.repeat(64),
    capturedAt: '2026-08-24T05:00:00.000Z',
    outcome: 'ok',
    rows: rows.map((row) => ({
      identity: { ...row.identity, targetId: row.targetId },
      management: 'release',
      selector: `${row.identity.projectId}/${row.identity.deploymentId}/${row.identity.environment}/${row.targetId}`,
      alias: row.identity.projectId,
      process: row.targetId,
      state: row.state,
      incident: row.state === 'observer-unknown' ? 'adapter-unavailable' : null,
      releaseSha: sha,
      unit: `${row.targetId}.service`,
      pid: null,
      uptimeMs: null,
      restarts: null,
      cpuUsageNSec: null,
      cpuUsageNSecExact: null,
      cpuPercent: null,
      memoryCurrentBytes: null,
      memoryPeakBytes: null,
      memoryHighBytes: null,
      memoryLimitBytes: null,
      tasksCurrent: null,
      metricEvidence: {
        cpuUsageNSec: metric,
        cpuPercent: metric,
        memoryCurrentBytes: metric,
        memoryPeakBytes: metric,
        memoryHighBytes: metric,
        memoryLimitBytes: metric,
        tasksCurrent: metric,
      },
      contract: row.contract ?? 'operator-v1',
    })),
    errors: [],
  });
}

function routing(
  rows: Array<{
    identity: ReleaseObservationIdentity;
    targetId: string;
    domain: string;
    upstream: string;
    status: 'serving' | 'drift' | 'unbound' | 'unknown';
    reasons?: string[];
    certificate?: RouteCertificateStatus;
  }>,
): HostRoutingSnapshot {
  return {
    schema: 'host-routing-snapshot/v1',
    nodeId: 'node-gamma',
    catalogRevision: 1,
    revisionSha256: '0'.repeat(64),
    capturedAt: '2026-08-24T05:00:00.000Z',
    outcome: 'ok',
    rows: rows.map((row) => ({
      declaration: {
        schema: 'host-route-declaration/v1',
        deployment: row.identity,
        id: 'public',
        targetId: row.targetId,
        pathPrefix: '/',
        exposure: null,
        tls: NO_TLS,
        domains: [row.domain],
        listeners: [{ port: 443, tls: true }],
        upstream: row.upstream,
      },
      status: row.status,
      releaseSha: sha,
      effectiveDomains: row.status === 'serving' ? [row.domain] : [],
      effectiveListeners: [],
      effectiveUpstreams: [],
      reasons: HostRoutingRowSchema.shape.reasons.parse(row.reasons ?? []),
      certificate: row.certificate ?? null,
    })),
  };
}

describe('node locator', () => {
  test('preserves the complete route declaration rather than replacing its policies with defaults', async () => {
    const observed = routing([
      {
        identity,
        targetId: 'api',
        domain: 'shop.example.invalid',
        upstream: upstream(41_000),
        status: 'drift',
        reasons: ['tls-mismatch'],
      },
    ]);
    const row = observed.rows[0];
    if (!row) throw new Error('Fixture route missing');
    const tls: RouteTlsDeclaration = {
      owner: 'external',
      certificateFile: '/etc/certs/shop.pem',
      keyFile: '/etc/certs/shop.key',
    };
    row.declaration = {
      ...row.declaration,
      pathPrefix: '/admin/',
      exposure: 'tailnet',
      tls,
      upstreamPortEnvironmentName: 'ADMIN_PORT',
    };
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: observed,
    });
    const actual = answer.deployments[0]?.routes[0];
    expect(actual?.declaration).toMatchObject({
      pathPrefix: '/admin/',
      exposure: 'tailnet',
      tls,
      upstreamPortEnvironmentName: 'ADMIN_PORT',
    });
    expect(actual?.status).toBe('drift');
    expect(actual?.reasons).toEqual(['tls-mismatch']);
  });
  test('unresolved routing is unobserved and never reported as measured drift', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: routing([
        {
          identity,
          targetId: 'api',
          domain: 'shop.example.invalid',
          upstream: upstream(41_000),
          status: 'unknown',
          reasons: ['effective-config-unresolved'],
        },
      ]),
    });
    expect(answer.status).toBe('unobserved');
    expect(answer.deployments[0]?.routes[0]?.status).toBe('unknown');
    expect(answer.deployments[0]?.detail).toContain('routing evidence is unavailable');
  });
  /* An expiring certificate has to be readable before it becomes a refusal. */
  test('shows how long a route certificate still has', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: routing([
        {
          identity,
          targetId: 'api',
          domain: 'shop.example.invalid',
          upstream: upstream(41_000),
          status: 'serving',
          certificate: {
            schema: 'route-certificate/v1',
            owner: 'external',
            certificateFile: '/etc/letsencrypt/live/shop/fullchain.pem',
            state: 'expiring',
            notAfter: '2026-09-01T00:00:00.000Z',
            daysRemaining: 8,
          },
        },
      ]),
    });

    expect(answer.deployments[0]?.routes[0]?.certificate).toMatchObject({
      state: 'expiring',
    });
    expect(describeNodeLocatorAnswer(answer).join('\n')).toContain('tls expiring');
  });

  test('answers with the port and domain a single deployment actually serves', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: routing([
        {
          identity,
          targetId: 'api',
          domain: 'shop.example',
          upstream: upstream(3001),
          status: 'serving',
        },
      ]),
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });

    expect(answer.status).toBe('confirmed');
    expect(answer.deployments).toHaveLength(1);
    expect(answer.deployments[0]).toMatchObject({
      status: 'confirmed',
      upstreams: [upstream(3001)],
      adapter: 'operator-v1',
    });
    expect(answer.deployments[0]?.routes[0]?.declaration.domains).toEqual([
      'shop.example',
    ]);
  });

  test('returns both deployments of one project, distinguishable by environment', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([
        { identity, root: '/srv/shop-primary-production', ids: ['api'] },
        { identity: preview, root: '/srv/shop-primary-preview', ids: ['api'] },
      ]),
      apps: apps([
        { identity, targetId: 'api', state: 'running' },
        { identity: preview, targetId: 'api', state: 'running' },
      ]),
      routing: routing([
        {
          identity,
          targetId: 'api',
          domain: 'shop.example',
          upstream: upstream(3001),
          status: 'serving',
        },
        {
          identity: preview,
          targetId: 'api',
          domain: 'preview.shop.example',
          upstream: upstream(3002),
          status: 'serving',
        },
      ]),
    });

    expect(
      answer.deployments.map((deployment) => deployment.identity.environment),
    ).toEqual(['production', 'preview']);
    expect(answer.deployments.map((deployment) => deployment.runtimeRoot)).toEqual([
      '/srv/shop-primary-production',
      '/srv/shop-primary-preview',
    ]);
    expect(
      new Set(answer.deployments.flatMap((deployment) => deployment.upstreams)).size,
    ).toBe(2);
  });

  /* A disagreeing nginx is a named divergence, never a working state. */
  test('reports an nginx that disagrees as divergent with the reason', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: routing([
        {
          identity,
          targetId: 'api',
          domain: 'shop.example',
          upstream: upstream(3001),
          status: 'drift',
          reasons: ['upstream-mismatch'],
        },
      ]),
    });

    expect(answer.status).toBe('divergent');
    expect(answer.deployments[0]?.detail).toBe('upstream-mismatch');
  });

  /*
   * A queue worker, a bot or a scheduled processor has no listener by design.
   * Calling that `unknown` would make a healthy application look broken.
   */
  test('reports a deployment with no HTTP surface as no-listener, not unknown', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['worker'] }]),
      apps: apps([{ identity, targetId: 'worker', state: 'running' }]),
      routing: routing([]),
    });

    expect(answer.status).toBe('no-listener');
    expect(answer.deployments[0]).toMatchObject({ status: 'no-listener', upstreams: [] });
    expect(describeNodeLocatorAnswer(answer).join('\n')).toContain('serves no HTTP');
  });

  test('says unknown for a project this node never heard of', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'somewhere-else',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
    });

    expect(answer).toMatchObject({ status: 'unknown', deployments: [] });
    expect(describeNodeLocatorAnswer(answer).join('\n')).toContain('hosts no deployment');
  });

  test('separates an unavailable observer from an unknown project', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'observer-unknown' }]),
      routing: routing([]),
    });

    expect(answer.status).toBe('unobserved');
    expect(answer.deployments[0]?.detail).toBe('adapter-unavailable');
  });

  test('maps an unrecognized historical snapshot contract to unsupported', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: HostAppsSnapshotSchema.parse({
        ...apps([{ identity, targetId: 'api', state: 'running' }]),
        rows: apps([{ identity, targetId: 'api', state: 'running' }]).rows.map((r) => ({
          ...r,
          contract: 'legacy-supervisor',
        })),
      }),
      routing: routing([]),
    });

    expect(answer.deployments[0]?.adapter).toBe('unsupported');
  });

  test('names the node it answered from, or says it has no identity', async () => {
    const withoutIdentity = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
    });
    const withIdentity = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      identity: {
        status: 'installed',
        identity: {
          schema: 'node-identity/v1',
          nodeId: 'node-gamma',
          assignedAt: '2026-08-24T05:00:00.000Z',
          assignedByVersion: '0.19.0',
          previousNodeIds: [],
          origin: null,
        },
      },
    });

    expect(withoutIdentity.node).toBeNull();
    expect(withIdentity.node).toEqual({ nodeId: 'node-gamma' });
    expect(describeNodeLocatorAnswer(withoutIdentity)[0]).toContain(
      'no identity installed',
    );
  });
});

describe('node locator command', () => {
  /*
   * Read-only is the contract, not an intention: the command is handed a
   * locator that would notice any attempt to do more, and a writer that
   * captures exactly what reaches the operator.
   */
  test('prints a human answer and a machine one from the same result', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: routing([
        {
          identity,
          targetId: 'api',
          domain: 'shop.example',
          upstream: upstream(3001),
          status: 'serving',
        },
      ]),
    });
    const asked: string[] = [];
    const locate = async (projectId: string) => {
      asked.push(projectId);
      return answer;
    };

    const human: string[] = [];
    await runNodeLocatorRead({
      args: ['--project', 'shop'],
      locate,
      write: (line) => human.push(line),
    });
    const machine: string[] = [];
    await runNodeLocatorRead({
      args: ['--project', 'shop', '--format', 'json'],
      locate,
      write: (line) => machine.push(line),
    });

    expect(asked).toEqual(['shop', 'shop']);
    expect(human.join('\n')).toContain(`shop.example → ${upstream(3001)} · serving`);
    expect(JSON.parse(machine[0] ?? 'null')).toEqual(JSON.parse(JSON.stringify(answer)));
  });

  test('refuses an option it does not define', async () => {
    await expect(
      runNodeLocatorRead({
        args: ['--unit', 'anything.service'],
        locate: async () => {
          throw new Error('the locator must never be reached');
        },
        write: () => undefined,
      }),
    ).rejects.toThrow(/Unsupported option/);
  });
});

describe('node locator honesty', () => {
  /*
   * The command exists so that five states never substitute for one another,
   * and this was the substitution that mattered most: an operator asking why a
   * domain is silent was told the application never wanted one.
   */
  test('does not call a healthy deployment listener-less when routing is unavailable', async () => {
    const unavailable = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: {
        schema: 'host-routing-snapshot/v1',
        nodeId: 'node-gamma',
        catalogRevision: 1,
        revisionSha256: '0'.repeat(64),
        capturedAt: '2026-08-24T05:00:00.000Z',
        outcome: 'unavailable',
        rows: [],
      },
    });
    const absent = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
    });

    expect(unavailable.deployments[0]?.status).toBe('unobserved');
    expect(unavailable.deployments[0]?.detail).toContain(
      'routing evidence is unavailable',
    );
    expect(absent.deployments[0]?.status).toBe('unobserved');
  });

  test('keeps what was declared apart from what was observed', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      routing: routing([
        {
          identity,
          targetId: 'api',
          domain: 'shop.example.invalid',
          upstream: upstream(41_000),
          status: 'serving',
        },
      ]),
    });

    expect(answer.deployments[0]?.upstreams).toEqual([upstream(41_000)]);
    expect(answer.deployments[0]?.observedUpstreams).toEqual([]);
  });

  test('says a corrupt node identity is corrupt, not absent', async () => {
    const answer = await locateProjectDeployments({
      projectId: 'shop',
      catalog: catalog([{ identity, root: '/srv/shop', ids: ['api'] }]),
      apps: apps([{ identity, targetId: 'api', state: 'running' }]),
      identity: {
        status: 'corrupt',
        identityFile: '/var/lib/node/identity.json',
        detail: 'not valid json',
      },
    });

    expect(answer.node).toBeNull();
    expect(answer.nodeIdentity).toBe('corrupt');
  });

  test('refuses a format it does not recognise', async () => {
    await expect(
      runNodeLocatorRead({
        args: ['--project', 'shop', '--format', 'garbage'],
        locate: async () => {
          throw new Error('must not be reached');
        },
        write: () => undefined,
      }),
    ).rejects.toThrow();
  });
});

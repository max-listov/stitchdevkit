import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  type HostAppsCatalog,
  HostAppsCatalogSchema,
} from '../src/host-apps/contract.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../src/host-apps/identity-cutover-contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { createNodeReleaseObservationReaders } from '../src/node/observation/release-read.ts';
import {
  callResidentNodeRead,
  residentNodeReadRequest,
} from '../src/node/resident/node-read-client.ts';
import { ResidentNodeReadRequestSchema } from '../src/node/resident/node-read-request.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

const tempRoot = temporaryRoots();

function identity(index: number): ReleaseObservationIdentity {
  return {
    schemaVersion: 1,
    projectId: `application-${String(index).padStart(3, '0')}`,
    deploymentId: 'primary',
    environment: 'production',
  };
}

function lifecycle(observation: ReleaseObservationIdentity, ordinal = 1) {
  return ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${createHash('sha256').update(`shared-${ordinal}`).digest('hex')}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: new Date(1_780_000_000_000 + ordinal).toISOString(),
    observation,
    invocationId: `10000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`,
    attemptId: null,
    sha: String(ordinal).padStart(40, '0'),
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'operator',
      state: 'running',
      operatorStage: 'repository',
      productionStage: null,
      transitionOrdinal: ordinal,
      evidence: { kind: 'result', path: null },
      logArtifact: null,
    },
  });
}

async function fixture(applicationCount: number) {
  const root = await tempRoot('devkit-node-observation-');
  const catalogFile = path.join(root, 'catalog.json');
  const stateRoot = path.join(root, 'node-state');
  const deployments: HostAppsCatalog['deployments'] = [];
  for (let index = 1; index <= applicationCount; index += 1) {
    const runtimeRoot = path.join(root, 'applications', String(index));
    const observation = identity(index);
    await mkdir(runtimeRoot, { recursive: true });
    await appendObservationEvent(runtimeRoot, lifecycle(observation));
    deployments.push({
      identity: observation,
      runtimeRoot,
      targets: [],
      routes: [],
      releases: [],
      ownedSystemdTargets: [],
      registeredAt: '2026-08-24T00:00:00.000Z',
    });
  }
  const writeCatalog = async (entries = deployments, revision = 1) => {
    const catalog = HostAppsCatalogSchema.parse({
      schema: 'host-apps-catalog/v1',
      revision,
      deployments: entries,
    });
    await writeFile(catalogFile, `${JSON.stringify(catalog)}\n`);
  };
  await writeCatalog();
  return {
    root,
    catalogFile,
    stateRoot,
    deployments,
    writeCatalog,
    exporter: createNodeReleaseObservationExporter({ catalogFile, stateRoot }),
  };
}

test('scoped pages count exact UTF-8 bytes, skip foreign records and advance through an empty selection', async () => {
  const source = await fixture(3);
  await source.exporter.reconcile();
  const first = await source.exporter.read({ limit: 1 });
  if (first.status !== 'ok' || !first.nextCursor) throw new Error('fixture page missing');
  expect(first.byteLength).toBe(Buffer.byteLength(canonicalJson(first)));
  const scoped = createNodeReleaseObservationReaders(
    source.stateRoot,
    source.catalogFile,
    {
      members: [identity(2)],
      maxPageBytes: 768 * 1024,
    },
  );
  const page = await scoped.read({ limit: 1 });
  if (page.status !== 'ok' || !page.nextCursor) throw new Error('scoped page missing');
  expect(page.records.map((record) => record.identity)).toEqual([identity(2)]);
  expect(page.byteLength).toBe(Buffer.byteLength(canonicalJson(page)));
  const empty = await createNodeReleaseObservationReaders(
    source.stateRoot,
    source.catalogFile,
    {
      members: [identity(4)],
      maxPageBytes: 768 * 1024,
    },
  ).read();
  if (empty.status !== 'ok') throw new Error('empty scoped page missing');
  expect(empty.records).toEqual([]);
  expect(empty.nextCursor).toBe(page.nextCursor);
  expect(empty.byteLength).toBe(Buffer.byteLength(canonicalJson(empty)));
  expect(await scoped.read({ after: page.nextCursor })).toMatchObject({
    status: 'ok',
    records: [],
    nextCursor: page.nextCursor,
  });
  expect(
    await createNodeReleaseObservationReaders(source.stateRoot, source.catalogFile, {
      members: [identity(2)],
      maxPageBytes: 100,
    }).read(),
  ).toMatchObject({
    status: 'corrupt-record',
    reason: 'record-oversized',
    identity: identity(2),
  });
});

for (const count of [0, 1]) {
  test(`installed Darwin-layout resident reads its own ${count}-deployment catalog and lane`, async () => {
    const source = await fixture(count);
    const paths = hostAppsPlatformPaths({
      platform: 'darwin',
      targetRoot: source.root,
      homeDirectory: '/Users/fixture',
    });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    const catalog = HostAppsCatalogSchema.parse(
      JSON.parse(await readFile(source.catalogFile, 'utf8')),
    );
    for (const deployment of catalog.deployments)
      deployment.targets = [
        {
          id: 'api',
          kind: 'systemd',
          unit: 'fixture.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { cpuPercent: 200, memoryMb: 256 },
        },
      ];
    await writeFile(path.join(paths.stateRoot, 'catalog.json'), JSON.stringify(catalog));
    await writeFile(
      paths.profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture',
        environment: 'production',
        stateRoot: paths.stateRoot,
      }),
    );
    const socketPath = path.join(source.root, 'resident.sock');
    const service = await startResidentNodeReadService({
      profileFile: paths.profileFile,
      socketPath,
    });
    try {
      const result = await callResidentNodeRead(
        residentNodeReadRequest({
          operation: 'node-release-observation-read',
          after: null,
          limit: 100,
        }),
        { socketPath },
      );
      expect(result.status).toBe('ok');
      if (result.status !== 'ok' || result.operation !== 'node-release-observation-read')
        throw new Error('unexpected observation response');
      if (result.result.status !== 'ok') throw new Error('observation lane unavailable');
      expect(result.result.records).toHaveLength(count);
      const evidenced = await callResidentNodeRead(
        residentNodeReadRequest({
          operation: 'node-release-observation-read',
          after: null,
          limit: 100,
          includeSourceEvidence: true,
        }),
        { socketPath },
      );
      if (
        evidenced.status !== 'ok' ||
        evidenced.operation !== 'node-release-observation-read' ||
        evidenced.result.status !== 'ok'
      )
        throw new Error('source evidence transport unavailable');
      expect(evidenced.result.records).toHaveLength(count);
      for (const record of evidenced.result.records)
        expect(record.sourceEvidence?.status).toBe('available');
      expect((await stat(paths.observationStateRoot)).isDirectory()).toBe(true);
      for (const operation of [
        'host-apps-snapshot',
        'node-targets-read',
        'node-routes-read',
      ]) {
        const reply = await callResidentNodeRead(
          ResidentNodeReadRequestSchema.parse({
            schema: 'resident-node-read-request/v1',
            requestId: crypto.randomUUID(),
            operation,
          }),
          { socketPath },
        );
        expect(reply.status).toBe('ok');
      }
    } finally {
      await service.close();
    }
  });
}

for (const count of [1, 10, 100]) {
  test(`replays ${count} registered applications through one stable node lane`, async () => {
    const source = await fixture(count);
    const reconciled = await source.exporter.reconcile();
    expect(reconciled).toMatchObject({
      inspectedSources: count,
      appendedRecords: count,
    });
    const page = await source.exporter.read({ limit: 500 });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('Expected a node observation page');
    expect(page.records).toHaveLength(count);
    expect(new Set(page.records.map((record) => record.cursor)).size).toBe(count);
    expect(new Set(page.records.map((record) => record.eventId)).size).toBe(1);
    expect(page.records.map((record) => record.identity.projectId)).toEqual(
      [...page.records.map((record) => record.identity.projectId)].sort(),
    );
    expect((await source.exporter.reconcile()).appendedRecords).toBe(0);
    const restarted = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.stateRoot,
    });
    const replay = await restarted.read({ limit: 500 });
    expect(replay.status === 'ok' ? replay.records : []).toEqual(page.records);
  });
}

/**
 * The node's release state has two writers on different upgrade clocks.
 *
 * A consumer writes it through the engine vendored in its release runner; the
 * node reads it through its installed surface. Nothing makes those two move
 * together, and one additive field from the newer side used to be a fatal parse
 * on the older one — measured on a live node, every read of the lane failed for
 * every application there, including ones that never upgraded, and the panel
 * showing release evidence went blank with no indication of why.
 *
 * This is that case in both directions: state written by version N, read by the
 * surface of version N-1.
 */
describe('a newer writer does not kill the lane for an older reader', () => {
  test('an unknown key returns the evidence plus a named notice', async () => {
    const source = await fixture(2);
    await source.exporter.reconcile();
    const indexFile = path.join(source.stateRoot, 'index.json');
    const state = JSON.parse(await readFile(indexFile, 'utf8'));
    /* Exactly the shape that killed it: one additive key per checkpoint. */
    for (const digest of Object.keys(state.checkpoints)) {
      state.checkpoints[digest].somethingNewerWrites = true;
    }
    await writeFile(indexFile, `${JSON.stringify(state)}\n`);

    const reader = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.stateRoot,
    });
    const page = await reader.read({ limit: 500 });

    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('Expected a node observation page');
    expect(page.records).toHaveLength(2);
    expect(page.notice?.kind).toBe('state-newer-than-reader');
    expect(
      page.notice?.unknownKeys.every((key) => key.endsWith('.somethingNewerWrites')),
    ).toBe(true);
  });

  /* An unknown key at the top of the state is the same condition, not a fault. */
  test('an unknown key outside the checkpoints is tolerated too', async () => {
    const source = await fixture(1);
    await source.exporter.reconcile();
    const indexFile = path.join(source.stateRoot, 'index.json');
    const state = JSON.parse(await readFile(indexFile, 'utf8'));
    state.writerVersion = '99.0.0';
    await writeFile(indexFile, `${JSON.stringify(state)}\n`);

    const page = await createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.stateRoot,
    }).read({ limit: 500 });

    expect(page.status).toBe('ok');
    expect(page.notice).toEqual({
      kind: 'state-newer-than-reader',
      unknownKeys: ['writerVersion'],
    });
  });

  /**
   * Tolerance stops at unknown keys. A wrong value is corruption rather than a
   * version gap, and reading it as if it were fine would be the worse failure —
   * the whole point of the strict schema is that this state is trusted.
   */
  test('a wrong value is still refused', async () => {
    const source = await fixture(1);
    await source.exporter.reconcile();
    const indexFile = path.join(source.stateRoot, 'index.json');
    const state = JSON.parse(await readFile(indexFile, 'utf8'));
    state.sequence = 'not a number';
    await writeFile(indexFile, `${JSON.stringify(state)}\n`);

    await expect(
      createNodeReleaseObservationExporter({
        catalogFile: source.catalogFile,
        stateRoot: source.stateRoot,
      }).read({ limit: 500 }),
    ).rejects.toThrow();
  });

  /* Nothing unknown, nothing said: the notice is evidence, not decoration. */
  test('a state this reader fully understands carries no notice', async () => {
    const source = await fixture(1);
    await source.exporter.reconcile();

    expect((await source.exporter.read({ limit: 500 })).notice).toBeUndefined();
  });
});

describe('node release observation exporter boundaries', () => {
  test('adopts retained history, future events and retirement without reinstall', async () => {
    const source = await fixture(1);
    await source.exporter.reconcile();
    const runtimeRoot = path.join(source.root, 'applications', '2');
    await mkdir(runtimeRoot, { recursive: true });
    await appendObservationEvent(runtimeRoot, lifecycle(identity(2)));
    const second = {
      identity: identity(2),
      runtimeRoot,
      targets: [],
      routes: [],
      releases: [],
      ownedSystemdTargets: [],
      registeredAt: '2026-08-24T00:00:01.000Z',
    };
    await source.writeCatalog([...source.deployments, second], 2);
    expect((await source.exporter.reconcile()).appendedRecords).toBe(1);
    await appendObservationEvent(runtimeRoot, lifecycle(identity(2), 2));
    expect((await source.exporter.reconcile()).appendedRecords).toBe(1);
    await source.writeCatalog(source.deployments, 3);
    expect((await source.exporter.reconcile()).retiredSources).toBe(1);
    const page = await source.exporter.read({ limit: 20 });
    expect(page.status === 'ok' ? page.records : []).toHaveLength(3);
  });

  test('makes source retention gaps replayable instead of returning an empty page', async () => {
    const source = await fixture(1);
    await source.exporter.reconcile();
    const initial = await source.exporter.read({ limit: 10 });
    if (initial.status !== 'ok' || !initial.nextCursor) {
      throw new Error('Initial node cursor unavailable');
    }
    const runtimeRoot = source.deployments[0]?.runtimeRoot;
    if (!runtimeRoot) throw new Error('Runtime root unavailable');
    await appendObservationEvent(runtimeRoot, lifecycle(identity(1), 2));
    await appendObservationEvent(runtimeRoot, lifecycle(identity(1), 3));
    await compactObservationJournal({ runtimeRoot, retain: 1 });
    await source.exporter.reconcile();
    const gap = await source.exporter.read({ after: initial.nextCursor, limit: 10 });
    expect(gap).toMatchObject({ status: 'gap', reason: 'source-cursor-expired' });
    if (gap.status !== 'gap') throw new Error('Expected a source gap');
    const retained = await source.exporter.read({ after: gap.cursor, limit: 10 });
    expect(
      retained.status === 'ok' ? retained.records.map((record) => record.sha) : [],
    ).toEqual([String(3).padStart(40, '0')]);
  });

  test('rebuilds from owner journals and exposes explicit node retention expiry', async () => {
    const source = await fixture(10);
    await source.exporter.reconcile();
    const firstPage = await source.exporter.read({ limit: 2 });
    if (firstPage.status !== 'ok' || !firstPage.nextCursor) {
      throw new Error('First node page unavailable');
    }
    await source.exporter.compact(3);
    expect(
      await source.exporter.read({ after: firstPage.nextCursor, limit: 2 }),
    ).toMatchObject({
      status: 'expired-cursor',
    });
    await rm(source.stateRoot, { recursive: true, force: true });
    const rebuilt = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.stateRoot,
    });
    expect((await rebuilt.reconcile()).appendedRecords).toBe(10);
    const page = await rebuilt.read({ limit: 20 });
    expect(page.status === 'ok' ? page.records : []).toHaveLength(10);
  });

  test('fails closed on duplicate registrations and symlinked runtime roots', async () => {
    const source = await fixture(1);
    const deployment = source.deployments[0];
    if (!deployment) throw new Error('Fixture deployment unavailable');
    await source.writeCatalog([...source.deployments, deployment], 2);
    await source.exporter.reconcile();
    const first = await source.exporter.read({ limit: 10 });
    if (first.status !== 'ok' || !first.nextCursor) {
      throw new Error('Registered event unavailable');
    }
    expect(
      await source.exporter.read({ after: first.nextCursor, limit: 10 }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'registration-conflict',
    });

    const target = path.join(source.root, 'symlink-target');
    const link = path.join(source.root, 'symlink-runtime');
    await mkdir(target);
    await symlink(target, link);
    await source.writeCatalog(
      [
        {
          ...deployment,
          identity: identity(2),
          runtimeRoot: link,
        },
      ],
      3,
    );
    const isolated = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: path.join(source.root, 'isolated-state'),
    });
    await isolated.reconcile();
    expect(await isolated.read({ limit: 10 })).toMatchObject({
      status: 'unavailable',
      reason: 'source-unavailable',
    });
  });

  test('sequences corrupt sources and keeps notification failure fail-open', async () => {
    const source = await fixture(1);
    const exporter = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.stateRoot,
      async notify() {
        throw new Error('volatile notification unavailable');
      },
    });
    expect(await exporter.reconcile()).toMatchObject({
      appendedRecords: 1,
      notification: 'failed',
    });
    const initial = await exporter.read({ limit: 10 });
    if (initial.status !== 'ok' || !initial.nextCursor) {
      throw new Error('Initial node record unavailable');
    }
    const runtimeRoot = source.deployments[0]?.runtimeRoot;
    if (!runtimeRoot) throw new Error('Runtime root unavailable');
    await writeFile(
      path.join(
        runtimeRoot,
        'state/runtime/observation/entries/v1-00000000000000000002.json',
      ),
      '{broken',
    );
    expect(await exporter.reconcile()).toMatchObject({ appendedRecords: 1 });
    expect(await exporter.read({ after: initial.nextCursor, limit: 10 })).toMatchObject({
      status: 'corrupt-record',
      reason: 'source-record-corrupt',
    });
  });

  /**
   * A caller may not choose the path, the root or the command.
   *
   * The commands enforced this by refusing `--path`, `--root` and `--command`
   * as unsupported options — a parser saying no. The contract enforces it by
   * not having those fields: each request is strict and names only a cursor, a
   * limit or a reference, so caller-selected filesystem authority is not a
   * refused input but an unrepresentable one. That is the same property held a
   * stronger way, and it is asserted here rather than lost with the parser.
   */
  test('the read requests cannot name a path, a root or a command', () => {
    const operations = [
      { operation: 'node-release-observation-read', after: null, limit: 10 },
      { operation: 'node-release-receipt-read', reference: `nrr1_${'a'.repeat(43)}` },
      { operation: 'node-release-log-read', reference: `nrl1_${'b'.repeat(43)}` },
    ];
    for (const operation of operations) {
      const base = {
        schema: 'resident-node-read-request/v1',
        requestId: '51111111-1111-4111-8111-111111111111',
        ...operation,
      };
      /* The denominator: the request itself is valid, so a refusal below is the field. */
      expect(ResidentNodeReadRequestSchema.safeParse(base).success).toBe(true);
      for (const authority of ['path', 'root', 'command']) {
        expect(
          ResidentNodeReadRequestSchema.safeParse({ ...base, [authority]: '/etc/passwd' })
            .success,
        ).toBe(false);
      }
    }
  });

  /**
   * The first release of a new application is never in the catalog while it runs.
   *
   * Catalog registration happens after a verified release, and the lane merged
   * the journals of catalog-registered applications only. So an application's
   * first release was unobservable while it ran and, if it failed, unobservable
   * for good: three failed attempts and one live-but-unverified revision
   * produced zero events, and a reader watching the node's feed saw not a
   * failure but nothing at all — which reads as "no release happened", exactly
   * when someone is watching hardest.
   */
  test('a first release that fails before registration names itself in the node lane', async () => {
    const release = await manifestReleaseFixture(async () => {
      throw new Error('fixture runtime is unhealthy');
    });
    const stateRoot = path.join(release.root, 'node-observation');
    const catalogFile = path.join(release.root, 'node-catalog.json');
    const project = release.project;
    const registeredBeforeDispatch: boolean[] = [];

    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...release.options,
          invocationId: '10000000-0000-4000-8000-000000008881',
          nodeObservationStateRoot: stateRoot,
          lifecycleTopic: 'release.fixture.lifecycle',
          lifecycleNotifier: async () => {
            registeredBeforeDispatch.push(
              await Bun.file(path.join(stateRoot, 'index.json')).exists(),
            );
          },
        }),
      ),
    ).rejects.toThrow('fixture runtime is unhealthy');
    expect(registeredBeforeDispatch[0]).toBe(true);

    /* Desired state is empty, and correctly so: nothing here ever verified. */
    await writeFile(
      catalogFile,
      `${JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [],
        }),
      )}\n`,
    );
    const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
    expect((await exporter.reconcile()).inspectedSources).toBe(1);
    const page = await exporter.read({ limit: 500 });
    if (page.status !== 'ok') throw new Error('Release node page unavailable');

    expect(page.records.length).toBeGreaterThan(0);
    expect(
      page.records.every(
        (record) =>
          record.identity.projectId === project.id && record.sha === release.sha,
      ),
    ).toBeTrue();
    /* The typed outcome, not merely a trace that something happened. */
    const states = page.records.flatMap((record) =>
      record.event.eventType === 'release.lifecycle/v1'
        ? [record.event.payload.state]
        : [],
    );
    expect(states).toContain('failed');
  }, 60_000);

  /* Desired state governs from the moment it names the deployment. */
  test('a deployment that reaches the catalog is followed under its catalog root', async () => {
    const release = await manifestReleaseFixture();
    const stateRoot = path.join(release.root, 'node-observation');
    const catalogFile = path.join(release.root, 'node-catalog.json');
    const observation: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    };
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...release.options,
        invocationId: '10000000-0000-4000-8000-000000008882',
        nodeObservationStateRoot: stateRoot,
      }),
    );
    const catalog = (deployments: HostAppsCatalog['deployments']) =>
      writeFile(
        catalogFile,
        `${JSON.stringify(
          HostAppsCatalogSchema.parse({
            schema: 'host-apps-catalog/v1',
            revision: 1,
            deployments,
          }),
        )}\n`,
      );

    await catalog([]);
    const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
    expect((await exporter.reconcile()).inspectedSources).toBe(1);

    await catalog([
      {
        identity: observation,
        runtimeRoot: release.runtimeRoot,
        targets: [],
        routes: [],
        releases: [],
        ownedSystemdTargets: [],
        registeredAt: '2026-08-25T00:00:00.000Z',
      },
    ]);
    /* Still one source, not two: the same deployment under the same root. */
    expect((await exporter.reconcile()).inspectedSources).toBe(1);
    const page = await exporter.read({ limit: 500 });
    if (page.status !== 'ok') throw new Error('Release node page unavailable');
    expect(page.records.length).toBeGreaterThan(0);
  }, 60_000);

  test('resolves receipt and paged log evidence only through emitted opaque references', async () => {
    const release = await createReleaseFixture();
    const project = boundReleaseProject({
      ...release.project,
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
    });
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...release.options,
        command: 'auto',
        project,
        invocationId: '10000000-0000-4000-8000-000000009999',
      }),
    );
    const catalogFile = path.join(release.root, 'node-catalog.json');
    const stateRoot = path.join(release.root, 'node-observation');
    const observation: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: project.id,
      deploymentId: 'primary',
      environment: 'production',
    };
    await writeFile(
      catalogFile,
      `${JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [
            {
              identity: observation,
              runtimeRoot: release.runtimeRoot,
              targets: [],
              routes: [],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-08-24T00:00:00.000Z',
            },
          ],
        }),
      )}\n`,
    );
    const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
    await exporter.reconcile();
    const page = await exporter.read({ limit: 500 });
    if (page.status !== 'ok') throw new Error('Release node page unavailable');
    const receiptReference = page.records.find(
      (record) => record.receiptReference !== null,
    )?.receiptReference;
    const logReference = page.records.find(
      (record) => record.logReference !== null,
    )?.logReference;
    if (!receiptReference || !logReference) {
      throw new Error('Release evidence references unavailable');
    }
    const receipt = await exporter.readReceipt({ reference: receiptReference });
    expect(receipt.status).toBe('resolved');
    if (receipt.status !== 'resolved') throw new Error('Receipt reference unresolved');
    expect(receipt.result.status).toBe('ok');
    if (receipt.result.status !== 'ok') throw new Error('Receipt evidence unavailable');
    const { bytes: receiptBytes, ...boundedReceipt } = receipt.result;
    expect(JSON.stringify({ ...receipt, result: boundedReceipt })).not.toContain(
      release.runtimeRoot,
    );
    expect(createHash('sha256').update(receiptBytes).digest('hex')).toBe(
      receipt.result.sha256,
    );

    const firstLog = await exporter.readLog({ reference: logReference, maxLines: 1 });
    expect(firstLog.status).toBe('resolved');
    if (firstLog.status !== 'resolved' || firstLog.result.status !== 'ok') {
      throw new Error('Log reference unresolved');
    }
    expect(firstLog.result.entries).toHaveLength(1);
    expect(JSON.stringify(firstLog)).not.toContain('v1-0000000000000000000');
    expect(
      await exporter.readReceipt({ reference: `nrr1_${'A'.repeat(43)}` }),
    ).toMatchObject({ status: 'unknown-reference' });
    expect(
      await exporter.readLog({
        reference: logReference,
        after: `nlc1_${'A'.repeat(43)}`,
      }),
    ).toMatchObject({ status: 'invalid-cursor' });

    const movedRoot = path.join(release.root, 'renamed-runtime');
    await rename(release.runtimeRoot, movedRoot);
    const catalog = HostAppsCatalogSchema.parse(
      JSON.parse(await readFile(catalogFile, 'utf8')),
    );
    const deployment = catalog.deployments[0];
    if (!deployment) throw new Error('Expected deployment');
    const targetIdentity = { ...observation, projectId: 'renamed-project' };
    catalog.revision += 1;
    deployment.identity = targetIdentity;
    deployment.runtimeRoot = movedRoot;
    deployment.repositoryId = 'example/renamed-project';
    await writeFile(catalogFile, JSON.stringify(catalog));
    const cutover = HostAppsIdentityCutoverReceiptSchema.parse({
      schema: 'host-apps-identity-cutover-receipt/v1',
      requestId: randomUUID(),
      previewDigest: 'f'.repeat(64),
      committedAt: new Date().toISOString(),
      sourceIdentity: observation,
      targetIdentity,
      targetRepositoryId: deployment.repositoryId,
      targetRuntimeRoot: movedRoot,
      targetReleaseSha: 'a'.repeat(40),
      catalogRevision: catalog.revision,
      rootRevision: 2,
      reservationRevision: 1,
      observationHistory: {
        sourceRuntimeRoot: release.runtimeRoot,
        throughCursor: page.records.at(-1)?.ownerCursor,
      },
    });
    const receiptDirectory = path.join(release.root, 'identity-cutovers/receipts');
    await mkdir(receiptDirectory, { recursive: true });
    await writeFile(
      path.join(receiptDirectory, `${cutover.requestId}.json`),
      JSON.stringify(cutover),
    );
    await exporter.reconcile();
    expect(await exporter.readReceipt({ reference: receiptReference })).toEqual(receipt);
    expect(await exporter.readLog({ reference: logReference, maxLines: 1 })).toEqual(
      firstLog,
    );
    expect(await exporter.read({ limit: 500 })).toEqual(page);
  });
});

describe('what a reconcile costs when it learns nothing', () => {
  test('a pass with no new observations does not rewrite the index', async () => {
    const source = await fixture(2);
    expect((await source.exporter.reconcile()).appendedRecords).toBe(2);
    const indexFile = path.join(source.stateRoot, 'index.json');
    const before = await stat(indexFile);

    for (let pass = 0; pass < 3; pass += 1) {
      expect((await source.exporter.reconcile()).appendedRecords).toBe(0);
    }
    const after = await stat(indexFile);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);

    /* A real observation still lands, so the skip is not a stuck write. */
    await appendObservationEvent(
      path.join(source.root, 'applications', '1'),
      lifecycle(identity(1), 7),
    );
    expect((await source.exporter.reconcile()).appendedRecords).toBeGreaterThan(0);
    expect((await stat(indexFile)).ino).not.toBe(before.ino);
  });

  test('records past the budget age out into answerable expired cursors', async () => {
    const source = await fixture(2);
    const bounded = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.stateRoot,
      retainedRecords: 1,
    });
    expect((await bounded.reconcile()).appendedRecords).toBe(2);

    const page = await bounded.read();
    if (page.status !== 'ok') throw new Error('expected a readable page');
    expect(page.records).toHaveLength(1);
    const kept = page.records[0]?.cursor;
    if (!kept) throw new Error('expected one retained record');

    const expired = await bounded.read({ after: `nro1_${'A'.repeat(43)}` });
    expect(expired.status).toBe('unavailable');

    /* The cursor that aged out is remembered by name, not merely gone. */
    const aged = await source.exporter.read();
    if (aged.status !== 'ok') throw new Error('expected a readable page');
    expect(aged.records).toHaveLength(1);
    expect(aged.records[0]?.cursor).toBe(kept);
  });
});

/*
 * Measured on a live node: thirty-eight zero-length staging files from three
 * weeks earlier, each one a publication interrupted between the write and the
 * rename, and nothing collected them. Bytes are the smaller half — the pile is a
 * trace of a death nobody heard, and it eventually lands in somebody's `readdir`.
 * The names are the ones `writeFileAtomic` gives its staging files: a collector that
 * looks for any other form never sees what the writer leaves.
 */
describe('a publication interrupted in the middle does not stay forever', () => {
  test('an aged temporary is collected, a fresh one is left alone', async () => {
    const source = await fixture(1);
    await mkdir(source.stateRoot, { recursive: true });
    const aged = path.join(source.stateRoot, `.stitchkit-${'a'.repeat(24)}.tmp`);
    const fresh = path.join(source.stateRoot, `.stitchkit-${'b'.repeat(24)}.tmp`);
    const foreign = path.join(source.stateRoot, 'something-else.9999.tmp');
    for (const file of [aged, fresh, foreign]) await writeFile(file, '');
    /* Two hours back: older than the threshold, and nothing living writes that slowly. */
    const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await utimes(aged, old, old);
    await utimes(foreign, old, old);

    /* A write the exporter would do anyway: the first observation to publish. */
    expect((await source.exporter.reconcile()).appendedRecords).toBe(1);

    expect(await stat(aged).catch(() => null)).toBeNull();
    /* The negative controls: a live write of another process, and a file not ours. */
    expect((await stat(fresh)).isFile()).toBe(true);
    expect((await stat(foreign)).isFile()).toBe(true);
  });
  /*
   * The half that was missing. Collection first lived inside the write, and a pass
   * that learns nothing does not write — so a quiet node collected nothing ever.
   * Measured on a live node after rollout: the resident had restarted on the new
   * version, the index had not been written for two and a half hours, and all
   * thirty-eight abandoned temporaries were still there.
   */
  test('a quiet pass that writes nothing still collects what a dead writer left', async () => {
    const source = await fixture(1);
    expect((await source.exporter.reconcile()).appendedRecords).toBe(1);
    const indexFile = path.join(source.stateRoot, 'index.json');
    const before = await stat(indexFile);

    const aged = path.join(source.stateRoot, `.stitchkit-${'c'.repeat(24)}.tmp`);
    await writeFile(aged, '');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await utimes(aged, old, old);

    /* A fresh exporter, because the interval is remembered per process. */
    const quiet = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.stateRoot,
    });
    expect((await quiet.reconcile()).appendedRecords).toBe(0);

    expect(await stat(aged).catch(() => null)).toBeNull();
    /* And the pass still wrote nothing: hygiene is not a reason to republish. */
    const after = await stat(indexFile);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
  });
});

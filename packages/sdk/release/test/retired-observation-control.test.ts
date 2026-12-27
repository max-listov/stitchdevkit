import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import {
  deploymentRetirementFile,
  retireDeployment,
} from '../src/deployment/retirement.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { NodeReleaseObservationPageSchema } from '../src/node/observation/release-contract.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { digest } from '../src/node/observation/release-identity.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();

/** What a reader standing on the refusal of a source that is no longer followed is told to run. */
const RETIRE_COMMAND =
  'deployment-retire --project example --deployment primary --environment production --reason retirement-not-completed';

async function fixture() {
  const root = await tempRoot('retired-observation-');
  const catalogFile = path.join(root, 'catalog.json');
  const stateRoot = path.join(root, 'observation');
  const identity = ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId: 'example',
    deploymentId: 'primary',
    environment: 'production',
  });
  const deployment = {
    identity,
    runtimeRoot: path.join(root, 'absent-runtime'),
    targets: [],
    routes: [],
    releases: [],
    ownedSystemdTargets: [],
    registeredAt: '2026-09-01T00:00:00.000Z',
  };
  const catalog = async (active: boolean) => {
    await writeFile(
      catalogFile,
      canonicalJson(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: active ? 1 : 2,
          deployments: active ? [deployment] : [],
        }),
      ),
    );
  };
  const exporter = createNodeReleaseObservationExporter({ stateRoot, catalogFile });
  await catalog(true);
  await exporter.reconcile();
  const failed = await exporter.read();
  if (failed.status !== 'unavailable' || !failed.cursor)
    throw new Error('Missing control');
  const retirement = async () =>
    retireDeployment({
      stateRoot: root,
      identity,
      reason: 'Deployment intentionally retired',
      now: () => new Date('2026-09-02T00:00:00.000Z'),
      driver: {
        removeRoute: async () => {},
        stopProcesses: async () => {},
        removeUnits: async () => {},
        unregister: async () => {
          await catalog(false);
        },
      },
    });
  return {
    root,
    catalogFile,
    stateRoot,
    identity,
    catalog,
    exporter,
    failed,
    retirement,
  };
}

test('a retired control is explicit, replayable and advances only to the next real event', async () => {
  const f = await fixture();
  const receipt = await f.retirement();
  await f.exporter.reconcile();
  const runtimeRoot = path.join(f.root, 'next-runtime');
  await mkdir(runtimeRoot);
  const event = ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${'b'.repeat(64)}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: '2026-09-03T00:00:00.000Z',
    observation: { ...f.identity, projectId: 'next' },
    invocationId: '10000000-0000-4000-8000-000000000001',
    attemptId: null,
    sha: 'a'.repeat(40),
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'operator',
      state: 'running',
      operatorStage: 'repository',
      productionStage: null,
      transitionOrdinal: 1,
      evidence: { kind: 'result', path: null },
      logArtifact: null,
    },
  });
  await appendObservationEvent(runtimeRoot, event);
  await writeFile(
    f.catalogFile,
    canonicalJson(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 3,
        deployments: [
          {
            identity: event.observation,
            runtimeRoot,
            targets: [],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: event.occurredAt,
          },
        ],
      }),
    ),
  );
  await f.exporter.reconcile();
  const index = path.join(f.stateRoot, 'index.json');
  const before = await readFile(index, 'utf8');
  const resolved = NodeReleaseObservationPageSchema.parse(
    await f.exporter.read({ limit: 1 }),
  );
  expect(resolved).toMatchObject({
    status: 'resolved-control',
    originalStatus: 'unavailable',
    reason: 'source-unavailable',
    identity: f.identity,
    cursor: f.failed.cursor,
    nextCursor: f.failed.cursor,
    resolution: {
      kind: 'deployment-retired',
      receiptDigest: digest(receipt),
      completedAt: receipt.completedAt,
      revision: receipt.revision,
    },
  });
  const restarted = createNodeReleaseObservationExporter({
    stateRoot: f.stateRoot,
    catalogFile: f.catalogFile,
  });
  expect(await restarted.read({ limit: 1 })).toEqual(resolved);
  const next = await restarted.read({ after: f.failed.cursor, limit: 1 });
  expect(next.status).toBe('ok');
  if (next.status !== 'ok') throw new Error('Next real event blocked');
  expect(next.records).toHaveLength(1);
  expect(next.records[0]?.event).toEqual(event);
  expect(next.records[0]?.cursor).not.toBe(f.failed.cursor);
  expect(await readFile(index, 'utf8')).toBe(before);
});

test('active source remains unavailable even when an old retirement receipt exists', async () => {
  const f = await fixture();
  await f.retirement();
  await f.catalog(true);
  await f.exporter.reconcile();
  expect(await f.exporter.read()).toEqual(f.failed);
});

test('absence from inventory alone does not resolve a missing journal, and the refusal names the retirement that does', async () => {
  const f = await fixture();
  await f.catalog(false);
  await f.exporter.reconcile();
  const refused = await f.exporter.read();
  expect(refused).toEqual({
    ...f.failed,
    retireCommand: RETIRE_COMMAND,
  });
  /* A reader that stood on the refusal moves on once the whole retirement has left its receipt. */
  await f.retirement();
  await f.exporter.reconcile();
  const resolved = await f.exporter.read();
  expect(resolved.status).toBe('resolved-control');
  expect(resolved).not.toHaveProperty('retireCommand');
});

test('a source still followed, or one a receipt already retired, names no command', async () => {
  const active = await fixture();
  expect(await active.exporter.read()).toEqual(active.failed);
  expect(active.failed).not.toHaveProperty('retireCommand');
  const retired = await fixture();
  await retired.retirement();
  await retired.exporter.reconcile();
  expect(await retired.exporter.read()).not.toHaveProperty('retireCommand');
});

test('an accepted first attempt wins over a prior retirement before reconciliation', async () => {
  const f = await fixture();
  await f.retirement();
  await f.exporter.reconcile();
  await registerNodeReleaseObservationSource({
    stateRoot: f.stateRoot,
    identity: f.identity,
    runtimeRoot: path.join(f.root, 'absent-runtime'),
  });
  expect(await f.exporter.read()).toEqual(f.failed);
});

test('resolution schema rejects a cursor that would skip another journal record', async () => {
  const f = await fixture();
  await f.retirement();
  await f.exporter.reconcile();
  const resolved = await f.exporter.read();
  expect(resolved.status).toBe('resolved-control');
  const invalid = NodeReleaseObservationPageSchema.safeParse({
    ...resolved,
    nextCursor: `nro1_${'x'.repeat(43)}`,
  });
  expect(invalid.success).toBe(false);
  if (invalid.success) throw new Error('Unsafe advance admitted');
  expect(invalid.error.issues[0]?.path).toEqual(['nextCursor']);
});

test('the declared resident ingress carries resolution through the exported response schema', async () => {
  const f = await fixture();
  await f.retirement();
  await f.exporter.reconcile();
  const service = await startResidentNodeReadService({
    socketPath: path.join(f.root, 'resident.sock'),
    handlers: {
      snapshot: async () => ({}),
      failures: async () => ({}),
      targets: async () => ({}),
      plane: async () => ({}),
      ports: async () => ({}),
      routes: async () => ({}),
      databases: async () => ({}),
      observations: (input) => f.exporter.read(input),
      receipt: (input) => f.exporter.readReceipt(input),
      log: (input) => f.exporter.readLog(input),
    },
  });
  try {
    const response = await fetch('http://example.invalid/v1/node-observation', {
      unix: service.httpSocketPath,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        v: 1,
        id: crypto.randomUUID(),
        caller: 'consumer',
        service: 'stitchdevkit.node-observation',
        revision: '4',
        operation: 'node-release-observation-read',
        payload: JSON.stringify({
          requestId: crypto.randomUUID(),
          after: null,
          limit: 1,
        }),
      }),
      signal: AbortSignal.timeout(2_000),
    });
    expect(response.status).toBe(200);
    const parsed = ResidentNodeReadResponseSchema.parse(await response.json());
    expect(parsed).toMatchObject({
      status: 'ok',
      result: {
        status: 'resolved-control',
        cursor: f.failed.cursor,
        nextCursor: f.failed.cursor,
      },
    });
  } finally {
    await service.close();
  }
});

for (const variant of ['incomplete', 'foreign', 'partial-steps', 'corrupt']) {
  test(`${variant} retirement evidence never grants cursor advance`, async () => {
    const f = await fixture();
    const receipt = await f.retirement();
    await f.exporter.reconcile();
    const file = deploymentRetirementFile(f.root, f.identity);
    const changed =
      variant === 'incomplete'
        ? { ...receipt, completedAt: null }
        : variant === 'foreign'
          ? { ...receipt, identity: { ...f.identity, projectId: 'another' } }
          : variant === 'partial-steps'
            ? { ...receipt, completed: ['catalog'] }
            : { ...receipt, revision: 'invalid' };
    await writeFile(file, JSON.stringify(changed));
    if (variant === 'corrupt')
      await expect(f.exporter.read()).rejects.toThrow(
        'deployment-retirement-record-corrupt',
      );
    else
      expect(await f.exporter.read()).toEqual({
        ...f.failed,
        retireCommand: RETIRE_COMMAND,
      });
  });
}

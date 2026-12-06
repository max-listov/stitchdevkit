import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../src/contract/observation.ts';
import {
  DeploymentRetirementSchema,
  deploymentRetirementFile,
  retireDeployment,
} from '../src/deployment/retirement.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  executeRetiredSourceObservationRecovery,
  previewRetiredSourceObservationRecovery,
} from '../src/node/observation/cutover/observation-retired-source-recovery.ts';
import {
  ObservationRetiredSourceRecoveryPreviewSchema,
  type ObservationRetiredSourceRecoveryRefusal,
  ObservationRetiredSourceRecoveryResultSchema,
} from '../src/node/observation/cutover/observation-retired-source-recovery-contract.ts';
import { ObservationJournalRecordSchema } from '../src/node/observation/observation-event-input.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import {
  ObservationSourceRecordSchema,
  observationSourceEvidence,
} from '../src/node/observation/observation-source-evidence.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { digest } from '../src/node/observation/release-identity.ts';
import { IndexStateSchema } from '../src/node/observation/release-state-schema.ts';
import { verifyNodeSourceEvidence } from '../src/node/observation/source-evidence-verification.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();

function lifecycleEvent(
  identity: ReleaseObservationIdentity,
  ordinal: number,
  occurredAt = '2026-09-20T12:00:00.000Z',
  extra: Record<string, unknown> = {},
) {
  return {
    ...ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${createHash('sha256').update(`${identity.projectId}:${ordinal}`).digest('hex')}`,
      eventType: 'release.lifecycle/v1',
      occurredAt,
      observation: identity,
      invocationId: randomUUID(),
      attemptId: null,
      sha: 'a'.repeat(40),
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
    }),
    ...extra,
  };
}

function catalogDeployment(identity: ReleaseObservationIdentity, runtimeRoot: string) {
  return {
    identity,
    runtimeRoot,
    targets: [],
    routes: [],
    releases: [],
    ownedSystemdTargets: [],
    registeredAt: '2026-09-20T12:00:00.000Z',
  };
}

/**
 * Reproduce the rename-by-move + retirement scenario without an identity-cutover receipt:
 * 1. Source identity produces `oldCount` journal entries and is indexed under `sourceRoot`.
 * 2. The runtime journal directory is moved to `targetRoot`, source is retired with a
 *    complete retirement receipt, and target is registered at `targetRoot`.
 * 3. Target appends `newCount` entries and reconciles: when `pruneSourceEvents` is true,
 *    the old source events are compacted out of the node index first so the re-walk produces
 *    unrepaired `source-identity-mismatch` controls for every entry in the retired prefix.
 */
async function retiredSourceFixture(
  options: {
    oldCount?: number;
    newCount?: number;
    pruneSourceEvents?: boolean;
    retire?: boolean;
  } = {},
) {
  const oldCount = options.oldCount ?? 4;
  const newCount = options.newCount ?? 3;
  const pruneSourceEvents = options.pruneSourceEvents ?? true;
  const retire = options.retire ?? true;
  const root = await tempRoot('retired-source-recovery-');
  const ownerStateRoot = path.join(root, 'owner');
  const catalogFile = path.join(ownerStateRoot, 'catalog.json');
  const stateRoot = path.join(root, 'observation');
  const sourceRoot = path.join(root, 'old-service');
  const targetRoot = path.join(root, 'renamed-service');
  const sourceIdentity = ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId: 'old-service',
    deploymentId: 'primary',
    environment: 'production',
  });
  const targetIdentity = ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId: 'renamed-service',
    deploymentId: 'primary',
    environment: 'production',
  });
  await mkdir(ownerStateRoot, { recursive: true });
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(path.join(targetRoot, 'state/runtime'), { recursive: true });
  let catalogRevision = 1;
  const writeCatalog = async (deployments: ReturnType<typeof catalogDeployment>[]) => {
    await writeFile(
      catalogFile,
      canonicalJson(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: catalogRevision++,
          deployments,
        }),
      ),
    );
  };
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  await writeCatalog([catalogDeployment(sourceIdentity, sourceRoot)]);
  for (let ordinal = 1; ordinal <= oldCount; ordinal += 1) {
    await appendObservationEvent(
      sourceRoot,
      lifecycleEvent(
        sourceIdentity,
        ordinal,
        '2026-09-20T12:00:00.000Z',
        ordinal === 1 ? { futureEnvelope: { generation: 2 } } : {},
      ),
    );
  }
  await exporter.reconcile();
  const original = await exporter.read();
  if (pruneSourceEvents) {
    await exporter.compact(0);
  }
  await rename(
    path.join(sourceRoot, 'state/runtime/observation'),
    path.join(targetRoot, 'state/runtime/observation'),
  );
  await rm(sourceRoot, { recursive: true });
  if (retire) {
    await retireDeployment({
      stateRoot: ownerStateRoot,
      identity: sourceIdentity,
      reason: 'Renamed deployment replaced by target identity',
      now: () => new Date('2026-09-21T00:00:00.000Z'),
      driver: {
        removeRoute: async () => {},
        stopProcesses: async () => {},
        removeUnits: async () => {},
        unregister: async () => {
          await writeCatalog([]);
        },
      },
    });
  } else {
    await writeCatalog([]);
  }
  await writeCatalog([catalogDeployment(targetIdentity, targetRoot)]);
  for (let ordinal = oldCount + 1; ordinal <= oldCount + newCount; ordinal += 1) {
    await appendObservationEvent(
      targetRoot,
      lifecycleEvent(targetIdentity, ordinal, '2026-09-22T00:00:00.000Z'),
    );
  }
  await exporter.reconcile();
  const indexFile = path.join(stateRoot, 'index.json');
  const location = { catalogFile, stateRoot };
  const request = { sourceIdentity, targetIdentity };
  return {
    root,
    ownerStateRoot,
    catalogFile,
    stateRoot,
    sourceRoot,
    targetRoot,
    sourceIdentity,
    targetIdentity,
    exporter,
    original,
    indexFile,
    location,
    request,
    writeCatalog,
  };
}

async function snapshotEvidenceDir(stateRoot: string): Promise<Record<string, string>> {
  const dir = path.join(stateRoot, 'source-evidence');
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return {};
  }
  const entries = await Promise.all(
    names.map(async (name) => [name, await readFile(path.join(dir, name), 'utf8')]),
  );
  return Object.fromEntries(entries);
}

test('CLI previews and recovers 70 retired-source mismatch controls and 28 target events with immediate proved source evidence', async () => {
  const f = await retiredSourceFixture({ oldCount: 70, newCount: 28 });
  const beforeBytes = await readFile(f.indexFile, 'utf8');
  const before = IndexStateSchema.parse(JSON.parse(beforeBytes));
  const beforeEvidence = await snapshotEvidenceDir(f.stateRoot);
  expect(before.records.filter((record) => record.kind === 'control')).toHaveLength(70);
  expect(before.records.filter((record) => record.kind === 'event')).toHaveLength(28);
  expect(await f.exporter.read()).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-identity-mismatch',
  });
  const ownerEntryFile = path.join(
    f.targetRoot,
    'state/runtime/observation/entries/v1-00000000000000000001.json',
  );
  const ownerEntryBytes = await readFile(ownerEntryFile, 'utf8');

  let output = '';
  const cli = {
    operator: createHostAppsOperator({ catalogFile: f.catalogFile }),
    observationRecovery: f.location,
    write: (text: string) => {
      output = text;
    },
  };
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-preview',
        '--source-project',
        f.sourceIdentity.projectId,
        '--source-deployment',
        f.sourceIdentity.deploymentId,
        '--source-environment',
        f.sourceIdentity.environment,
        '--target-project',
        f.targetIdentity.projectId,
        '--target-deployment',
        f.targetIdentity.deploymentId,
        '--target-environment',
        f.targetIdentity.environment,
        '--json',
      ],
    }),
  ).toBe(0);
  const preview = ObservationRetiredSourceRecoveryPreviewSchema.parse(JSON.parse(output));
  if (preview.status !== 'ready') throw new Error('Expected ready preview');
  expect(preview.changes).toBe(true);
  expect(preview.throughCursor).toBe('v1-00000000000000000070');
  expect(preview.counts).toEqual({
    retainedControls: 70,
    retainedEvents: 28,
    repairedControls: 70,
    deduplicatedControls: 0,
    reboundEvents: 0,
  });
  expect(await readFile(f.indexFile, 'utf8')).toBe(beforeBytes);
  expect(await snapshotEvidenceDir(f.stateRoot)).toEqual(beforeEvidence);

  const requestId = randomUUID();
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-recover',
        '--source-project',
        f.sourceIdentity.projectId,
        '--source-deployment',
        f.sourceIdentity.deploymentId,
        '--source-environment',
        f.sourceIdentity.environment,
        '--target-project',
        f.targetIdentity.projectId,
        '--target-deployment',
        f.targetIdentity.deploymentId,
        '--target-environment',
        f.targetIdentity.environment,
        '--request-id',
        requestId,
        '--expected-preview-digest',
        preview.digest,
        '--json',
      ],
    }),
  ).toBe(0);
  const recoveredResult = ObservationRetiredSourceRecoveryResultSchema.parse(
    JSON.parse(output),
  );
  expect(recoveredResult).toEqual({
    status: 'recovered',
    requestId,
    counts: preview.counts,
  });

  const recoveredBytes = await readFile(f.indexFile, 'utf8');
  const recovered = IndexStateSchema.parse(JSON.parse(recoveredBytes));
  expect(recovered.sequence).toBe(before.sequence);
  expect(
    recovered.records.map((record) =>
      record.kind === 'event' ? record.event.cursor : record.cursor,
    ),
  ).toEqual(
    before.records.map((record) =>
      record.kind === 'event' ? record.event.cursor : record.cursor,
    ),
  );
  expect(recovered.records.slice(70)).toEqual(before.records.slice(70));
  expect(
    recovered.records.filter(
      (record) => record.kind === 'event' && record.recovery?.receiptId === requestId,
    ),
  ).toHaveLength(70);

  // Immediately after recover (without calling reconcile), every record reads cleanly with proved source evidence.
  let after: string | null = null;
  const ids: string[] = [];
  let sawFutureEnvelope = false;
  for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
    const page = await f.exporter.read({
      after,
      limit: 25,
      includeSourceEvidence: true,
    });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error(`Unexpected ${page.status}`);
    for (const record of page.records) {
      ids.push(record.eventId);
      expect(record.sourceEvidence?.status).toBe('available');
      expect(verifyNodeSourceEvidence(record).status).toBe('proved');
      if (
        record.sourceEvidence?.status === 'available' &&
        record.sourceEvidence.source.record.futureEnvelope !== undefined
      ) {
        expect(record.sourceEvidence.source.record.futureEnvelope).toEqual({
          generation: 2,
        });
        sawFutureEnvelope = true;
      }
    }
    if (page.nextCursor === after) break;
    after = page.nextCursor;
  }
  expect(ids).toHaveLength(98);
  expect(new Set(ids).size).toBe(98);
  expect(sawFutureEnvelope).toBe(true);

  // Idempotent re-run reports unchanged and touches zero bytes.
  const rerunId = randomUUID();
  expect(
    await executeRetiredSourceObservationRecovery({
      ...f.location,
      request: {
        ...f.request,
        requestId: rerunId,
        expectedPreviewDigest: preview.digest,
      },
    }),
  ).toMatchObject({ status: 'unchanged', requestId: rerunId });
  expect(await readFile(f.indexFile, 'utf8')).toBe(recoveredBytes);
  expect(await readFile(ownerEntryFile, 'utf8')).toBe(ownerEntryBytes);

  // Subsequent reconcile appends 0.
  const restarted = createNodeReleaseObservationExporter(f.location);
  expect((await restarted.reconcile()).appendedRecords).toBe(0);

  // A future rogue record carrying the retired source identity after throughCursor still fails closed.
  await appendObservationEvent(
    f.targetRoot,
    lifecycleEvent(f.sourceIdentity, 999, '2026-09-23T00:00:00.000Z'),
  );
  await restarted.reconcile();
  expect(await restarted.read({ after })).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-identity-mismatch',
  });
});

test('retained historical events without newer defaults rebind and duplicate controls become traversable audit records', async () => {
  const f = await retiredSourceFixture({
    oldCount: 3,
    newCount: 2,
    pruneSourceEvents: false,
  });
  // Strip default fields from the raw owner record on disk to simulate an older writer generation.
  const firstEntryPath = path.join(
    f.targetRoot,
    'state/runtime/observation/entries/v1-00000000000000000001.json',
  );
  const rawEntry = ObservationJournalRecordSchema.parse(
    JSON.parse(await readFile(firstEntryPath, 'utf8')),
  );
  delete rawEntry.payload.liveLogReference;
  delete rawEntry.payload.recovery;
  delete rawEntry.payload.recoveryReasons;
  await writeFile(firstEntryPath, `${canonicalJson(rawEntry)}\n`);

  const preview = await previewRetiredSourceObservationRecovery({
    ...f.location,
    request: f.request,
  });
  if (preview.status !== 'ready') throw new Error(`Unexpected ${preview.reason}`);
  expect(preview.changes).toBe(true);
  expect(preview.counts).toMatchObject({
    repairedControls: 0,
    deduplicatedControls: 3,
    reboundEvents: 3,
  });

  const requestId = randomUUID();
  expect(
    await executeRetiredSourceObservationRecovery({
      ...f.location,
      request: { ...f.request, requestId, expectedPreviewDigest: preview.digest },
    }),
  ).toEqual({ status: 'recovered', requestId, counts: preview.counts });

  if (f.original.status !== 'ok') throw new Error('Expected original events');
  const all = await f.exporter.read();
  expect(all.status).toBe('ok');
  if (all.status !== 'ok') throw new Error('Expected recovered events');
  expect(all.records).toHaveLength(5);
  expect(all.records.slice(0, 3)).toEqual(f.original.records);
  expect(await f.exporter.read({ after: f.original.nextCursor })).toMatchObject({
    status: 'ok',
    records: all.records.slice(3),
  });
});

test('recovery upgrades a matching unproven source-evidence artifact to reconstructed available', async () => {
  const f = await retiredSourceFixture({ oldCount: 2, newCount: 1 });
  const firstEntryPath = path.join(
    f.targetRoot,
    'state/runtime/observation/entries/v1-00000000000000000001.json',
  );
  const rawSource = ObservationSourceRecordSchema.parse(
    JSON.parse(await readFile(firstEntryPath, 'utf8')),
  );
  const source = observationSourceEvidence(rawSource);
  const dedupeKey = digest({
    identity: source.identity,
    eventId: source.record.eventId,
  });
  const evidenceDir = path.join(f.stateRoot, 'source-evidence');
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    path.join(evidenceDir, `${dedupeKey}.json`),
    `${canonicalJson({
      schema: 'node-release-source-artifact/v1',
      dedupeKey,
      evidence: {
        status: 'unproven',
        reason: 'projection-mismatch',
        source,
      },
    })}\n`,
  );

  const preview = await previewRetiredSourceObservationRecovery({
    ...f.location,
    request: f.request,
  });
  if (preview.status !== 'ready') throw new Error('Expected ready preview');
  const result = await executeRetiredSourceObservationRecovery({
    ...f.location,
    request: {
      ...f.request,
      requestId: randomUUID(),
      expectedPreviewDigest: preview.digest,
    },
  });
  expect(result.status).toBe('recovered');
  const page = await f.exporter.read({ includeSourceEvidence: true });
  expect(page.status).toBe('ok');
  if (page.status !== 'ok' || !page.records[0]) throw new Error('Expected records');
  expect(page.records[0].sourceEvidence).toMatchObject({
    status: 'available',
    provenance: 'reconstructed',
  });
  expect(verifyNodeSourceEvidence(page.records[0]).status).toBe('proved');
});

test('beforeCommit interruption leaves index.json and source-evidence untouched, then retry succeeds', async () => {
  const f = await retiredSourceFixture({ oldCount: 3, newCount: 2 });
  const preview = await previewRetiredSourceObservationRecovery({
    ...f.location,
    request: f.request,
  });
  if (preview.status !== 'ready') throw new Error('Expected ready preview');
  const beforeIndex = await readFile(f.indexFile, 'utf8');
  const beforeEvidence = await snapshotEvidenceDir(f.stateRoot);
  const execute = {
    ...f.location,
    request: {
      ...f.request,
      requestId: randomUUID(),
      expectedPreviewDigest: preview.digest,
    },
  };
  await expect(
    executeRetiredSourceObservationRecovery({
      ...execute,
      beforeCommit: async () => {
        throw new Error('interrupted-before-commit');
      },
    }),
  ).rejects.toThrow('interrupted-before-commit');
  expect(await readFile(f.indexFile, 'utf8')).toBe(beforeIndex);
  expect(await snapshotEvidenceDir(f.stateRoot)).toEqual(beforeEvidence);
  expect((await executeRetiredSourceObservationRecovery(execute)).status).toBe(
    'recovered',
  );
});

test.each(['catalog', 'index', 'journal'])(
  'concurrently changed %s returns stale-preview and leaves index untouched',
  async (changed) => {
    const f = await retiredSourceFixture({ oldCount: 3, newCount: 2 });
    const preview = await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    });
    if (preview.status !== 'ready') throw new Error('Expected ready preview');
    if (changed === 'index') {
      await f.exporter.compact(4);
    } else if (changed === 'catalog') {
      const catalog = HostAppsCatalogSchema.parse(
        JSON.parse(await readFile(f.catalogFile, 'utf8')),
      );
      catalog.revision += 1;
      await writeFile(f.catalogFile, canonicalJson(catalog));
    } else {
      await appendObservationEvent(
        f.targetRoot,
        lifecycleEvent(f.targetIdentity, 200, '2026-09-22T01:00:00.000Z'),
      );
    }
    const before = await readFile(f.indexFile, 'utf8');
    expect(
      await executeRetiredSourceObservationRecovery({
        ...f.location,
        request: {
          ...f.request,
          requestId: randomUUID(),
          expectedPreviewDigest: preview.digest,
        },
      }),
    ).toEqual({ status: 'stale-preview' });
    expect(await readFile(f.indexFile, 'utf8')).toBe(before);
  },
);

test('refuses same-identity, target-not-in-catalog, source-still-in-catalog, source-not-retired and retirement-invalid', async () => {
  const f = await retiredSourceFixture({ oldCount: 2, newCount: 1 });
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: {
        sourceIdentity: f.targetIdentity,
        targetIdentity: f.targetIdentity,
      },
    }),
  ).toEqual({ status: 'refused', reason: 'same-identity' });

  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: {
        sourceIdentity: f.sourceIdentity,
        targetIdentity: { ...f.targetIdentity, projectId: 'missing-target' },
      },
    }),
  ).toEqual({ status: 'refused', reason: 'target-not-in-catalog' });

  // Source still in catalog
  await f.writeCatalog([
    catalogDeployment(f.sourceIdentity, f.sourceRoot),
    catalogDeployment(f.targetIdentity, f.targetRoot),
  ]);
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: 'source-still-in-catalog' });
  await f.writeCatalog([catalogDeployment(f.targetIdentity, f.targetRoot)]);

  // Missing retirement receipt
  const receiptPath = deploymentRetirementFile(f.ownerStateRoot, f.sourceIdentity);
  const validReceiptBytes = await readFile(receiptPath, 'utf8');
  await rm(receiptPath);
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: 'source-not-retired' });

  // Incomplete retirement receipt
  const validReceipt = DeploymentRetirementSchema.parse(JSON.parse(validReceiptBytes));
  await writeFile(
    receiptPath,
    JSON.stringify({ ...validReceipt, completedAt: null, stoppedAt: 'catalog' }),
  );
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: 'source-not-retired' });

  // Retirement receipt with mismatched identity while completedAt !== null
  await writeFile(
    receiptPath,
    JSON.stringify({
      ...validReceipt,
      identity: { ...validReceipt.identity, projectId: 'other-service' },
    }),
  );
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: 'source-not-retired' });

  // Retirement receipt with missing step while completedAt !== null
  await writeFile(
    receiptPath,
    JSON.stringify({
      ...validReceipt,
      completed: ['route', 'processes', 'units', 'reservation'],
    }),
  );
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: 'source-not-retired' });

  // Retirement receipt with reordered steps while completedAt !== null
  await writeFile(
    receiptPath,
    JSON.stringify({
      ...validReceipt,
      completed: ['processes', 'route', 'units', 'reservation', 'catalog'],
    }),
  );
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: 'source-not-retired' });

  // Corrupt retirement receipt
  await writeFile(receiptPath, '{not-json');
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: 'retirement-invalid' });
});

test.each([
  'source-checkpoint-missing',
  'source-checkpoint-active',
  'source-checkpoint-accepted',
  'source-checkpoint-null-cursor',
  'target-checkpoint-behind',
  'target-checkpoint-wrong-root',
  'history-unproven-foreign',
  'history-unproven-after-retirement',
  'source-record-invalid',
  'state-newer-than-reader',
])('refuses cleanly on %s without mutating index.json', async (variant) => {
  const f = await retiredSourceFixture({ oldCount: 3, newCount: 2 });
  const state = IndexStateSchema.parse(JSON.parse(await readFile(f.indexFile, 'utf8')));
  if (variant === 'source-checkpoint-missing') {
    state.checkpoints = Object.fromEntries(
      Object.entries(state.checkpoints).filter(([, cp]) => cp.active),
    );
    await writeFile(f.indexFile, JSON.stringify(state));
  } else if (variant === 'source-checkpoint-active') {
    for (const cp of Object.values(state.checkpoints)) {
      if (cp.identity.projectId === f.sourceIdentity.projectId) cp.active = true;
    }
    await writeFile(f.indexFile, JSON.stringify(state));
  } else if (variant === 'source-checkpoint-accepted') {
    for (const cp of Object.values(state.checkpoints)) {
      if (cp.identity.projectId === f.sourceIdentity.projectId) cp.accepted = true;
    }
    await writeFile(f.indexFile, JSON.stringify(state));
  } else if (variant === 'source-checkpoint-null-cursor') {
    for (const cp of Object.values(state.checkpoints)) {
      if (cp.identity.projectId === f.sourceIdentity.projectId) cp.ownerCursor = null;
    }
    await writeFile(f.indexFile, JSON.stringify(state));
  } else if (variant === 'target-checkpoint-behind') {
    for (const cp of Object.values(state.checkpoints)) {
      if (cp.active) cp.ownerCursor = 'v1-00000000000000000001';
    }
    await writeFile(f.indexFile, JSON.stringify(state));
  } else if (variant === 'target-checkpoint-wrong-root') {
    for (const cp of Object.values(state.checkpoints)) {
      if (cp.active) cp.runtimeRoot = path.join(f.root, 'other-target-root');
    }
    await writeFile(f.indexFile, JSON.stringify(state));
  } else if (variant === 'state-newer-than-reader') {
    await writeFile(f.indexFile, JSON.stringify({ ...state, futureKey: 1 }));
  } else {
    const entryFile = path.join(
      f.targetRoot,
      'state/runtime/observation/entries/v1-00000000000000000001.json',
    );
    const record = ObservationJournalRecordSchema.parse(
      JSON.parse(await readFile(entryFile, 'utf8')),
    );
    if (variant === 'history-unproven-foreign') {
      record.observation = { ...f.sourceIdentity, projectId: 'foreign-app' };
    } else if (variant === 'history-unproven-after-retirement') {
      record.occurredAt = '2026-09-21T00:00:01.000Z';
    } else {
      record.payload = {};
    }
    await writeFile(entryFile, JSON.stringify(record));
  }
  const before = await readFile(f.indexFile, 'utf8');
  const expectedReason: ObservationRetiredSourceRecoveryRefusal['reason'] =
    variant === 'history-unproven-foreign' ||
    variant === 'history-unproven-after-retirement'
      ? 'history-unproven'
      : variant === 'source-checkpoint-missing' ||
          variant === 'source-checkpoint-active' ||
          variant === 'source-checkpoint-accepted' ||
          variant === 'source-checkpoint-null-cursor'
        ? 'source-checkpoint-missing'
        : variant === 'target-checkpoint-behind' ||
            variant === 'target-checkpoint-wrong-root'
          ? 'target-checkpoint-behind'
          : variant;
  expect(
    await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    }),
  ).toEqual({ status: 'refused', reason: expectedReason });
  expect(await readFile(f.indexFile, 'utf8')).toBe(before);
});

test.each(['digest-collision', 'projection-mismatch', 'corrupt-json'])(
  'pre-existing %s source-evidence artifact refuses with source-evidence-conflict and zero mutations',
  async (conflictKind) => {
    const f = await retiredSourceFixture({ oldCount: 3, newCount: 1 });
    const preview = await previewRetiredSourceObservationRecovery({
      ...f.location,
      request: f.request,
    });
    if (preview.status !== 'ready') throw new Error('Expected ready preview');
    const secondEntryPath = path.join(
      f.targetRoot,
      'state/runtime/observation/entries/v1-00000000000000000002.json',
    );
    const rawSecond = ObservationSourceRecordSchema.parse(
      JSON.parse(await readFile(secondEntryPath, 'utf8')),
    );
    const secondEvidence = observationSourceEvidence(rawSecond);
    const dedupeKey = digest({
      identity: secondEvidence.identity,
      eventId: secondEvidence.record.eventId,
    });
    const evidenceDir = path.join(f.stateRoot, 'source-evidence');
    await mkdir(evidenceDir, { recursive: true });
    const artifactPath = path.join(evidenceDir, `${dedupeKey}.json`);
    if (conflictKind === 'corrupt-json') {
      await writeFile(artifactPath, '{not-json');
    } else if (conflictKind === 'projection-mismatch') {
      await writeFile(
        artifactPath,
        `${canonicalJson({
          schema: 'node-release-source-artifact/v1',
          dedupeKey,
          evidence: {
            status: 'available',
            source: secondEvidence,
            acceptedProjectionDigest: 'f'.repeat(64),
            provenance: 'captured',
          },
        })}\n`,
      );
    } else {
      const collidingRecord = { ...rawSecond, sha: 'b'.repeat(40) };
      const collidingEvidence = observationSourceEvidence(collidingRecord);
      await writeFile(
        artifactPath,
        `${canonicalJson({
          schema: 'node-release-source-artifact/v1',
          dedupeKey,
          evidence: {
            status: 'available',
            source: collidingEvidence,
            acceptedProjectionDigest: digest(collidingRecord),
            provenance: 'captured',
          },
        })}\n`,
      );
    }
    const beforeIndex = await readFile(f.indexFile, 'utf8');
    const beforeEvidence = await snapshotEvidenceDir(f.stateRoot);

    // Execute refuses BEFORE writing even the first entry's artifact or mutating index.json.
    expect(
      await executeRetiredSourceObservationRecovery({
        ...f.location,
        request: {
          ...f.request,
          requestId: randomUUID(),
          expectedPreviewDigest: preview.digest,
        },
      }),
    ).toEqual({ status: 'refused', reason: 'source-evidence-conflict' });
    expect(await readFile(f.indexFile, 'utf8')).toBe(beforeIndex);
    expect(await snapshotEvidenceDir(f.stateRoot)).toEqual(beforeEvidence);

    // Preview also refuses cleanly when the conflicting or corrupt artifact is already present.
    expect(
      await previewRetiredSourceObservationRecovery({
        ...f.location,
        request: f.request,
      }),
    ).toEqual({ status: 'refused', reason: 'source-evidence-conflict' });
    expect(await readFile(f.indexFile, 'utf8')).toBe(beforeIndex);
    expect(await snapshotEvidenceDir(f.stateRoot)).toEqual(beforeEvidence);
  },
);

test('post-boundary source-identity-mismatch controls already in index.json remain unresolved after recovery', async () => {
  const f = await retiredSourceFixture({ oldCount: 3, newCount: 2 });
  await appendObservationEvent(
    f.targetRoot,
    lifecycleEvent(f.sourceIdentity, 99, '2026-09-22T02:00:00.000Z'),
  );
  await f.exporter.reconcile();
  const beforeState = IndexStateSchema.parse(
    JSON.parse(await readFile(f.indexFile, 'utf8')),
  );
  expect(beforeState.records).toHaveLength(6);
  const postBoundary = beforeState.records[5];
  if (postBoundary?.kind !== 'control')
    throw new Error('Expected post-boundary mismatch control');
  expect(postBoundary.reason).toBe('source-identity-mismatch');
  expect(postBoundary.firstAvailableOwnerCursor).toBe('v1-00000000000000000006');

  const preview = await previewRetiredSourceObservationRecovery({
    ...f.location,
    request: f.request,
  });
  if (preview.status !== 'ready') throw new Error('Expected ready preview');
  expect(preview.throughCursor).toBe('v1-00000000000000000003');
  expect(preview.changes).toBe(true);
  expect(preview.counts).toEqual({
    retainedControls: 4,
    retainedEvents: 2,
    repairedControls: 3,
    deduplicatedControls: 0,
    reboundEvents: 0,
  });

  const requestId = randomUUID();
  expect(
    await executeRetiredSourceObservationRecovery({
      ...f.location,
      request: { ...f.request, requestId, expectedPreviewDigest: preview.digest },
    }),
  ).toEqual({ status: 'recovered', requestId, counts: preview.counts });

  const afterBytes = await readFile(f.indexFile, 'utf8');
  const afterState = IndexStateSchema.parse(JSON.parse(afterBytes));
  expect(afterState.records.slice(0, 3).every((record) => record.kind === 'event')).toBe(
    true,
  );
  expect(afterState.records[5]).toEqual(postBoundary);

  const firstPage = await f.exporter.read({ includeSourceEvidence: true });
  expect(firstPage.status).toBe('ok');
  if (firstPage.status !== 'ok') throw new Error(`Unexpected ${firstPage.status}`);
  expect(firstPage.records).toHaveLength(5);
  for (const record of firstPage.records) {
    expect(record.sourceEvidence?.status).toBe('available');
    expect(verifyNodeSourceEvidence(record).status).toBe('proved');
  }
  expect(await f.exporter.read({ after: firstPage.nextCursor })).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-identity-mismatch',
    cursor: postBoundary.cursor,
  });

  const rerunId = randomUUID();
  expect(
    await executeRetiredSourceObservationRecovery({
      ...f.location,
      request: {
        ...f.request,
        requestId: rerunId,
        expectedPreviewDigest: preview.digest,
      },
    }),
  ).toEqual({
    status: 'unchanged',
    requestId: rerunId,
    counts: {
      retainedControls: 1,
      retainedEvents: 5,
      repairedControls: 0,
      deduplicatedControls: 0,
      reboundEvents: 0,
    },
  });
  expect(await readFile(f.indexFile, 'utf8')).toBe(afterBytes);
});

test('CLI handles refused outcomes, stale previews, invalid/camelCase flags, and human rendering', async () => {
  const f = await retiredSourceFixture({ oldCount: 2, newCount: 1 });
  let stdout = '';
  let stderr = '';
  const cli = {
    operator: createHostAppsOperator({ catalogFile: f.catalogFile }),
    observationRecovery: f.location,
    write: (text: string) => {
      stdout += text;
    },
    stderr: (text: string) => {
      stderr += text;
    },
  };
  const identityFlags = [
    '--source-project',
    f.sourceIdentity.projectId,
    '--source-deployment',
    f.sourceIdentity.deploymentId,
    '--source-environment',
    f.sourceIdentity.environment,
    '--target-project',
    f.targetIdentity.projectId,
    '--target-deployment',
    f.targetIdentity.deploymentId,
    '--target-environment',
    f.targetIdentity.environment,
  ];

  // Missing required flags exit 2
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: ['observation-retired-source-preview', '--source-project', 'old-service'],
    }),
  ).toBe(2);

  // camelCase flag exits 2 (only kebab-case is accepted)
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-preview',
        '--sourceProject',
        f.sourceIdentity.projectId,
        ...identityFlags.slice(2),
      ],
    }),
  ).toBe(2);

  // Invalid execute request-id / digest exits 2
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-recover',
        ...identityFlags,
        '--request-id',
        'not-a-uuid',
        '--expected-preview-digest',
        'short',
      ],
    }),
  ).toBe(2);

  // Refused preview exits 1
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-preview',
        '--source-project',
        f.targetIdentity.projectId,
        '--source-deployment',
        f.targetIdentity.deploymentId,
        '--source-environment',
        f.targetIdentity.environment,
        '--target-project',
        f.targetIdentity.projectId,
        '--target-deployment',
        f.targetIdentity.deploymentId,
        '--target-environment',
        f.targetIdentity.environment,
        '--json',
      ],
    }),
  ).toBe(1);
  expect(ObservationRetiredSourceRecoveryPreviewSchema.parse(JSON.parse(stdout))).toEqual(
    {
      status: 'refused',
      reason: 'same-identity',
    },
  );

  // Refused execute exits 1
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-recover',
        '--source-project',
        f.targetIdentity.projectId,
        '--source-deployment',
        f.targetIdentity.deploymentId,
        '--source-environment',
        f.targetIdentity.environment,
        '--target-project',
        f.targetIdentity.projectId,
        '--target-deployment',
        f.targetIdentity.deploymentId,
        '--target-environment',
        f.targetIdentity.environment,
        '--request-id',
        randomUUID(),
        '--expected-preview-digest',
        '0'.repeat(64),
        '--json',
      ],
    }),
  ).toBe(1);
  expect(ObservationRetiredSourceRecoveryResultSchema.parse(JSON.parse(stdout))).toEqual({
    status: 'refused',
    reason: 'same-identity',
  });

  // Stale preview execute exits 1
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-recover',
        ...identityFlags,
        '--request-id',
        randomUUID(),
        '--expected-preview-digest',
        '0'.repeat(64),
        '--json',
      ],
    }),
  ).toBe(1);
  expect(ObservationRetiredSourceRecoveryResultSchema.parse(JSON.parse(stdout))).toEqual({
    status: 'stale-preview',
  });

  // Human (non-JSON) output renders cleanly via renderAppsEvidence and exits 0
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: ['observation-retired-source-preview', ...identityFlags],
    }),
  ).toBe(0);
  expect(stdout).toContain('status: ready');
  expect(stderr).toBe('');

  const preview = await previewRetiredSourceObservationRecovery({
    ...f.location,
    request: f.request,
  });
  if (preview.status !== 'ready') throw new Error('Expected ready preview');
  stdout = '';
  stderr = '';
  expect(
    await runHostAppsCli({
      ...cli,
      args: [
        'observation-retired-source-recover',
        ...identityFlags,
        '--request-id',
        randomUUID(),
        '--expected-preview-digest',
        preview.digest,
      ],
    }),
  ).toBe(0);
  expect(stdout).toContain('status: recovered');
  expect(stderr).toBe('');
});

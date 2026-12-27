import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../src/canonical-json.ts';
import { canonicalJson } from '../../src/canonical-serialization.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import {
  executeHostAppsIdentityCutover,
  previewHostAppsIdentityCutover,
} from '../src/host-apps/identity-cutover.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../src/host-apps/identity-cutover-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  executeObservationCutoverRecovery,
  previewObservationCutoverRecovery,
} from '../src/node/observation/cutover/observation-cutover-recovery.ts';
import {
  ObservationCutoverRecoveryPreviewSchema,
  ObservationCutoverRecoveryResultSchema,
} from '../src/node/observation/cutover/observation-cutover-recovery-contract.ts';
import { ObservationJournalRecordSchema } from '../src/node/observation/observation-event-input.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { cursorOf, roots } from '../src/node/observation/observation-journal-layout.ts';
import {
  ObservationSourceRecordSchema,
  observationSourceEvidence,
} from '../src/node/observation/observation-source-evidence.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { digest, identityKey } from '../src/node/observation/release-identity.ts';
import { IndexStateSchema } from '../src/node/observation/release-state-schema.ts';
import { verifyNodeSourceEvidence } from '../src/node/observation/source-evidence-verification.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { createIdentityCutoverFixture } from './fixtures/identity-cutover.ts';

function event(
  identity: ReleaseObservationIdentity,
  ordinal: number,
  extra: Record<string, unknown> = {},
) {
  return {
    ...ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${createHash('sha256').update(String(ordinal)).digest('hex')}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: '2026-09-20T12:00:00.000Z',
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

const BULK_SEED_CONCURRENCY = 64;

/**
 * Bulk-seed canonical journal files (`entries/v1-<seq>.json` and `ids/<sha>.json`) in bounded
 * parallel batches for the 1,000-entry scale fixture without paying 1,000 serialized flock/fsync
 * round trips during setup. Every record is validated through `ObservationJournalRecordSchema`.
 */
async function seedJournalEntries(
  runtimeRoot: string,
  identity: ReleaseObservationIdentity,
  startOrdinal: number,
  endOrdinal: number,
): Promise<void> {
  const layout = roots(runtimeRoot);
  await mkdir(layout.entries, { recursive: true });
  await mkdir(layout.ids, { recursive: true });
  const writes: Array<{ filePath: string; bytes: string }> = [];
  for (let ordinal = startOrdinal; ordinal <= endOrdinal; ordinal += 1) {
    const cursor = cursorOf(ordinal);
    const source = ObservationSourceRecordSchema.parse(
      JSON.parse(canonicalJson(event(identity, ordinal))),
    );
    const original = {
      ...source,
      schemaVersion: 1,
      cursor,
    };
    const record = ObservationJournalRecordSchema.parse(original);
    writes.push(
      {
        filePath: path.join(layout.entries, `${cursor}.json`),
        bytes: `${canonicalJson(original)}\n`,
      },
      {
        filePath: path.join(layout.ids, `${sha256Hex(record.eventId)}.json`),
        bytes: `${canonicalJson({ eventId: record.eventId, cursor })}\n`,
      },
    );
  }
  for (let offset = 0; offset < writes.length; offset += BULK_SEED_CONCURRENCY) {
    await Promise.all(
      writes
        .slice(offset, offset + BULK_SEED_CONCURRENCY)
        .map(({ filePath, bytes }) => writeFile(filePath, bytes)),
    );
  }
}

async function fixture(
  oldCount = 3,
  newCount = 2,
  fixtureOptions: {
    pruneSourceEvents?: boolean;
    firstExtra?: Record<string, unknown>;
    bulkSeed?: boolean;
  } = {},
) {
  const value = await createIdentityCutoverFixture();
  const observationRoot = path.join(value.root, 'observation');
  const options = { catalogFile: value.catalogFile, stateRoot: observationRoot };
  const exporter = createNodeReleaseObservationExporter(options);
  if (fixtureOptions.bulkSeed) {
    await seedJournalEntries(value.sourceRoot, value.source.identity, 1, oldCount);
    const seededIndex = IndexStateSchema.parse({
      schema: 'node-release-observation-index/v1',
      sequence: oldCount,
      records: [],
      checkpoints: {
        [identityKey(value.source.identity)]: {
          identity: value.source.identity,
          runtimeRoot: path.resolve(value.sourceRoot),
          ownerCursor: cursorOf(oldCount),
          active: true,
          accepted: false,
        },
      },
      expiredCursors: [],
      expiredReferences: [],
      logCursors: {},
      liveLogCursors: {},
      duplicates: 0,
    });
    await mkdir(observationRoot, { recursive: true });
    await writeFile(
      path.join(observationRoot, 'index.json'),
      `${canonicalJson(seededIndex)}\n`,
    );
  } else {
    for (let ordinal = 1; ordinal <= oldCount; ordinal++)
      await appendObservationEvent(
        value.sourceRoot,
        event(
          value.source.identity,
          ordinal,
          ordinal === 1 ? (fixtureOptions.firstExtra ?? {}) : {},
        ),
      );
    await exporter.reconcile();
  }
  const original = await exporter.read();
  if (fixtureOptions.pruneSourceEvents) await exporter.compact(0);
  await rename(
    path.join(value.sourceRoot, 'state/runtime/observation'),
    path.join(value.targetRoot, 'state/runtime/observation'),
  );
  await rm(value.sourceRoot, { recursive: true });
  const preview = await previewHostAppsIdentityCutover(value);
  if (preview.status !== 'ready') throw new Error('Expected cutover preview');
  const receiptId = randomUUID();
  const result = await executeHostAppsIdentityCutover({
    ...value,
    request: {
      ...value.request,
      requestId: receiptId,
      expectedPreviewDigest: preview.digest,
    },
  });
  if (result.status !== 'committed') throw new Error('Expected committed cutover');
  const receiptFile = path.join(
    value.stateRoot,
    'identity-cutovers/receipts',
    `${receiptId}.json`,
  );
  // Persist the receipt shape emitted before journal boundaries were recorded.
  const { observationHistory: _boundary, ...legacyReceipt } = result.receipt;
  await writeFile(receiptFile, JSON.stringify(legacyReceipt));
  if (fixtureOptions.bulkSeed) {
    await seedJournalEntries(
      value.targetRoot,
      value.target.identity,
      oldCount + 1,
      oldCount + newCount,
    );
  } else {
    for (let ordinal = oldCount + 1; ordinal <= oldCount + newCount; ordinal++)
      await appendObservationEvent(
        value.targetRoot,
        event(value.target.identity, ordinal),
      );
  }
  await exporter.reconcile();
  const indexFile = path.join(observationRoot, 'index.json');
  return {
    ...value,
    observationRoot,
    exporter,
    original,
    options,
    receiptId,
    receiptFile,
    indexFile,
    recovery: { ...options, request: { receiptId } },
  };
}

// This is a 1,000-entry filesystem correctness test, not a latency assertion.
// Use the full gate's bounded integration budget: eight coverage workers share
// the disk, while the same scenario completes in about 14 seconds on its own.
test('owner CLI recovers the retained 914 controls and 86 events without changing cursors or owner bytes', async () => {
  const value = await fixture(914, 86, { bulkSeed: true });
  const beforeBytes = await readFile(value.indexFile, 'utf8');
  const before = IndexStateSchema.parse(JSON.parse(beforeBytes));
  expect(before.records.filter((record) => record.kind === 'control')).toHaveLength(914);
  expect(before.records.filter((record) => record.kind === 'event')).toHaveLength(86);
  const ownerFile = path.join(
    value.targetRoot,
    'state/runtime/observation/entries/v1-00000000000000000001.json',
  );
  const ownerBytes = await readFile(ownerFile, 'utf8');
  expect(await value.exporter.read()).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-identity-mismatch',
  });
  let output = '';
  const cli = {
    operator: createHostAppsOperator({ catalogFile: value.catalogFile }),
    observationRecovery: value.options,
    write: (text: string) => {
      output = text;
    },
  };
  expect(
    await runHostAppsCli({
      ...cli,
      args: ['observation-cutover-preview', value.receiptId, '--json'],
    }),
  ).toBe(0);
  const preview = ObservationCutoverRecoveryPreviewSchema.parse(JSON.parse(output));
  if (preview.status !== 'ready') throw new Error('Expected ready recovery');
  expect(preview.counts).toMatchObject({
    retainedControls: 914,
    retainedEvents: 86,
    repairedControls: 914,
    deduplicatedControls: 0,
  });
  expect(await readFile(value.indexFile, 'utf8')).toBe(beforeBytes);
  expect(
    await runHostAppsCli({
      ...cli,
      args: ['observation-cutover-recover', value.receiptId, preview.digest, '--json'],
    }),
  ).toBe(0);
  expect(ObservationCutoverRecoveryResultSchema.parse(JSON.parse(output)).status).toBe(
    'recovered',
  );
  const recoveredBytes = await readFile(value.indexFile, 'utf8');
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
  expect(recovered.records.slice(914)).toEqual(before.records.slice(914));
  expect(
    recovered.records.filter((record) => record.kind === 'event' && record.recovery),
  ).toHaveLength(914);
  const immediate = await value.exporter.read({
    includeSourceEvidence: true,
    limit: 5,
  });
  expect(immediate.status).toBe('ok');
  if (immediate.status !== 'ok') throw new Error(`Unexpected ${immediate.status}`);
  expect(immediate.records).toHaveLength(5);
  for (const record of immediate.records) {
    expect(record.sourceEvidence?.status).toBe('available');
    expect(verifyNodeSourceEvidence(record).status).toBe('proved');
  }
  const restarted = createNodeReleaseObservationExporter(value.options);
  expect((await restarted.reconcile()).appendedRecords).toBe(0);
  let after: string | null = null;
  const ids: string[] = [];
  for (let pageNumber = 0; pageNumber < 30; pageNumber++) {
    const page = await restarted.read({ after });
    if (page.status !== 'ok') throw new Error(`Unexpected ${page.status}`);
    ids.push(...page.records.map((record) => record.eventId));
    if (page.nextCursor === after) break;
    after = page.nextCursor;
  }
  expect(ids).toHaveLength(1000);
  expect(new Set(ids).size).toBe(1000);
  expect(await restarted.read({ after })).toMatchObject({ status: 'ok', records: [] });
  expect(
    await executeObservationCutoverRecovery({
      ...value.recovery,
      request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
    }),
  ).toMatchObject({ status: 'unchanged' });
  expect(await readFile(value.indexFile, 'utf8')).toBe(recoveredBytes);
  expect(await readFile(ownerFile, 'utf8')).toBe(ownerBytes);
}, 300_000);

test('retained original events keep their cursors and duplicates become traversable audit records', async () => {
  const value = await fixture();
  const before = await readFile(value.indexFile, 'utf8');
  const preview = await previewObservationCutoverRecovery(value.recovery);
  if (preview.status !== 'ready') throw new Error('Expected ready recovery');
  expect(preview.counts).toMatchObject({
    repairedControls: 0,
    deduplicatedControls: 3,
    reboundEvents: 3,
  });
  expect(await readFile(value.indexFile, 'utf8')).toBe(before);
  await executeObservationCutoverRecovery({
    ...value.recovery,
    request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
  });
  if (value.original.status !== 'ok') throw new Error('Expected old events');
  const all = await value.exporter.read();
  expect(all.status).toBe('ok');
  if (all.status !== 'ok') throw new Error('Expected recovered history');
  expect(all.records).toHaveLength(5);
  expect(all.records.slice(0, 3)).toEqual(value.original.records);
  expect(await value.exporter.read({ after: value.original.nextCursor })).toMatchObject({
    status: 'ok',
    records: all.records.slice(3),
  });
  await appendObservationEvent(value.targetRoot, event(value.source.identity, 99));
  await value.exporter.reconcile();
  expect(await value.exporter.read({ after: all.nextCursor })).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-identity-mismatch',
  });
});

test('recovery survives interruption before committing source-evidence artifacts and index.json', async () => {
  const value = await fixture(3, 2, { pruneSourceEvents: true });
  const preview = await previewObservationCutoverRecovery(value.recovery);
  if (preview.status !== 'ready') throw new Error('Expected ready recovery');
  expect(preview.counts.repairedControls).toBe(3);
  const execute = {
    ...value.recovery,
    request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
  };
  const before = await readFile(value.indexFile, 'utf8');
  const beforeEvidence = await snapshotEvidenceDir(value.observationRoot);
  await expect(
    executeObservationCutoverRecovery({
      ...execute,
      beforeCommit: async () => {
        throw new Error('interrupted');
      },
    }),
  ).rejects.toThrow('interrupted');
  expect(await readFile(value.indexFile, 'utf8')).toBe(before);
  expect(await snapshotEvidenceDir(value.observationRoot)).toEqual(beforeEvidence);
  expect((await executeObservationCutoverRecovery(execute)).status).toBe('recovered');
  expect(
    Object.keys(await snapshotEvidenceDir(value.observationRoot)).length,
  ).toBeGreaterThanOrEqual(3);
  const page = await value.exporter.read({ includeSourceEvidence: true });
  expect(page.status).toBe('ok');
  if (page.status !== 'ok') throw new Error(`Unexpected ${page.status}`);
  expect(page.records).toHaveLength(5);
  for (const record of page.records) {
    expect(record.sourceEvidence?.status).toBe('available');
    expect(verifyNodeSourceEvidence(record).status).toBe('proved');
  }
});

test('post-boundary source-identity-mismatch controls already in index.json remain unresolved after recovery', async () => {
  const value = await fixture(3, 2, { pruneSourceEvents: true });
  await appendObservationEvent(value.targetRoot, event(value.source.identity, 99));
  await value.exporter.reconcile();
  const beforeState = IndexStateSchema.parse(
    JSON.parse(await readFile(value.indexFile, 'utf8')),
  );
  expect(beforeState.records).toHaveLength(6);
  const postBoundary = beforeState.records[5];
  if (postBoundary?.kind !== 'control')
    throw new Error('Expected post-boundary mismatch control');
  expect(postBoundary.reason).toBe('source-identity-mismatch');
  expect(postBoundary.firstAvailableOwnerCursor).toBe('v1-00000000000000000006');

  const preview = await previewObservationCutoverRecovery(value.recovery);
  if (preview.status !== 'ready') throw new Error('Expected ready recovery');
  expect(preview.throughCursor).toBe('v1-00000000000000000003');
  expect(preview.changes).toBe(true);
  expect(preview.counts).toEqual({
    retainedControls: 4,
    retainedEvents: 2,
    repairedControls: 3,
    deduplicatedControls: 0,
    reboundEvents: 0,
  });

  const execute = {
    ...value.recovery,
    request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
  };
  expect(await executeObservationCutoverRecovery(execute)).toEqual({
    status: 'recovered',
    receiptId: value.receiptId,
    counts: preview.counts,
  });

  const afterBytes = await readFile(value.indexFile, 'utf8');
  const afterState = IndexStateSchema.parse(JSON.parse(afterBytes));
  expect(afterState.records.slice(0, 3).every((record) => record.kind === 'event')).toBe(
    true,
  );
  expect(afterState.records[5]).toEqual(postBoundary);

  const firstPage = await value.exporter.read({ includeSourceEvidence: true });
  expect(firstPage.status).toBe('ok');
  if (firstPage.status !== 'ok') throw new Error(`Unexpected ${firstPage.status}`);
  expect(firstPage.records).toHaveLength(5);
  for (const record of firstPage.records) {
    expect(record.sourceEvidence?.status).toBe('available');
    expect(verifyNodeSourceEvidence(record).status).toBe('proved');
  }
  expect(await value.exporter.read({ after: firstPage.nextCursor })).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-identity-mismatch',
    cursor: postBoundary.cursor,
  });

  expect(await executeObservationCutoverRecovery(execute)).toEqual({
    status: 'unchanged',
    receiptId: value.receiptId,
    counts: {
      retainedControls: 1,
      retainedEvents: 5,
      repairedControls: 0,
      deduplicatedControls: 0,
      reboundEvents: 0,
    },
  });
  expect(await readFile(value.indexFile, 'utf8')).toBe(afterBytes);
});

test('cutover recovery preserves unknown raw-record fields in proved source evidence', async () => {
  const value = await fixture(3, 2, {
    pruneSourceEvents: true,
    firstExtra: { futureEnvelope: { generation: 2 } },
  });
  const preview = await previewObservationCutoverRecovery(value.recovery);
  if (preview.status !== 'ready') throw new Error('Expected ready recovery');
  expect(preview.counts.repairedControls).toBe(3);
  const result = await executeObservationCutoverRecovery({
    ...value.recovery,
    request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
  });
  expect(result.status).toBe('recovered');
  const page = await value.exporter.read({ includeSourceEvidence: true });
  expect(page.status).toBe('ok');
  if (page.status !== 'ok') throw new Error(`Unexpected ${page.status}`);
  expect(page.records).toHaveLength(5);
  for (const record of page.records) {
    expect(record.sourceEvidence?.status).toBe('available');
    expect(verifyNodeSourceEvidence(record).status).toBe('proved');
  }
  const first = page.records[0];
  expect(first?.sourceEvidence?.status).toBe('available');
  if (first?.sourceEvidence?.status === 'available') {
    expect(first.sourceEvidence.source.record.futureEnvelope).toEqual({ generation: 2 });
  }
});

test.each(['digest-collision', 'projection-mismatch', 'corrupt-json'])(
  'cutover recovery refuses pre-existing %s source-evidence artifact without mutating disk',
  async (conflictKind) => {
    const value = await fixture(3, 2, { pruneSourceEvents: true });
    const preview = await previewObservationCutoverRecovery(value.recovery);
    if (preview.status !== 'ready') throw new Error('Expected ready recovery');
    const secondEntryPath = path.join(
      value.targetRoot,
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
    const evidenceDir = path.join(value.observationRoot, 'source-evidence');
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
    const beforeIndex = await readFile(value.indexFile, 'utf8');
    const beforeEvidence = await snapshotEvidenceDir(value.observationRoot);
    expect(
      await executeObservationCutoverRecovery({
        ...value.recovery,
        request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
      }),
    ).toEqual({ status: 'refused', reason: 'source-record-invalid' });
    expect(await readFile(value.indexFile, 'utf8')).toBe(beforeIndex);
    expect(await snapshotEvidenceDir(value.observationRoot)).toEqual(beforeEvidence);
    expect(await previewObservationCutoverRecovery(value.recovery)).toEqual({
      status: 'refused',
      reason: 'source-record-invalid',
    });
    expect(await readFile(value.indexFile, 'utf8')).toBe(beforeIndex);
    expect(await snapshotEvidenceDir(value.observationRoot)).toEqual(beforeEvidence);
  },
);

test.each(['index', 'catalog', 'journal'])(
  'recovery refuses a concurrently changed %s',
  async (changed) => {
    const value = await fixture();
    const preview = await previewObservationCutoverRecovery(value.recovery);
    if (preview.status !== 'ready') throw new Error('Expected ready recovery');
    const execute = {
      ...value.recovery,
      request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
    };
    if (changed === 'index') await value.exporter.compact(4);
    else if (changed === 'catalog') {
      const catalog = HostAppsCatalogSchema.parse(
        JSON.parse(await readFile(value.catalogFile, 'utf8')),
      );
      catalog.revision += 1;
      await writeFile(value.catalogFile, JSON.stringify(catalog));
    } else
      await appendObservationEvent(value.targetRoot, event(value.target.identity, 100));
    const before = await readFile(value.indexFile, 'utf8');
    expect(await executeObservationCutoverRecovery(execute)).toEqual({
      status: 'stale-preview',
    });
    expect(await readFile(value.indexFile, 'utf8')).toBe(before);
  },
);

test.each(['missing-checkpoint', 'foreign-prefix', 'bad-event', 'newer-state'])(
  'recovery fails closed on %s',
  async (corruption) => {
    const value = await fixture();
    const state = IndexStateSchema.parse(
      JSON.parse(await readFile(value.indexFile, 'utf8')),
    );
    if (corruption === 'missing-checkpoint') {
      state.checkpoints = Object.fromEntries(
        Object.entries(state.checkpoints).filter(([, checkpoint]) => checkpoint.active),
      );
      await writeFile(value.indexFile, JSON.stringify(state));
    } else if (corruption === 'newer-state') {
      await writeFile(value.indexFile, JSON.stringify({ ...state, futureProof: true }));
    } else {
      const file = path.join(
        value.targetRoot,
        'state/runtime/observation/entries/v1-00000000000000000001.json',
      );
      const record = ObservationJournalRecordSchema.parse(
        JSON.parse(await readFile(file, 'utf8')),
      );
      if (corruption === 'foreign-prefix')
        record.observation = { ...value.source.identity, projectId: 'foreign' };
      else record.payload = {};
      await writeFile(file, JSON.stringify(record));
    }
    const before = await readFile(value.indexFile, 'utf8');
    expect(await previewObservationCutoverRecovery(value.recovery)).toEqual({
      status: 'refused',
      reason:
        corruption === 'missing-checkpoint'
          ? 'source-checkpoint-missing'
          : corruption === 'newer-state'
            ? 'state-newer-than-reader'
            : corruption === 'foreign-prefix'
              ? 'history-unproven'
              : 'source-record-invalid',
    });
    expect(await readFile(value.indexFile, 'utf8')).toBe(before);
  },
);

test('missing, malformed and unrelated cutover receipts never authorize history', async () => {
  const value = await fixture();
  const before = await readFile(value.indexFile, 'utf8');
  expect(
    await previewObservationCutoverRecovery({
      ...value.options,
      request: { receiptId: randomUUID() },
    }),
  ).toEqual({ status: 'refused', reason: 'receipt-unavailable' });
  const bytes = await readFile(value.receiptFile, 'utf8');
  await writeFile(value.receiptFile, '{');
  expect(await previewObservationCutoverRecovery(value.recovery)).toEqual({
    status: 'refused',
    reason: 'receipt-invalid',
  });
  const receipt = HostAppsIdentityCutoverReceiptSchema.parse(JSON.parse(bytes));
  await writeFile(
    value.receiptFile,
    JSON.stringify({
      ...receipt,
      targetIdentity: { ...receipt.targetIdentity, projectId: 'unrelated' },
    }),
  );
  expect(await previewObservationCutoverRecovery(value.recovery)).toEqual({
    status: 'refused',
    reason: 'receipt-not-current',
  });
  expect(await readFile(value.indexFile, 'utf8')).toBe(before);
});

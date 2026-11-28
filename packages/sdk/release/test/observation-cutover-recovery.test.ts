import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
import {
  appendObservationEvent,
  ObservationJournalRecordSchema,
} from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { IndexStateSchema } from '../src/node/observation/release-state-schema.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events.ts';
import { createIdentityCutoverFixture } from './fixtures/identity-cutover.ts';

function event(identity: ReleaseObservationIdentity, ordinal: number) {
  return ReleaseLifecycleEventSchema.parse({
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
  });
}

async function fixture(oldCount = 3, newCount = 2) {
  const value = await createIdentityCutoverFixture();
  const observationRoot = path.join(value.root, 'observation');
  const options = { catalogFile: value.catalogFile, stateRoot: observationRoot };
  const exporter = createNodeReleaseObservationExporter(options);
  for (let ordinal = 1; ordinal <= oldCount; ordinal++)
    await appendObservationEvent(value.sourceRoot, event(value.source.identity, ordinal));
  await exporter.reconcile();
  const original = await exporter.read();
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
  for (let ordinal = oldCount + 1; ordinal <= oldCount + newCount; ordinal++)
    await appendObservationEvent(value.targetRoot, event(value.target.identity, ordinal));
  await exporter.reconcile();
  const indexFile = path.join(observationRoot, 'index.json');
  return {
    ...value,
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
  const value = await fixture(914, 86);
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

test('recovery survives interruption after writing temporary state and before the atomic commit', async () => {
  const value = await fixture();
  const preview = await previewObservationCutoverRecovery(value.recovery);
  if (preview.status !== 'ready') throw new Error('Expected ready recovery');
  const execute = {
    ...value.recovery,
    request: { receiptId: value.receiptId, expectedPreviewDigest: preview.digest },
  };
  const before = await readFile(value.indexFile, 'utf8');
  await expect(
    executeObservationCutoverRecovery({
      ...execute,
      beforeCommit: async () => {
        throw new Error('interrupted');
      },
    }),
  ).rejects.toThrow('interrupted');
  expect(await readFile(value.indexFile, 'utf8')).toBe(before);
  expect((await executeObservationCutoverRecovery(execute)).status).toBe('recovered');
});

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

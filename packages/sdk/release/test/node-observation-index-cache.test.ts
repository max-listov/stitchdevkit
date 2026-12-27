import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalJson } from '../../src/canonical-serialization.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../src/host-apps/identity-cutover-contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { roots } from '../src/node/observation/observation-journal-layout.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { identityKey, indexFile } from '../src/node/observation/release-identity.ts';
import { withObservationIndexLock } from '../src/node/observation/release-state.ts';
import { verifyNodeSourceEvidence } from '../src/node/observation/source-evidence-verification.ts';
import {
  createLargeSyntheticIndexFixture,
  createLiveLogCacheFixture,
  makeLifecycleEvent,
  makeObservationIdentity,
  writeObservationCatalog,
} from './fixtures/observation-index-cache-fixture.ts';

const tempRoot = temporaryRoots();

async function createBasicFixture() {
  const root = await tempRoot('devkit-obs-cache-');
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(root, 'catalog.json');
  const runtimeRoot = path.join(root, 'app-one');
  const identity = makeObservationIdentity('app-one');
  await mkdir(runtimeRoot, { recursive: true });
  await appendObservationEvent(runtimeRoot, makeLifecycleEvent(identity, 1));
  await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);
  return { root, stateRoot, catalogFile, runtimeRoot, identity };
}

describe('node release observation index cache and byte-bounded retention', () => {
  test('quiet reconcileAndRead on a >12 MB index runs in <50 ms with 0 redundant parses', async () => {
    const root = await tempRoot('devkit-obs-large-');
    const large = await createLargeSyntheticIndexFixture({
      root,
      recordCount: 360,
      envValueBytes: 1_450,
    });
    expect(large.diskSize).toBeGreaterThan(10 * 1024 * 1024);

    const exporter = createNodeReleaseObservationExporter({
      catalogFile: large.catalogFile,
      stateRoot: large.stateRoot,
      retainedBytes: 32 * 1024 * 1024,
    });

    const coldPage = await exporter.reconcileAndRead({
      after: large.lastCursor,
      limit: 100,
    });
    expect(coldPage).toMatchObject({
      status: 'ok',
      records: [],
      nextCursor: large.lastCursor,
    });

    const releaseState = await loadOnDemand(
      () => import('../src/node/observation/release-state.ts'),
    );
    const indexCodec = await loadOnDemand(
      () => import('../src/node/release/index-codec.ts'),
    );
    const readSpy = spyOn(releaseState, 'readState');
    const parseSpy = spyOn(indexCodec, 'parseObservationIndex');
    try {
      const durations: number[] = [];
      for (let iteration = 0; iteration < 5; iteration += 1) {
        const started = performance.now();
        const page = await exporter.reconcileAndRead({
          after: large.lastCursor,
          limit: 100,
        });
        durations.push(performance.now() - started);
        expect(page).toMatchObject({
          status: 'ok',
          records: [],
          nextCursor: large.lastCursor,
        });
      }
      const quietReconcile = await exporter.reconcile();
      expect(quietReconcile).toMatchObject({
        catalogRevision: 1,
        inspectedSources: 1,
        appendedRecords: 0,
        duplicateRecords: 0,
        retiredSources: 0,
      });
      const quietRead = await exporter.read({ after: large.lastCursor, limit: 100 });
      expect(quietRead).toMatchObject({
        status: 'ok',
        records: [],
        nextCursor: large.lastCursor,
      });
      expect(readSpy).toHaveBeenCalledTimes(0);
      expect(parseSpy).toHaveBeenCalledTimes(0);
      for (const elapsedMs of durations) {
        expect(elapsedMs).toBeLessThan(50);
      }
      /* Positive control: both spies see a read and parse when the index changes, so the zeros above are counted, not blind. */
      const indexBytes = await readFile(indexFile(large.stateRoot));
      await writeFile(indexFile(large.stateRoot), indexBytes);
      await utimes(indexFile(large.stateRoot), new Date(), new Date(Date.now() + 60_000));
      const afterRewrite = await exporter.read({ after: large.lastCursor, limit: 100 });
      expect(afterRewrite).toMatchObject({ status: 'ok', records: [] });
      expect(readSpy.mock.calls.length).toBeGreaterThan(0);
      expect(parseSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      readSpy.mockRestore();
      parseSpy.mockRestore();
    }
  });

  test('invalidates cache on entries, retention.json, catalog.json, index.json, cutover receipts and symlinked runtimeRoot', async () => {
    const f = await createBasicFixture();
    let notifySawUnlocked = false;
    const exporter = createNodeReleaseObservationExporter({
      catalogFile: f.catalogFile,
      stateRoot: f.stateRoot,
      notify: async () => {
        await withObservationIndexLock(f.stateRoot, async () => {
          notifySawUnlocked = true;
        });
      },
    });

    const initial = await exporter.reconcileAndRead();
    if (initial.status !== 'ok' || !initial.nextCursor) throw new Error('expected ok');
    expect(initial.records).toHaveLength(1);
    expect(notifySawUnlocked).toBe(true);
    let cursor = initial.nextCursor;

    /* 1) entries change invalidates cache immediately */
    await appendObservationEvent(f.runtimeRoot, makeLifecycleEvent(f.identity, 2));
    const afterEntry = await exporter.reconcileAndRead({ after: cursor });
    if (afterEntry.status !== 'ok' || !afterEntry.nextCursor)
      throw new Error('expected ok after entry append');
    expect(afterEntry.records).toHaveLength(1);
    cursor = afterEntry.nextCursor;

    /* 2) retention.json change invalidates cache even with entries mtime pinned */
    const layout = roots(f.runtimeRoot);
    const entriesStat = await stat(layout.entries);
    await writeFile(
      layout.retention,
      `${canonicalJson({
        schemaVersion: 1,
        discardedThrough: 5,
        updatedAt: '2026-10-10T11:00:00.000Z',
      })}\n`,
    );
    await utimes(layout.entries, entriesStat.atime, entriesStat.mtime);
    const afterRetention = await exporter.reconcileAndRead({ after: cursor });
    expect(afterRetention).toMatchObject({
      status: 'gap',
      reason: 'source-cursor-expired',
    });
    if (afterRetention.status !== 'gap') throw new Error('expected gap');
    cursor = afterRetention.cursor;

    /* Restore healthy journal head so fast path can re-arm */
    await writeFile(
      layout.retention,
      `${canonicalJson({
        schemaVersion: 1,
        discardedThrough: 2,
        updatedAt: '2026-10-10T11:01:00.000Z',
      })}\n`,
    );
    expect((await exporter.reconcileAndRead({ after: cursor })).status).toBe('ok');

    /* 3) catalog.json change adds a second deployment */
    const secondRoot = path.join(f.root, 'app-two');
    const secondIdentity = makeObservationIdentity('app-two');
    await mkdir(secondRoot, { recursive: true });
    await appendObservationEvent(secondRoot, makeLifecycleEvent(secondIdentity, 1));
    await writeObservationCatalog(f.catalogFile, 2, [
      { identity: f.identity, runtimeRoot: f.runtimeRoot },
      { identity: secondIdentity, runtimeRoot: secondRoot },
    ]);
    const afterCatalog = await exporter.reconcileAndRead({ after: cursor });
    if (afterCatalog.status !== 'ok' || !afterCatalog.nextCursor)
      throw new Error('expected ok after catalog update');
    expect(afterCatalog.records).toHaveLength(1);
    expect(afterCatalog.records[0]?.identity.projectId).toBe('app-two');
    cursor = afterCatalog.nextCursor;

    /* 4) external index.json edit and symlink replacement invalidate cache */
    const rawIndex = JSON.parse(await readFile(indexFile(f.stateRoot), 'utf8'));
    rawIndex.futureWriterField = 'observed';
    await writeFile(indexFile(f.stateRoot), `${JSON.stringify(rawIndex)}\n`);
    const afterIndexEdit = await exporter.reconcileAndRead({ after: cursor });
    expect(afterIndexEdit.notice).toEqual({
      kind: 'state-newer-than-reader',
      unknownKeys: ['futureWriterField'],
    });
    const externalCopy = path.join(f.root, 'index-copy.json');
    await rename(indexFile(f.stateRoot), externalCopy);
    await symlink(externalCopy, indexFile(f.stateRoot));
    await expect(exporter.read({ after: cursor })).rejects.toThrow();
    await rm(indexFile(f.stateRoot));
    await rename(externalCopy, indexFile(f.stateRoot));

    /* 5) cutover receipt directory and in-place .json receipt edit invalidate cache */
    const receiptsDir = path.join(f.root, 'identity-cutovers', 'receipts');
    await mkdir(receiptsDir, { recursive: true });
    const receiptId = randomUUID();
    const receiptPath = path.join(receiptsDir, `${receiptId}.json`);
    const validReceipt = HostAppsIdentityCutoverReceiptSchema.parse({
      schema: 'host-apps-identity-cutover-receipt/v1',
      requestId: receiptId,
      previewDigest: 'c'.repeat(64),
      committedAt: '2026-10-10T12:00:00.000Z',
      sourceIdentity: makeObservationIdentity('legacy-app'),
      targetIdentity: f.identity,
      targetRepositoryId: 'example/app-one',
      targetRuntimeRoot: f.runtimeRoot,
      targetReleaseSha: '1'.repeat(40),
      catalogRevision: 1,
      rootRevision: 1,
      reservationRevision: 1,
    });
    await writeFile(receiptPath, `${JSON.stringify(validReceipt)}\n`);
    expect((await exporter.reconcileAndRead({ after: cursor })).status).toBe('ok');
    await writeFile(receiptPath, '{"broken":true}\n');
    await expect(exporter.reconcileAndRead({ after: cursor })).rejects.toThrow();
    await rm(receiptsDir, { recursive: true });
    await writeFile(receiptsDir, 'not-a-directory\n');
    await expect(exporter.reconcileAndRead({ after: cursor })).rejects.toThrow(
      'cutover-receipt-directory-invalid',
    );
    await rm(receiptsDir);

    /* 6) replacing runtimeRoot with a symlink invalidates cache and reports unavailable */
    expect((await exporter.reconcileAndRead({ after: cursor })).status).toBe('ok');
    const movedSecond = `${secondRoot}-real`;
    await rename(secondRoot, movedSecond);
    await symlink(movedSecond, secondRoot);
    const afterSymlink = await exporter.reconcileAndRead({ after: cursor });
    expect(afterSymlink).toMatchObject({
      status: 'unavailable',
      reason: 'source-unavailable',
      identity: secondIdentity,
    });
  });

  test('simulated writeState failure leaves cache clean without poisoning subsequent reads', async () => {
    const f = await createBasicFixture();
    await appendObservationEvent(f.runtimeRoot, makeLifecycleEvent(f.identity, 2));
    const exporter = createNodeReleaseObservationExporter({
      catalogFile: f.catalogFile,
      stateRoot: f.stateRoot,
    });
    const baseline = await exporter.reconcileAndRead();
    if (baseline.status !== 'ok') throw new Error('expected baseline ok');
    expect(baseline.records).toHaveLength(2);

    const releaseState = await loadOnDemand(
      () => import('../src/node/observation/release-state.ts'),
    );
    await appendObservationEvent(f.runtimeRoot, makeLifecycleEvent(f.identity, 3));
    const writeSpy = spyOn(releaseState, 'writeState').mockRejectedValueOnce(
      new Error('simulated-reconcile-write-failure'),
    );
    try {
      await expect(exporter.reconcileAndRead()).rejects.toThrow(
        'simulated-reconcile-write-failure',
      );
      expect(writeSpy).toHaveBeenCalledTimes(1);
    } finally {
      writeSpy.mockRestore();
    }
    const readAfterReconcileFailure = await exporter.read();
    if (readAfterReconcileFailure.status !== 'ok') throw new Error('expected ok');
    expect(readAfterReconcileFailure.records).toHaveLength(2);

    const compactWriteSpy = spyOn(releaseState, 'writeState').mockRejectedValueOnce(
      new Error('simulated-compact-write-failure'),
    );
    try {
      await expect(exporter.compact(0)).rejects.toThrow(
        'simulated-compact-write-failure',
      );
      expect(compactWriteSpy).toHaveBeenCalledTimes(1);
    } finally {
      compactWriteSpy.mockRestore();
    }
    const readAfterCompactFailure = await exporter.read();
    if (readAfterCompactFailure.status !== 'ok') throw new Error('expected ok');
    expect(readAfterCompactFailure.records).toHaveLength(2);

    const recovered = await exporter.reconcileAndRead();
    if (recovered.status !== 'ok') throw new Error('expected recovered ok');
    expect(recovered.records).toHaveLength(3);
  });

  test('retainedBytes shrinks oversized index, records expired cursors, prunes source-evidence and preserves compact(0)/retainedRecords:1', async () => {
    const root = await tempRoot('devkit-obs-byte-cap-');
    const stateRoot = path.join(root, 'node-state');
    const catalogFile = path.join(root, 'catalog.json');
    const runtimeRoot = path.join(root, 'byte-capped-app');
    const identity = makeObservationIdentity('byte-capped-app');
    await mkdir(runtimeRoot, { recursive: true });
    for (let ordinal = 1; ordinal <= 24; ordinal += 1) {
      await appendObservationEvent(
        runtimeRoot,
        makeLifecycleEvent(identity, ordinal, 250),
      );
    }
    await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);

    const initialExporter = createNodeReleaseObservationExporter({
      catalogFile,
      stateRoot,
      retainedBytes: 32 * 1024 * 1024,
    });
    expect((await initialExporter.reconcile()).appendedRecords).toBe(24);
    const fullPage = await initialExporter.read({ limit: 500 });
    if (fullPage.status !== 'ok') throw new Error('expected full page');
    expect(fullPage.records).toHaveLength(24);
    const oldestCursor = fullPage.records[0]?.cursor;
    if (!oldestCursor) throw new Error('missing oldest cursor');

    const byteBudget = 200_000;
    const bounded = createNodeReleaseObservationExporter({
      catalogFile,
      stateRoot,
      retainedBytes: byteBudget,
    });
    await bounded.reconcile();

    const retainedPage = await bounded.read({ limit: 500, includeSourceEvidence: true });
    if (retainedPage.status !== 'ok') throw new Error('expected retained page');
    expect(retainedPage.records.length).toBeGreaterThanOrEqual(16);
    expect(retainedPage.records.length).toBeLessThan(24);
    expect((await stat(indexFile(stateRoot))).size).toBeLessThan(byteBudget + 16_384);
    const newest = retainedPage.records.at(-1);
    if (newest?.event.eventType !== 'release.lifecycle/v1')
      throw new Error('expected lifecycle event');
    expect(newest.event.payload.processActivation).not.toBeNull();
    expect(verifyNodeSourceEvidence(newest).status).toBe('proved');

    expect(await bounded.read({ after: oldestCursor })).toEqual({
      schema: 'node-release-observation-page/v1',
      status: 'expired-cursor',
      firstAvailableCursor: retainedPage.records[0]?.cursor ?? null,
    });
    expect(await readdir(path.join(stateRoot, 'source-evidence'))).toHaveLength(
      retainedPage.records.length,
    );

    const single = createNodeReleaseObservationExporter({
      catalogFile,
      stateRoot,
      retainedRecords: 1,
    });
    await single.reconcile();
    const singlePage = await single.read();
    if (singlePage.status !== 'ok') throw new Error('expected single page');
    expect(singlePage.records).toHaveLength(1);
    expect(await readdir(path.join(stateRoot, 'source-evidence'))).toHaveLength(1);

    expect(await single.compact(0)).toEqual({ discarded: 1, firstAvailableCursor: null });
    expect(await readdir(path.join(stateRoot, 'source-evidence'))).toEqual([]);
  });

  test('readLiveLog shares the exporter cache and never poisons it on writeState failure', async () => {
    const root = await tempRoot('devkit-obs-live-log-cache-');
    const live = await createLiveLogCacheFixture(root);
    const exporter = createNodeReleaseObservationExporter({
      catalogFile: live.catalogFile,
      stateRoot: live.stateRoot,
      nodeId: 'test-node',
    });
    const page = await exporter.reconcileAndRead();
    if (page.status !== 'ok' || !page.nextCursor) throw new Error('expected page');

    const releaseState = await loadOnDemand(
      () => import('../src/node/observation/release-state.ts'),
    );
    const readSpy = spyOn(releaseState, 'readState');
    try {
      const first = await exporter.readLiveLog({ reference: live.reference });
      if (first.status !== 'live' || !first.nextCursor)
        throw new Error(`expected live slice, got ${first.status}`);
      expect(readSpy).toHaveBeenCalledTimes(0);

      const waiting = await exporter.readLiveLog({
        reference: live.reference,
        after: first.nextCursor,
      });
      expect(waiting.status).toBe('waiting');
      expect(readSpy).toHaveBeenCalledTimes(0);

      live.log.stageFinished('build', 5);
      await live.log.flush();
      const second = await exporter.readLiveLog({
        reference: live.reference,
        after: first.nextCursor,
      });
      if (second.status !== 'live' || !second.nextCursor)
        throw new Error(`expected second live slice, got ${second.status}`);
      expect(readSpy).toHaveBeenCalledTimes(0);

      expect(await exporter.read({ after: page.nextCursor })).toMatchObject({
        status: 'ok',
        records: [],
      });
      expect(readSpy).toHaveBeenCalledTimes(0);

      live.log.stageStarted('verify', 'Verify', 2);
      await live.log.flush();
      const writeSpy = spyOn(releaseState, 'writeState').mockRejectedValueOnce(
        new Error('simulated-live-log-write-failure'),
      );
      try {
        const failed = await exporter.readLiveLog({
          reference: live.reference,
          after: second.nextCursor,
        });
        expect(failed).toMatchObject({
          status: 'unavailable',
          reason: 'source-unavailable',
        });
        expect(writeSpy).toHaveBeenCalledTimes(1);
      } finally {
        writeSpy.mockRestore();
      }
      const resumed = await exporter.readLiveLog({
        reference: live.reference,
        after: second.nextCursor,
      });
      expect(resumed.status).toBe('live');
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  test('persists accepted-to-catalog transition without JSON.stringify diff and refuses fast path on unproven source evidence', async () => {
    const root = await tempRoot('devkit-obs-mutation-');
    const stateRoot = path.join(root, 'node-state');
    const catalogFile = path.join(root, 'catalog.json');
    const runtimeRoot = path.join(root, 'accepted-app');
    const identity = makeObservationIdentity('accepted-app');
    await mkdir(runtimeRoot, { recursive: true });
    await appendObservationEvent(runtimeRoot, makeLifecycleEvent(identity, 1));
    await registerNodeReleaseObservationSource({ identity, runtimeRoot, stateRoot });
    const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
    expect((await exporter.reconcile()).appendedRecords).toBe(1);

    /* Adding the accepted source to catalog flips checkpoint.accepted true -> false with 0 new records */
    await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);
    const transition = await exporter.reconcile();
    expect(transition).toMatchObject({ appendedRecords: 0, retiredSources: 0 });
    const persisted = JSON.parse(await readFile(indexFile(stateRoot), 'utf8'));
    expect(persisted.checkpoints[identityKey(identity)].accepted).toBe(false);

    /* An unproven source-evidence artifact refuses fast path so reconcile keeps rechecking */
    const evidenceDir = path.join(stateRoot, 'source-evidence');
    const [artifactName] = await readdir(evidenceDir);
    if (!artifactName) throw new Error('missing artifact');
    await rm(evidenceDir, { recursive: true });
    const rawState = JSON.parse(await readFile(indexFile(stateRoot), 'utf8'));
    delete rawState.records[0].event.event.payload.liveLogReference;
    await writeFile(indexFile(stateRoot), `${canonicalJson(rawState)}\n`);
    await exporter.reconcile();
    const afterFirst = await exporter.read({ includeSourceEvidence: true });
    expect(
      afterFirst.status === 'ok' && afterFirst.records[0]?.sourceEvidence?.status,
    ).toBe('unproven');
    const releaseState = await loadOnDemand(
      () => import('../src/node/observation/release-state.ts'),
    );
    const readSpy = spyOn(releaseState, 'readState');
    try {
      await exporter.reconcile();
      expect(readSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      readSpy.mockRestore();
    }
  });
});
